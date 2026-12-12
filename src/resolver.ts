import { execFileSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_FILE_BYTES,
  MAX_ARCHIVE_INPUT_BYTES,
  extractTarGzToStaging,
} from "./archive.js";
import {
  assertNoSymlinkPath,
  assertSafeRelativePath,
  atomicWriteFile,
  decodeUtf8Strict,
  lstatIfPresent,
  readBufferSafe,
  registerPortableFile,
  sha256Hex,
  walkFilesSafe,
  withFileLock,
} from "./fs-safe.js";
import {
  type ParsedPackManifest,
  deepMergeConfig,
  isPackMetadataPath,
  isProjectControlPath,
  isReservedProjectionPath,
  parsePackManifest,
  resolveContentDir,
  validateMergedManifest,
} from "./schema.js";
import {
  type ConfigObject,
  type GeneratorSpec,
  type LocaleCode,
  type PackEntrySpec,
  type PackGitignoreSpec,
  type PackManifest,
  type PackSourceRef,
  type ResolvedPack,
  type ResolvedSourceMeta,
  WfError,
} from "./types.js";

export interface ResolvePackOptions {
  baseDir: string;
  cacheDir?: string;
}

interface ParsedSource {
  protocol: "file" | "git" | "tgz" | "npm";
  target: string;
  ref?: string;
  subdir?: string;
}

function sourceError(): never {
  throw new WfError(
    "ERR_SOURCE_PROTOCOL",
    "Invalid or unsupported pack source. Use file:, tgz:, npm:, or Git over HTTPS, SSH or local file URLs.",
    2,
  );
}

function localPath(raw: string): string {
  if (!raw || /\p{Cc}/u.test(raw)) sourceError();
  if (raw.startsWith("file://")) {
    try {
      const url = new URL(raw);
      if (url.hash || url.search || url.username || url.password) sourceError();
      return localPath(fileURLToPath(url));
    } catch {
      return sourceError();
    }
  }
  if (path.sep === "\\" && /^[A-Za-z]:[^/\\]/.test(raw)) sourceError();
  if (path.sep !== "\\" && (/^[A-Za-z]:/.test(raw) || raw.includes("\\"))) sourceError();
  if (/^[A-Za-z][A-Za-z0-9+.-]*:/.test(raw) && !path.win32.isAbsolute(raw)) sourceError();
  return raw;
}

export function parseSourceUri(sourceRef: PackSourceRef): ParsedSource {
  const raw = sourceRef.source.trim();
  if (
    !raw ||
    /\p{Cc}/u.test(raw) ||
    (sourceRef.sha256 !== undefined && !/^[0-9a-f]{64}$/i.test(sourceRef.sha256))
  )
    sourceError();
  if (raw.startsWith("git+")) {
    const [input, fragment, ...extra] = raw.slice(4).split("#");
    if (!input || extra.length || !/^(https|ssh|file):\/\//.test(input) || input.includes("\\"))
      sourceError();
    let url: URL;
    try {
      url = new URL(input);
    } catch {
      return sourceError();
    }
    if (
      url.search ||
      url.password ||
      (url.protocol === "https:" && url.username) ||
      (url.protocol !== "file:" && (!url.hostname || url.hostname.startsWith("-"))) ||
      (url.protocol === "ssh:" &&
        url.username &&
        !/^[A-Za-z0-9_][A-Za-z0-9_.-]*$/.test(url.username))
    ) {
      sourceError();
    }
    if (url.protocol === "file:") localPath(url.href);
    if (fragment !== undefined && sourceRef.ref !== undefined) {
      throw new WfError(
        "ERR_GIT_REF",
        "Specify the Git ref once, using either a URL fragment (#ref) or a separate ref field or --ref option.",
        2,
      );
    }
    const ref = sourceRef.ref ?? fragment;
    if (
      ref !== undefined &&
      (!/^[A-Za-z0-9_][A-Za-z0-9_./-]{0,255}$/.test(ref) ||
        ref.includes("..") ||
        ref.split("/").some((part) => !part || part.startsWith(".") || part.endsWith(".lock")))
    ) {
      throw new WfError("ERR_GIT_REF", "Git ref must be a literal branch, tag or commit ID.", 2);
    }
    let subdir: string | undefined;
    if (sourceRef.subdir !== undefined) {
      const trimmed = sourceRef.subdir.trim().replace(/\/+$/, "");
      if (!trimmed || trimmed.includes("\\")) {
        throw new WfError(
          "ERR_INVALID_SUBDIR",
          "Git pack subdir must be a safe POSIX relative path.",
          2,
        );
      }
      const cleanSubdir = assertSafeRelativePath(trimmed);
      if (cleanSubdir !== trimmed || cleanSubdir.split("/").some((part) => part.startsWith("."))) {
        throw new WfError(
          "ERR_INVALID_SUBDIR",
          "Git pack subdir must be a canonical non-hidden relative directory path.",
          2,
        );
      }
      subdir = cleanSubdir;
    }
    return {
      protocol: "git",
      target: url.href,
      ...(ref === undefined ? {} : { ref }),
      ...(subdir === undefined ? {} : { subdir }),
    };
  }
  if (
    sourceRef.ref !== undefined ||
    sourceRef.subdir !== undefined ||
    (sourceRef.sha256 !== undefined && !/^[0-9a-f]{64}$/i.test(sourceRef.sha256))
  )
    sourceError();
  if (raw.startsWith("npm:")) {
    const name = raw.slice(4);
    if (
      sourceRef.sha256 !== undefined ||
      !/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) ||
      name.length > 214
    )
      sourceError();
    return { protocol: "npm", target: assertSafeRelativePath(name) };
  }
  if (raw.startsWith("tgz:") || (!raw.startsWith("file:") && /\.(tgz|tar\.gz)$/i.test(raw))) {
    return { protocol: "tgz", target: localPath(raw.startsWith("tgz:") ? raw.slice(4) : raw) };
  }
  if (sourceRef.sha256 !== undefined) sourceError();
  return {
    protocol: "file",
    target: localPath(raw.startsWith("file:") && !raw.startsWith("file://") ? raw.slice(5) : raw),
  };
}

function defaultCacheDir(custom?: string): string {
  return path.resolve(
    custom ?? path.join(os.tmpdir(), `ai-workflow-packs-${sha256Hex(os.homedir()).slice(0, 24)}`),
  );
}

function resolveNpmPackageDir(pkgName: string, startDir: string): string {
  let current = path.resolve(startDir);
  while (true) {
    const modules = path.join(current, "node_modules");
    const candidate = path.join(modules, ...pkgName.split("/"));
    if (lstatIfPresent(candidate)) {
      assertNoSymlinkPath(current, modules);
      const resolvedModules = fs.realpathSync(modules);
      const resolved = fs.realpathSync(candidate);
      assertNoSymlinkPath(resolvedModules, resolved);
      if (lstatIfPresent(path.join(resolved, "pack.yaml"))) return resolved;
    }
    const parent = path.dirname(current);
    if (parent === current) break;
    current = parent;
  }
  throw new WfError(
    "ERR_PACK_NOT_FOUND",
    `Installed npm pack not found: ${JSON.stringify(pkgName)}.`,
    2,
  );
}

function prepareCache(cacheRoot: string): void {
  assertNoSymlinkPath(cacheRoot, cacheRoot);
  fs.mkdirSync(cacheRoot, { recursive: true, mode: 0o700 });
  const mode = fs.lstatSync(cacheRoot);
  if (
    !mode.isDirectory() ||
    (process.getuid && (mode.uid !== process.getuid() || mode.mode & 0o022))
  ) {
    throw new WfError(
      "ERR_UNSAFE_CACHE",
      "Pack cache must be a directory owned by the current user and protected from other writers.",
      2,
    );
  }
}

function materializeArchive(buf: Buffer, cacheRoot: string, key: string): string {
  prepareCache(cacheRoot);
  const cached = path.join(cacheRoot, `${key}.tgz`);
  const staging = fs.mkdtempSync(path.join(cacheRoot, ".extract-"));
  try {
    extractTarGzToStaging(buf, staging);
    withFileLock(`${cached}.lock`, () => {
      assertNoSymlinkPath(cacheRoot, cached);
      if (lstatIfPresent(cached)) {
        if (!readBufferSafe(cacheRoot, cached, MAX_ARCHIVE_INPUT_BYTES).equals(buf)) {
          throw new WfError(
            "ERR_CACHE_INTEGRITY",
            "Cached archive differs from the verified source.",
            2,
          );
        }
      } else {
        atomicWriteFile(cacheRoot, cached, buf, 0o600);
      }
    });

    return staging;
  } catch (err) {
    fs.rmSync(staging, { recursive: true, force: true });
    throw err;
  }
}

function materializeGitSource(
  url: string,
  ref: string | undefined,
  cacheRoot: string,
  expectedSha?: string,
  subdir?: string,
) {
  prepareCache(cacheRoot);
  const temporary = fs.mkdtempSync(path.join(cacheRoot, ".git-fetch-"));
  const repo = path.join(temporary, "repo");
  const env = { ...process.env };
  for (const key of [
    "GIT_DIR",
    "GIT_WORK_TREE",
    "GIT_COMMON_DIR",
    "GIT_INDEX_FILE",
    "GIT_OBJECT_DIRECTORY",
    "GIT_ALTERNATE_OBJECT_DIRECTORIES",
    "GIT_NAMESPACE",
  ])
    delete env[key];
  env.GIT_ALLOW_PROTOCOL = url.startsWith("file:") ? "file" : "https:ssh";
  env.GIT_TERMINAL_PROMPT = "0";
  env.GIT_NO_REPLACE_OBJECTS = "1";
  const runGit = (args: string[]) =>
    execFileSync(
      "git",
      ["-c", "maintenance.auto=false", "-c", `core.hooksPath=${os.devNull}`, ...args],
      {
        cwd: temporary,
        env,
        stdio: ["ignore", "pipe", "pipe"],
        timeout: 60_000,
        maxBuffer: MAX_ARCHIVE_INPUT_BYTES,
      },
    );
  try {
    runGit(["clone", "--quiet", "--bare", "--no-local", "--", url, repo]);
    const refs =
      !ref || ref === "HEAD" || ref.startsWith("refs/")
        ? [ref ?? "HEAD"]
        : [
            `refs/tags/${ref}`,
            `refs/heads/${ref}`,
            ...(/^[a-f0-9]{7,64}$/i.test(ref) ? [ref] : []),
          ];
    let commit: string | undefined;
    for (const candidate of refs) {
      try {
        commit = runGit([
          "--git-dir",
          repo,
          "rev-parse",
          "--verify",
          "--end-of-options",
          `${candidate}^{commit}`,
        ])
          .toString("ascii")
          .trim();
        break;
      } catch {
        // Try the next literal ref namespace.
      }
    }
    if (!commit || !/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(commit)) {
      throw new WfError("ERR_GIT_REF", "Requested Git revision was not found.", 2);
    }
    if (subdir !== undefined) {
      let treeOid: string;
      try {
        treeOid = runGit([
          "--git-dir",
          repo,
          "rev-parse",
          "--verify",
          "--end-of-options",
          `${commit}:${subdir}`,
        ])
          .toString("ascii")
          .trim();
      } catch {
        throw new WfError(
          "ERR_PACK_NOT_FOUND",
          `Requested Git subdir "${subdir}" was not found as a directory at revision "${commit.slice(0, 12)}".`,
          2,
        );
      }
      if (!/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(treeOid)) {
        throw new WfError(
          "ERR_PACK_NOT_FOUND",
          `Requested Git subdir "${subdir}" did not resolve to a valid Git tree.`,
          2,
        );
      }
      const objectType = runGit(["--git-dir", repo, "cat-file", "-t", treeOid])
        .toString("ascii")
        .trim();
      if (objectType !== "tree") {
        throw new WfError(
          "ERR_PACK_NOT_FOUND",
          `Requested Git subdir "${subdir}" must be a directory (got Git "${objectType}").`,
          2,
        );
      }
    }
    const archiveArgs = [
      "--literal-pathspecs",
      "--git-dir",
      repo,
      "archive",
      "--format=tar.gz",
      commit,
    ];
    if (subdir !== undefined) archiveArgs.push("--", subdir);
    const archive = runGit(archiveArgs);
    const digest = sha256Hex(archive);
    checkIntegrity(expectedSha, digest);
    const key = sha256Hex(JSON.stringify([url, ref ?? null, subdir ?? null, commit, digest]));
    const root = materializeArchive(archive, cacheRoot, `git-${key}`);
    const dir = subdir === undefined ? root : path.join(root, ...subdir.split("/"));
    if (subdir !== undefined) {
      assertNoSymlinkPath(root, dir);
    }
    return {
      root,
      dir,
      commit,
      identity: `git-${key}`,
    };
  } catch (err) {
    if (err instanceof WfError) throw err;
    throw new WfError(
      "ERR_GIT_FETCH",
      "Could not retrieve the Git pack. Check transport, credentials and repository availability.",
      1,
    );
  } finally {
    fs.rmSync(temporary, { recursive: true, force: true });
  }
}

function checkIntegrity(expected: string | undefined, actual: string): void {
  if (expected !== undefined && actual !== expected.toLowerCase()) {
    throw new WfError(
      "ERR_INTEGRITY_MISMATCH",
      `Pack SHA-256 mismatch: expected ${expected}, got ${actual}.`,
      2,
    );
  }
}

function materializeTgzSource(
  absTgz: string,
  expectedSha256: string | undefined,
  cacheRoot: string,
): { dir: string; root: string; resolvedPath: string; sha256: string } {
  const buf = readBufferSafe(path.dirname(absTgz), absTgz, MAX_ARCHIVE_INPUT_BYTES);
  const sha256 = sha256Hex(buf);
  checkIntegrity(expectedSha256, sha256);
  const root = materializeArchive(buf, cacheRoot, `tgz-${sha256}`);
  let dir = root;
  if (!lstatIfPresent(path.join(root, "pack.yaml"))) {
    const entries = fs
      .readdirSync(root, { withFileTypes: true })
      .filter((e) => !e.name.startsWith("."));
    if (entries.length === 1 && entries[0]?.isDirectory()) dir = path.join(root, entries[0].name);
  }
  return { dir, root, resolvedPath: absTgz, sha256 };
}

function loadPackManifest(packDir: string): ParsedPackManifest {
  const absDir = path.resolve(packDir);
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    throw new WfError("ERR_PACK_NOT_FOUND", `Pack directory not found: "${absDir}"`, 2);
  }
  assertNoSymlinkPath(absDir, absDir);

  const manifestPath = path.join(absDir, "pack.yaml");
  if (!fs.existsSync(manifestPath)) {
    throw new WfError("ERR_PACK_INVALID", `Missing "pack.yaml" in pack directory: "${absDir}"`, 2);
  }
  assertNoSymlinkPath(absDir, manifestPath);

  const manifestYaml = decodeUtf8Strict(readBufferSafe(absDir, manifestPath, 1024 * 1024));
  if (manifestYaml === null) {
    throw new WfError("ERR_SCHEMA", "Pack manifest must contain valid UTF-8.", 2);
  }
  return parsePackManifest(manifestYaml, manifestPath);
}

function loadPackFiles(
  absDir: string,
  manifest: ParsedPackManifest,
  remainingBytes: number,
): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const scaffold = manifest.scaffold_dir;
  if (scaffold && isPackMetadataPath(scaffold)) {
    throw new WfError("ERR_SCHEMA", "scaffold_dir cannot reference repository metadata.", 2);
  }
  const contentPrefix = `${resolveContentDir(manifest)}/`;
  const walked = walkFilesSafe(absDir, {
    includeHidden: true,
    skipPath: (rel) => {
      // Reserved content is inspected even when its name would ordinarily be hidden.
      if (
        rel.startsWith(contentPrefix) &&
        isReservedProjectionPath(rel.slice(contentPrefix.length))
      )
        return false;
      if (
        scaffold &&
        (rel === scaffold || rel.startsWith(`${scaffold}/`) || scaffold.startsWith(`${rel}/`))
      )
        return false;
      return isPackMetadataPath(rel) || rel.split("/").some((part) => part.startsWith("."));
    },
    onEntry: (rel, info) => {
      if (
        rel.startsWith(contentPrefix) &&
        isReservedProjectionPath(rel.slice(contentPrefix.length))
      ) {
        throw new WfError(
          "ERR_RESERVED_FILE",
          `Pack content "${rel}" collides with reserved engine metadata.`,
          2,
        );
      }
      if (!scaffold || !rel.startsWith(`${scaffold}/`)) return;
      const tail = rel.slice(scaffold.length + 1);
      const dest = info.isFile() ? tail.replace(/\.tmpl$/, "") : tail;
      if (isProjectControlPath(dest) || isPackMetadataPath(dest)) {
        throw new WfError(
          "ERR_SCAFFOLD_CONTROL_FILE",
          `Scaffold cannot write protected control path "${dest}".`,
          2,
        );
      }
      if (!info.isFile() && !info.isDirectory()) {
        throw new WfError("ERR_NOT_REGULAR_FILE", `Unsupported scaffold entry "${rel}".`, 2);
      }
    },
    maxFiles: MAX_ARCHIVE_ENTRIES,
    maxEntries: MAX_ARCHIVE_ENTRIES * 4,
  });
  let bytes = 0;
  for (const item of walked) {
    if (path.basename(item.relPath) === ".DS_Store") continue;
    const rel = assertSafeRelativePath(item.relPath);
    if (rel !== item.relPath) {
      throw new WfError("ERR_INVALID_PATH", "Pack file must have a canonical portable path.", 2);
    }
    const content = readBufferSafe(
      absDir,
      item.absPath,
      Math.min(MAX_ARCHIVE_FILE_BYTES, MAX_ARCHIVE_INPUT_BYTES - bytes, remainingBytes - bytes),
    );
    bytes += content.length;
    files.set(rel, content);
  }

  return files;
}

function mergeGenerators(
  base?: Record<string, Partial<GeneratorSpec>>,
  child?: Record<string, Partial<GeneratorSpec>>,
): Record<string, Partial<GeneratorSpec>> | undefined {
  if (!base && !child) return undefined;
  const merged: Record<string, Partial<GeneratorSpec>> = Object.create(null);
  if (base) {
    for (const [k, v] of Object.entries(base)) {
      merged[k] = {
        ...v,
        ...(v.default_vars ? { default_vars: { ...v.default_vars } } : {}),
      };
    }
  }
  if (child) {
    for (const [k, v] of Object.entries(child)) {
      const prev = merged[k];
      const next: Partial<GeneratorSpec> = { ...prev, ...v };
      if (prev?.default_vars || v.default_vars) {
        next.default_vars = { ...prev?.default_vars, ...v.default_vars };
      }
      merged[k] = next;
    }
  }
  return merged;
}

function computeMergedDigest(manifest: PackManifest, files: Map<string, Buffer>): string {
  const keys = Array.from(files.keys()).sort();
  const lines: string[] = [`manifest:${JSON.stringify(manifest)}`];
  for (const key of keys) {
    const buf = files.get(key);
    if (buf !== undefined) {
      lines.push(`${key}\0${sha256Hex(buf)}`);
    }
  }
  return sha256Hex(lines.join("\n"));
}

export function resolvePack(sourceRef: PackSourceRef, options: ResolvePackOptions): ResolvedPack {
  const cacheRoot = defaultCacheDir(options.cacheDir);
  const visited = new Set<string>();
  let count = 0;
  let totalPackBytes = 0;
  const snapshots = new Map<string, string>();

  const sourcePath = (candidate: string): string => {
    for (const [root, identity] of snapshots) {
      const rel = path.relative(root, candidate);
      if (!rel || (rel !== ".." && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel))) {
        return `snapshot:${identity}/${rel.split(path.sep).join("/")}`;
      }
    }
    return candidate;
  };

  const resolveRecursive = (
    ref: PackSourceRef,
    baseDir: string,
    scope?: string,
  ): {
    manifest: ParsedPackManifest;
    files: Map<string, Buffer>;
    sources: ResolvedSourceMeta[];
  } => {
    if (++count > 32 || visited.size >= 16) {
      throw new WfError("ERR_EXTENDS_LIMIT", "Pack extends exceeds the resolution limit.", 2);
    }
    const parsed = parseSourceUri(ref);
    let nextScope = scope;
    const resolveLocal = (): string => {
      if (scope && path.isAbsolute(parsed.target)) {
        throw new WfError(
          "ERR_SOURCE_ESCAPE",
          "External pack may only extend local paths within its snapshot.",
          2,
        );
      }
      const abs = path.resolve(baseDir, parsed.target);
      if (scope) assertNoSymlinkPath(scope, abs);
      return abs;
    };
    let packDir: string;
    let meta: ResolvedSourceMeta;
    let visitKey: string;

    if (parsed.protocol === "file") {
      packDir = resolveLocal();
      visitKey = `file:${packDir}`;
      meta = { protocol: "file", raw: ref.source, resolvedPath: sourcePath(packDir) };
    } else if (parsed.protocol === "npm") {
      if (scope)
        throw new WfError(
          "ERR_SOURCE_ESCAPE",
          "External pack cannot search the host node_modules.",
          2,
        );
      packDir = resolveNpmPackageDir(parsed.target, baseDir);
      nextScope = packDir;
      visitKey = `file:${packDir}`;
      meta = { protocol: "npm", raw: ref.source, resolvedPath: sourcePath(packDir) };
    } else if (parsed.protocol === "tgz") {
      const mat = materializeTgzSource(resolveLocal(), ref.sha256, cacheRoot);
      nextScope = mat.root;
      snapshots.set(mat.root, `tgz-${mat.sha256}`);
      packDir = mat.dir;
      visitKey = `tgz:${mat.sha256}`;
      meta = {
        protocol: "tgz",
        raw: ref.source,
        resolvedPath: sourcePath(mat.resolvedPath),
        sha256: mat.sha256,
      };
    } else {
      if (scope && parsed.target.startsWith("file:")) {
        throw new WfError(
          "ERR_SOURCE_ESCAPE",
          "External pack cannot clone a host Git repository.",
          2,
        );
      }
      const mat = materializeGitSource(
        parsed.target,
        parsed.ref,
        cacheRoot,
        ref.sha256,
        parsed.subdir,
      );
      nextScope = mat.dir;
      snapshots.set(mat.root, mat.identity);
      packDir = mat.dir;
      visitKey = `git:${parsed.target}#${mat.commit}${parsed.subdir ? `:${parsed.subdir}` : ""}`;
      meta = {
        protocol: "git",
        raw: ref.source,
        resolvedPath: sourcePath(packDir),
        commit: mat.commit,
      };
      if (parsed.ref !== undefined) {
        meta.ref = parsed.ref;
      }
      if (parsed.subdir !== undefined) {
        meta.subdir = parsed.subdir;
      }
    }

    if (visited.has(visitKey)) {
      throw new WfError(
        "ERR_CIRCULAR_EXTENDS",
        `Circular pack extends detected involving "${ref.source}".`,
        2,
      );
    }
    visited.add(visitKey);

    try {
      const manifest = loadPackManifest(packDir);
      const readFiles = (effective: ParsedPackManifest): Map<string, Buffer> => {
        const files = loadPackFiles(packDir, effective, 128 * 1024 * 1024 - totalPackBytes);
        for (const content of files.values()) totalPackBytes += content.length;
        return files;
      };
      if (!manifest.extends?.length) {
        return { manifest, files: readFiles(manifest), sources: [meta] };
      }

      const mergedFiles = new Map<string, Buffer>();
      const allSources: ResolvedSourceMeta[] = [];
      let mergedLocale: LocaleCode | undefined;
      let mergedContentDir: string | undefined;
      let mergedScaffoldDir: string | undefined;
      let mergedEntry: PackEntrySpec | undefined;
      let mergedGitignore: PackGitignoreSpec | undefined;
      let mergedConfig: ConfigObject | undefined;
      let mergedGenerators: Record<string, Partial<GeneratorSpec>> | undefined;

      for (const parentRef of manifest.extends) {
        const parent = resolveRecursive(parentRef, packDir, nextScope);
        allSources.push(...parent.sources);
        for (const [k, v] of parent.files.entries()) {
          mergedFiles.set(k, v);
        }
        mergedLocale = parent.manifest.locale ?? mergedLocale;
        mergedContentDir = parent.manifest.content_dir ?? mergedContentDir;
        mergedScaffoldDir = parent.manifest.scaffold_dir ?? mergedScaffoldDir;
        mergedEntry = parent.manifest.entry ?? mergedEntry;
        mergedGitignore = parent.manifest.gitignore ?? mergedGitignore;
        if (parent.manifest.config !== undefined) {
          mergedConfig = deepMergeConfig(mergedConfig, parent.manifest.config);
        }
        mergedGenerators = mergeGenerators(mergedGenerators, parent.manifest.generators);
      }

      mergedLocale = manifest.locale ?? mergedLocale;
      mergedContentDir = manifest.content_dir ?? mergedContentDir;
      mergedScaffoldDir = manifest.scaffold_dir ?? mergedScaffoldDir;
      mergedEntry = manifest.entry ?? mergedEntry;
      mergedGitignore = manifest.gitignore ?? mergedGitignore;
      if (manifest.config !== undefined) {
        mergedConfig = deepMergeConfig(mergedConfig, manifest.config);
      }
      mergedGenerators = mergeGenerators(mergedGenerators, manifest.generators);

      const finalManifest: ParsedPackManifest = {
        schema_version: 2,
        name: manifest.name,
        version: manifest.version,
        description: manifest.description,
      };
      if (mergedLocale !== undefined) finalManifest.locale = mergedLocale;
      if (manifest.extends !== undefined) finalManifest.extends = manifest.extends;
      if (mergedContentDir !== undefined) finalManifest.content_dir = mergedContentDir;
      if (mergedScaffoldDir !== undefined) finalManifest.scaffold_dir = mergedScaffoldDir;
      if (mergedEntry !== undefined) finalManifest.entry = mergedEntry;
      if (mergedGitignore !== undefined) finalManifest.gitignore = mergedGitignore;
      if (mergedConfig !== undefined) finalManifest.config = mergedConfig;
      if (mergedGenerators !== undefined) finalManifest.generators = mergedGenerators;

      for (const [rel, content] of readFiles(finalManifest)) mergedFiles.set(rel, content);
      allSources.push(meta);
      return {
        manifest: finalManifest,
        files: mergedFiles,
        sources: allSources,
      };
    } finally {
      visited.delete(visitKey);
    }
  };

  try {
    const resolved = resolveRecursive(sourceRef, path.resolve(options.baseDir));
    validateMergedManifest(resolved.manifest);
    const entries = new Map();
    for (const rel of resolved.files.keys()) registerPortableFile(entries, rel);
    const digest = computeMergedDigest(resolved.manifest, resolved.files);

    return {
      manifest: resolved.manifest,
      files: resolved.files,
      digest,
      sourceChain: resolved.sources,
    };
  } finally {
    for (const directory of snapshots.keys())
      fs.rmSync(directory, { recursive: true, force: true });
  }
}
