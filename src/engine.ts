import fs from "node:fs";
import path from "node:path";
import { isDeepStrictEqual } from "node:util";
import { isScalar, parseAllDocuments, visit } from "yaml";
import {
  MAX_ARCHIVE_ENTRIES,
  MAX_ARCHIVE_FILE_BYTES,
  createDeterministicTarGz,
} from "./archive.js";
import {
  AGENTS_BLOCK_END,
  AGENTS_BLOCK_START,
  GITIGNORE_BLOCK_END,
  GITIGNORE_BLOCK_START,
  MAX_MANAGED_FILE_BYTES,
  assertNoSymlinkPath,
  atomicWriteFile,
  decodeUtf8Strict,
  ensureDirSafe,
  findManagedBlockBounds,
  lstatIfPresent,
  portablePathKey,
  prepareManagedBlock,
  prepareRemoveManagedBlock,
  readBufferSafe,
  readUtf8Strict,
  registerPortableFile,
  resolveSafeChild,
  sha256Hex,
  walkFilesSafe,
  withFileLock,
} from "./fs-safe.js";
import { SUPPORTED_LOCALES, getMessages, resolveLocale } from "./i18n.js";
import { resolvePack } from "./resolver.js";
import {
  DEFAULT_CONTENT_DIR,
  canonicalizeConfig,
  deepMergeConfig,
  isProjectControlPath,
  isReservedProjectionPath,
  parsePackManifest,
  parseProjectConfig,
  resolveContentDir,
  serializeYaml,
} from "./schema.js";
import { writeStagedFile } from "./staging.js";
import {
  type ConfigObject,
  type DiagnosticItem,
  type DoctorReport,
  type GenerateResult,
  type InitResult,
  type PackBundleResult,
  type PackValidationReport,
  type ProjectConfig,
  type ProjectLockfile,
  type ResolvedPack,
  type SyncResult,
  type TemplateVarValue,
  type UninstallResult,
  WfError,
} from "./types.js";

export const PROJECT_CONFIG_FILE = ".ai-project.yaml";
export const PROJECT_LOCAL_CONFIG_FILE = ".ai-project.local.yaml";
export const PROJECT_OVERRIDES_DIR = ".ai-overrides";
export const PROJECT_LOCAL_OVERRIDES_DIR = ".ai-overrides.local";
export const WORKFLOW_DIR_NAME = ".ai-workflow";
export const LOCKFILE_NAME = ".lock.json";
export const PROJECTION_CONFIG_FILE = "config.yaml";

const ITEM_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const GENERATOR_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;
const VAR_KEY_RE = /^[A-Za-z][A-Za-z0-9_]*$/;
const MAX_CONFIG_BYTES = 1024 * 1024;
const MAX_OUTPUT_TOTAL_BYTES = 128 * 1024 * 1024;
const MAX_TREE_ENTRIES = MAX_ARCHIVE_ENTRIES * 4;
const MAX_OVERLAY_TOTAL_BYTES = 32 * 1024 * 1024;
const LOCAL_OVERRIDES_IGNORE_RULE = `/${PROJECT_LOCAL_OVERRIDES_DIR}/`;

export interface EngineOptions {
  cacheDir?: string;
}

interface FileEdit {
  path: string;
  output: Buffer;
  original?: Buffer;
}

interface OverlayLayers {
  project: Map<string, Buffer>;
  local: Map<string, Buffer>;
  digest: string;
}

function buildAgentsManagedBlock(pack: ResolvedPack, config: ProjectConfig): string {
  const m = pack.manifest;
  const msg = getMessages(resolveLocale(config.locale, m.locale));
  let body: string;
  if (m.entry === undefined) {
    body = msg.defaultAgentsEntry(m.name, m.version);
  } else if (typeof m.entry === "string") {
    body = m.entry;
  } else {
    const raw = pack.files.get(m.entry.file);
    if (!raw) {
      throw new WfError(
        "ERR_PACK_MISSING_FILE",
        `Pack "${m.name}" references missing entry file "${m.entry.file}".`,
        2,
      );
    }
    body = requireText(raw, m.entry.file)
      .replace(/^\uFEFF/, "")
      .trim();
    if (!body) {
      throw new WfError("ERR_SCHEMA", `Entry file "${m.entry.file}" cannot be empty.`, 2);
    }
  }
  const normalized = body.replaceAll("\r\n", "\n");
  if (/\p{Cc}/u.test(normalized.replace(/[\n\t]/g, ""))) {
    throw new WfError("ERR_SCHEMA", "Pack entry text contains unsupported control characters.", 2);
  }
  if (normalized.includes(AGENTS_BLOCK_START) || normalized.includes(AGENTS_BLOCK_END)) {
    throw new WfError(
      "ERR_MANAGED_BLOCK_CORRUPT",
      "Pack entry text cannot contain managed block markers.",
      2,
    );
  }
  return boundedManagedBody(normalized);
}

function boundedManagedBody(body: string): string {
  if (Buffer.byteLength(body) > MAX_CONFIG_BYTES) {
    throw new WfError("ERR_FILE_LIMIT", "Pack managed block exceeds the metadata size limit.", 2);
  }
  return body;
}

function buildDefaultGitignoreBlock(pack: ResolvedPack, config: ProjectConfig): string {
  const m = pack.manifest;
  const msg = getMessages(resolveLocale(config.locale, m.locale));
  const extraLines: string[] = [];

  const pushRule = (line: string): void => {
    const trimmed = line.trim();
    if (trimmed === GITIGNORE_BLOCK_START || trimmed === GITIGNORE_BLOCK_END) {
      throw new WfError(
        "ERR_MANAGED_BLOCK_CORRUPT",
        "Pack gitignore rules cannot contain managed block markers.",
        2,
      );
    }
    if (!trimmed || line.startsWith("#")) return;
    if (/\p{Cc}/u.test(line)) {
      throw new WfError(
        "ERR_SCHEMA",
        "Pack gitignore rules contain unsupported control characters.",
        2,
      );
    }
    extraLines.push(line);
  };

  if (Array.isArray(m.gitignore)) {
    for (const rule of m.gitignore) pushRule(rule);
  } else if (m.gitignore !== undefined) {
    const raw = pack.files.get(m.gitignore.file);
    if (!raw) {
      throw new WfError(
        "ERR_PACK_MISSING_FILE",
        `Pack "${m.name}" references missing gitignore file "${m.gitignore.file}".`,
        2,
      );
    }
    const text = requireText(raw, m.gitignore.file).replace(/^\uFEFF/, "");
    for (const line of text.split(/\r?\n/)) {
      pushRule(line);
    }
  }

  // Engine only enforces its own control-plane ignore lines.
  const required = [
    "/.ai-workflow/",
    "/.ai-workflow.lock",
    "/.ai-workflow.__txn-*/",
    "/.ai-project.local.yaml",
    LOCAL_OVERRIDES_IGNORE_RULE,
  ];
  // Git uses the last matching pattern, including repeated Pack patterns.
  const merged = [...extraLines, ...required];
  return boundedManagedBody([msg.gitignoreHeader, ...merged].join("\n"));
}

function loadProjectConfigFromDisk(absProject: string): {
  team: ProjectConfig;
  effective: ProjectConfig;
} {
  const configPath = resolveSafeChild(absProject, PROJECT_CONFIG_FILE);
  if (!lstatIfPresent(configPath)?.isFile()) {
    throw new WfError(
      "ERR_PROJECT_NOT_INITIALIZED",
      `Missing ${PROJECT_CONFIG_FILE} in "${absProject}". Run "wf init" first.`,
      2,
    );
  }
  const baseYaml = readUtf8Strict(configPath, absProject, MAX_CONFIG_BYTES);
  if (baseYaml === null) {
    throw new WfError("ERR_SCHEMA", "Project config must contain valid UTF-8 text.", 2);
  }
  const localPath = resolveSafeChild(absProject, PROJECT_LOCAL_CONFIG_FILE);
  const localYaml = lstatIfPresent(localPath)
    ? readUtf8Strict(localPath, absProject, MAX_CONFIG_BYTES)
    : undefined;
  if (localYaml === null) {
    throw new WfError("ERR_SCHEMA", "Local project config must contain valid UTF-8 text.", 2);
  }
  const team = parseProjectConfig(baseYaml);
  return {
    team,
    effective: localYaml === undefined ? team : parseProjectConfig(baseYaml, localYaml),
  };
}

function loadOverlayDir(absProject: string, dirName: string): Map<string, Buffer> {
  const files = new Map<string, Buffer>();
  const dirPath = resolveSafeChild(absProject, dirName);
  const stat = lstatIfPresent(dirPath);
  if (!stat) return files;
  if (!stat.isDirectory()) {
    throw new WfError("ERR_OVERLAY_INVALID", `Overlay path "${dirName}" must be a directory.`, 2);
  }
  const walked = walkFilesSafe(dirPath, {
    includeHidden: true,
    maxFiles: MAX_ARCHIVE_ENTRIES,
    maxEntries: MAX_TREE_ENTRIES,
    onEntry: (rel, info) => {
      if (rel.split("/").some((part) => part.startsWith("."))) {
        if (path.basename(rel) === ".DS_Store" && info.isFile()) return;
        throw new WfError(
          "ERR_OVERLAY_CONTROL_FILE",
          `Overlay "${dirName}" cannot target hidden or control path "${rel}".`,
          2,
        );
      }
      if (!info.isDirectory() && !info.isFile()) {
        throw new WfError("ERR_OVERLAY_INVALID", `Unsupported overlay entry "${rel}".`, 2);
      }
    },
  });
  const entries = new Map();
  let totalBytes = 0;
  for (const item of walked) {
    const rel = item.relPath;
    if (path.basename(rel) === ".DS_Store") continue;
    if (isReservedProjectionPath(rel)) {
      throw new WfError(
        "ERR_RESERVED_FILE",
        `Overlay "${dirName}" cannot overwrite engine-managed file "${rel}". Use .ai-project.yaml or .ai-project.local.yaml "config" instead.`,
        2,
      );
    }
    registerPortableFile(entries, rel);
    const buf = readBufferSafe(
      dirPath,
      item.absPath,
      Math.min(MAX_ARCHIVE_FILE_BYTES, MAX_OVERLAY_TOTAL_BYTES - totalBytes),
    );
    totalBytes += buf.length;
    files.set(rel, buf);
  }
  return files;
}

function loadOverlayLayers(absProject: string): OverlayLayers {
  const project = loadOverlayDir(absProject, PROJECT_OVERRIDES_DIR);
  const local = loadOverlayDir(absProject, PROJECT_LOCAL_OVERRIDES_DIR);

  const lines: string[] = [];
  for (const key of Array.from(project.keys()).sort()) {
    const buf = project.get(key);
    if (buf !== undefined) lines.push(`project:${key}\0${sha256Hex(buf)}`);
  }
  for (const key of Array.from(local.keys()).sort()) {
    const buf = local.get(key);
    if (buf !== undefined) lines.push(`local:${key}\0${sha256Hex(buf)}`);
  }
  return {
    project,
    local,
    digest: sha256Hex(lines.join("\n")),
  };
}

function applyOverlayLayer(projected: Map<string, Buffer>, overlay: Map<string, Buffer>): void {
  for (const [rel, data] of overlay) {
    if (!rel.endsWith(".append.md")) projected.set(rel, data);
  }
  for (const [rel, data] of overlay) {
    if (!rel.endsWith(".append.md")) continue;
    const targetRel = `${rel.slice(0, -".append.md".length)}.md`;
    if (path.basename(targetRel).startsWith(".") || isReservedProjectionPath(targetRel)) {
      throw new WfError("ERR_OVERLAY_CONTROL_FILE", `Invalid append target "${targetRel}".`, 2);
    }
    const extra = requireText(data, rel);
    const existing = projected.get(targetRel);
    if (existing === undefined) {
      projected.set(targetRel, data);
      continue;
    }
    const base = requireText(existing, targetRel);
    if (extra.length === 0 || extra === "\uFEFF") continue;
    const text = `${base.trimEnd()}\n\n${extra.trimStart()}`;
    if (Buffer.byteLength(text) > MAX_ARCHIVE_FILE_BYTES) {
      throw new WfError("ERR_FILE_LIMIT", `Append exceeds file size limit: "${targetRel}".`, 2);
    }
    projected.set(targetRel, Buffer.from(text));
  }
  validateFileTree(projected);
}

function validateFileTree(files: Map<string, Buffer>) {
  if (files.size > MAX_ARCHIVE_ENTRIES) {
    throw new WfError("ERR_FILE_LIMIT", "Managed output has too many files.", 2);
  }
  const entries = new Map<string, { relative: string; directory: boolean }>();
  let bytes = 0;
  for (const [rel, data] of files) {
    registerPortableFile(entries, rel);
    bytes += data.length;
    if (
      entries.size > MAX_TREE_ENTRIES ||
      bytes > MAX_OUTPUT_TOTAL_BYTES ||
      data.length > MAX_ARCHIVE_FILE_BYTES
    ) {
      throw new WfError("ERR_FILE_LIMIT", "Managed output exceeds the file tree budget.", 2);
    }
  }
  return entries;
}

function requireText(data: Buffer, relative: string): string {
  const text = decodeUtf8Strict(data);
  if (text === null) {
    throw new WfError("ERR_TEMPLATE_ENCODING", `Expected UTF-8 text at "${relative}".`, 2);
  }
  return text;
}

const PLACEHOLDER = /\{\{([A-Z][A-Z0-9_]*)\}\}/g;

function renderTemplate(raw: string, vars: Record<string, string>): string {
  function* replacements(): Iterable<TextEdit> {
    for (const match of raw.matchAll(PLACEHOLDER)) {
      const value = vars[match[1] ?? ""];
      if (value !== undefined) {
        yield { start: match.index, end: match.index + match[0].length, value };
      }
    }
  }
  return applyTextEdits(raw, replacements());
}

interface TextEdit {
  start: number;
  end: number;
  value: string;
}

function applyTextEdits(raw: string, edits: Iterable<TextEdit>): string {
  const parts: string[] = [];
  let end = 0;
  let bytes = 0;
  for (const edit of edits) {
    const prefix = raw.slice(end, edit.start);
    bytes += Buffer.byteLength(prefix) + Buffer.byteLength(edit.value);
    if (bytes > MAX_ARCHIVE_FILE_BYTES) {
      throw new WfError("ERR_FILE_LIMIT", "Rendered template exceeds the file size limit.", 2);
    }
    parts.push(prefix, edit.value);
    end = edit.end;
  }
  const rest = raw.slice(end);
  if (bytes + Buffer.byteLength(rest) > MAX_ARCHIVE_FILE_BYTES) {
    throw new WfError("ERR_FILE_LIMIT", "Rendered template exceeds the file size limit.", 2);
  }
  return parts.join("") + rest;
}

function yamlQuotedScalar(value: string): string {
  return JSON.stringify(value).replace(
    /[\x7f-\x9f\u2028\u2029\ufeff\ufffe\uffff]/g,
    (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`,
  );
}

function renderYamlTemplate(
  raw: string,
  relative: string,
  vars: Record<string, TemplateVarValue>,
  plainVars: Record<string, string>,
): string {
  const invalid = (detail: string): never => {
    throw new WfError("ERR_TEMPLATE_YAML", `Invalid YAML template "${relative}": ${detail}`, 2);
  };
  if (Buffer.byteLength(raw) > MAX_CONFIG_BYTES) {
    return invalid("YAML template exceeds the size limit.");
  }
  const usedMarkers = new Set(raw.match(/[\uE000-\uF8FF]/g));
  let marker = 0xe000;
  while (marker <= 0xf8ff && usedMarkers.has(String.fromCharCode(marker))) marker++;
  if (marker > 0xf8ff) return invalid("No available placeholder marker.");
  const delimiter = String.fromCharCode(marker).repeat(2);
  const token = new RegExp(`${delimiter}([A-Z][A-Z0-9_]*)${delimiter}`, "g");
  const masked = raw.replace(PLACEHOLDER, (_match, key: string) => delimiter + key + delimiter);
  const edits: TextEdit[] = [];
  let replacementBytes = 0;
  for (const document of parseAllDocuments(masked, { uniqueKeys: true })) {
    if (document.errors.length > 0) invalid(document.errors[0]?.code ?? "parse error");
    visit(document, {
      Scalar(_key, node) {
        if (!isScalar(node) || typeof node.value !== "string" || !node.range) return;
        const [start, end] = node.range;
        const original = raw.slice(start, end);
        if (!node.value.includes(delimiter)) return;
        for (const match of node.value.matchAll(token)) {
          if (!Object.hasOwn(vars, match[1] ?? "")) invalid(`Unknown variable ${match[1]}.`);
        }
        const bare = /^\{\{([A-Z][A-Z0-9_]*)\}\}$/.exec(original);
        const value = bare?.[1] === undefined ? undefined : vars[bare[1]];
        const text =
          typeof value === "boolean" || typeof value === "number"
            ? String(value)
            : yamlQuotedScalar(
                renderTemplate(
                  node.value.replace(token, (_match, key: string) => `{{${key}}}`),
                  plainVars,
                ),
              );
        const newline = /(?:\r?\n)+$/.exec(original)?.[0] ?? "";
        replacementBytes += Buffer.byteLength(text) + Buffer.byteLength(newline);
        if (replacementBytes > MAX_ARCHIVE_FILE_BYTES) {
          throw new WfError("ERR_FILE_LIMIT", "Rendered YAML exceeds the file size limit.", 2);
        }
        edits.push({ start, end, value: text + newline });
      },
    });
  }
  const rendered = applyTextEdits(
    raw,
    edits.sort((a, b) => a.start - b.start),
  );
  for (const document of parseAllDocuments(rendered, { uniqueKeys: true })) {
    if (document.errors.length > 0) invalid(document.errors[0]?.code ?? "parse error");
  }
  return rendered;
}

function todayIso(): string {
  return new Date().toISOString().slice(0, 10);
}

function applyEdit(root: string, edit: FileEdit): void {
  atomicWriteFile(root, edit.path, edit.output, undefined, edit.original ?? null);
}

function undoEdits(root: string, edits: FileEdit[]): void {
  const failures: unknown[] = [];
  for (const edit of [...edits].reverse()) {
    try {
      if (edit.original === undefined) {
        if (!readBufferSafe(root, edit.path, edit.output.length).equals(edit.output)) {
          throw new WfError("ERR_CONCURRENT_WRITE", "File changed during rollback.", 1);
        }
        assertNoSymlinkPath(root, edit.path);
        fs.unlinkSync(edit.path);
      } else {
        applyEdit(root, { path: edit.path, original: edit.output, output: edit.original });
      }
    } catch (error) {
      failures.push(error);
    }
  }
  if (failures.length > 0) {
    throw new WfError(
      "ERR_ROLLBACK_FAILED",
      `Failed to restore ${failures.length} edited project file(s).`,
      1,
    );
  }
}

function requireEnabled(config: ProjectConfig): void {
  if (!config.workflow_enabled) {
    throw new WfError("ERR_WORKFLOW_DISABLED", "workflow_enabled is false in .ai-project.yaml.", 2);
  }
}

function resolveProjectPack(
  absProject: string,
  config: ProjectConfig,
  options?: EngineOptions,
): ResolvedPack {
  const resolveOpts =
    options?.cacheDir !== undefined
      ? { baseDir: absProject, cacheDir: options.cacheDir }
      : { baseDir: absProject };
  return resolvePack(config.pack, resolveOpts);
}

function resolveProjectPacks(
  absProject: string,
  team: ProjectConfig,
  effective: ProjectConfig,
  options?: EngineOptions,
): { teamPack: ResolvedPack; activePack: ResolvedPack } {
  const teamPack = resolveProjectPack(absProject, team, options);
  const activePack = isDeepStrictEqual(team.pack, effective.pack)
    ? teamPack
    : resolveProjectPack(absProject, effective, options);
  return { teamPack, activePack };
}

function configDigest(config: ProjectConfig): string {
  return sha256Hex(
    JSON.stringify({
      schema_version: config.schema_version,
      workflow_enabled: config.workflow_enabled,
      ...(config.locale !== undefined ? { locale: config.locale } : {}),
      pack: config.pack,
      config: canonicalizeConfig(config.config),
    }),
  );
}

function buildProjection(
  pack: ResolvedPack,
  config: ProjectConfig,
  overlays: OverlayLayers,
): Map<string, Buffer> {
  const projected = new Map<string, Buffer>();
  const m = pack.manifest;
  checkPackReferences(pack);
  const contentDir = resolveContentDir(m);
  const prefix = `${contentDir}/`;

  for (const [rel, data] of pack.files) {
    if (!rel.startsWith(prefix)) continue;
    const outRel = rel.slice(prefix.length);
    if (isReservedProjectionPath(outRel)) {
      throw new WfError(
        "ERR_RESERVED_FILE",
        `Pack content "${rel}" collides with reserved engine file "${outRel}".`,
        2,
      );
    }
    if (projected.has(outRel)) {
      throw new WfError("ERR_PATH_COLLISION", `Multiple Pack assets project to "${outRel}".`, 2);
    }
    projected.set(outRel, data);
  }

  validateFileTree(projected);

  // Apply Layer 3 (project .ai-overrides/) then Layer 4 (personal .ai-overrides.local/)
  applyOverlayLayer(projected, overlays.project);
  applyOverlayLayer(projected, overlays.local);

  // Materialize 4-layer merged config into .ai-workflow/config.yaml when non-empty
  const mergedConfig = deepMergeConfig(m.config, config.config);
  if (Object.keys(mergedConfig).length > 0) {
    const configBytes = Buffer.from(serializeYaml(canonicalizeConfig(mergedConfig)), "utf8");
    if (configBytes.length > MAX_CONFIG_BYTES) {
      throw new WfError("ERR_FILE_LIMIT", "Merged config exceeds the metadata size limit.", 2);
    }
    projected.set(PROJECTION_CONFIG_FILE, configBytes);
    validateFileTree(projected);
  }

  return projected;
}

function expectedLock(
  pack: ResolvedPack,
  config: ProjectConfig,
  overlays: OverlayLayers,
): Omit<ProjectLockfile, "synced_at"> {
  return {
    schema_version: 2,
    pack_name: pack.manifest.name,
    pack_version: pack.manifest.version,
    pack_digest: pack.digest,
    config_digest: configDigest(config),
    overlay_digest: overlays.digest,
    sources: pack.sourceChain,
  };
}

function serializeLock(lock: ProjectLockfile): Buffer {
  const bytes = Buffer.from(`${JSON.stringify(lock, null, 2)}\n`, "utf8");
  if (bytes.length > MAX_CONFIG_BYTES) {
    throw new WfError("ERR_FILE_LIMIT", "Lockfile exceeds the project metadata size limit.", 2);
  }
  return bytes;
}

function scaffoldOutputs(pack: ResolvedPack, vars: Record<string, string>): Map<string, Buffer> {
  const outputs = new Map<string, Buffer>();
  const scaffoldDir = pack.manifest.scaffold_dir;
  if (!scaffoldDir) return outputs;
  const prefix = `${scaffoldDir}/`;
  for (const [relative, data] of pack.files) {
    if (!relative.startsWith(prefix)) continue;
    const tail = relative.slice(prefix.length);
    const render = tail.endsWith(".tmpl");
    const dest = render ? tail.slice(0, -5) : tail;
    if (isProjectControlPath(dest)) {
      throw new WfError(
        "ERR_SCAFFOLD_CONTROL_FILE",
        `Scaffold cannot write protected control path "${dest}".`,
        2,
      );
    }
    if (outputs.has(dest)) {
      throw new WfError("ERR_PATH_COLLISION", `Multiple scaffold assets target "${dest}".`, 2);
    }
    let output = data;
    if (render) {
      const text = requireText(data, relative);
      output = Buffer.from(
        /\.ya?ml$/i.test(dest)
          ? renderYamlTemplate(text, relative, vars, vars)
          : renderTemplate(text, vars),
      );
    }
    outputs.set(dest, output);
  }
  validateFileTree(outputs);
  return outputs;
}

function parseProjectionLock(bytes: Buffer, allowBom = false): Record<string, unknown> | null {
  const text = decodeUtf8Strict(bytes);
  if (text === null) return null;
  try {
    const lock: unknown = JSON.parse(allowBom ? text.replace(/^\uFEFF/, "") : text);
    return lock && typeof lock === "object" && !Array.isArray(lock)
      ? (lock as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function isValidLockTimestamp(timestamp: unknown): timestamp is string {
  return (
    typeof timestamp === "string" &&
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(timestamp) &&
    Number.isFinite(Date.parse(timestamp)) &&
    new Date(timestamp).toISOString() === timestamp
  );
}

function assertProjectionRootUnchanged(root: string, before: fs.Stats): void {
  const after = lstatIfPresent(root);
  if (
    before.dev !== after?.dev ||
    before.ino !== after.ino ||
    before.mtimeMs !== after.mtimeMs ||
    before.ctimeMs !== after.ctimeMs
  ) {
    throw new WfError("ERR_CONCURRENT_READ", "Projection changed during verification.", 1);
  }
}

function projectionMatches(
  root: string,
  rootStat: fs.Stats,
  lockBytes: Buffer,
  projected: Map<string, Buffer>,
  expectedEntries: ReturnType<typeof validateFileTree>,
): boolean {
  const uid = process.geteuid?.();
  const checkPermissions = (rel: string, info: fs.Stats, allowedMode: number): void => {
    // Allow restrictive umasks and setgid inherited by directories from their parents.
    if (uid !== undefined && (info.uid !== uid || (info.mode & 0o7777 & ~allowedMode) !== 0)) {
      throw new WfError(
        "PROJECTION_PERMISSIONS",
        `Unexpected owner or permissions at "${rel}".`,
        2,
      );
    }
  };
  checkPermissions(WORKFLOW_DIR_NAME, rootStat, 0o2700);

  let drifted = false;
  const actualEntries = new Set<string>();
  walkFilesSafe(root, {
    includeHidden: true,
    maxFiles: MAX_ARCHIVE_ENTRIES,
    maxEntries: MAX_TREE_ENTRIES,
    onEntry: (rel, info) => {
      if (drifted) return;
      const key = portablePathKey(rel);
      const entry = expectedEntries.get(key);
      if (
        !entry ||
        actualEntries.has(key) ||
        entry.relative.normalize("NFC") !== rel.normalize("NFC") ||
        (entry.directory ? !info.isDirectory() : !info.isFile())
      ) {
        drifted = true;
        return;
      }
      actualEntries.add(key);
      checkPermissions(rel, info, entry.directory ? 0o2777 : 0o644);
      if (entry.directory) return;
      if (info.nlink !== 1) {
        throw new WfError("PROJECTION_HARDLINK", `Expected a single link at "${rel}".`, 2);
      }
      const content = entry.relative === LOCKFILE_NAME ? lockBytes : projected.get(entry.relative);
      if (
        !content ||
        info.size !== content.length ||
        !readBufferSafe(root, path.join(root, rel), content.length).equals(content)
      ) {
        drifted = true;
      }
    },
  });
  assertProjectionRootUnchanged(root, rootStat);
  return !drifted && actualEntries.size === expectedEntries.size;
}

function syncLocked(
  absProject: string,
  config: ProjectConfig,
  pack: ResolvedPack,
  teamConfig: ProjectConfig,
  teamPack: ResolvedPack,
): SyncResult {
  const overlays = loadOverlayLayers(absProject);
  const projected = buildProjection(pack, config, overlays);
  const m = pack.manifest;
  const lockMeta = expectedLock(pack, config, overlays);
  const lockfile: ProjectLockfile = {
    ...lockMeta,
    synced_at: new Date().toISOString(),
  };
  projected.set(LOCKFILE_NAME, serializeLock(lockfile));
  const expectedEntries = validateFileTree(projected);

  if (teamPack !== pack) checkPackReferences(teamPack);
  const msg = getMessages(resolveLocale(teamConfig.locale, teamPack.manifest.locale));
  const agentsPath = resolveSafeChild(absProject, "AGENTS.md");
  const agents = prepareManagedBlock(
    absProject,
    agentsPath,
    AGENTS_BLOCK_START,
    AGENTS_BLOCK_END,
    buildAgentsManagedBlock(teamPack, teamConfig),
    {
      position: "top",
      createDefaultPrefix: msg.agentsDefaultHeader(
        path.basename(absProject).replace(/\p{Cc}/gu, " "),
      ),
    },
  );
  const gitignorePath = resolveSafeChild(absProject, ".gitignore");
  const gitignore = prepareManagedBlock(
    absProject,
    gitignorePath,
    GITIGNORE_BLOCK_START,
    GITIGNORE_BLOCK_END,
    buildDefaultGitignoreBlock(teamPack, teamConfig),
    { moveToEnd: true },
  );
  const edits: FileEdit[] = [];
  for (const [file, update] of [
    [agentsPath, agents],
    [gitignorePath, gitignore],
  ] as const) {
    if (update.output) {
      edits.push({
        path: file,
        output: update.output,
        ...(update.original ? { original: update.original } : {}),
      });
    }
  }

  const wfDir = resolveSafeChild(absProject, WORKFLOW_DIR_NAME);
  const existing = lstatIfPresent(wfDir);
  if (existing && !existing.isDirectory()) {
    throw new WfError("ERR_WORKFLOW_DIR_INVALID", `${WORKFLOW_DIR_NAME} must be a directory.`, 2);
  }
  let upToDate = false;
  if (existing) {
    const previousLock = resolveSafeChild(wfDir, LOCKFILE_NAME);
    const lockBytes = lstatIfPresent(previousLock)?.isFile()
      ? readBufferSafe(wfDir, previousLock, MAX_CONFIG_BYTES)
      : undefined;
    const lock = lockBytes && parseProjectionLock(lockBytes, true);
    if (
      !lockBytes ||
      lock?.schema_version !== 2 ||
      typeof lock.pack_name !== "string" ||
      typeof lock.pack_digest !== "string" ||
      !Array.isArray(lock.sources)
    ) {
      throw new WfError(
        "ERR_UNMANAGED_WORKFLOW_DIR",
        `Refusing to replace unmanaged directory "${WORKFLOW_DIR_NAME}".`,
        2,
      );
    }
    try {
      const { synced_at: timestamp } = lock;
      upToDate =
        isValidLockTimestamp(timestamp) &&
        lockBytes.equals(serializeLock({ ...lockMeta, synced_at: timestamp })) &&
        projectionMatches(wfDir, existing, lockBytes, projected, expectedEntries);
    } catch (error) {
      if (error instanceof WfError && error.code === "ERR_CONCURRENT_READ") throw error;
      // A managed projection that cannot be verified must be rebuilt.
    }
  }

  const transactionDir = upToDate
    ? undefined
    : fs.mkdtempSync(path.join(absProject, ".ai-workflow.__txn-"));
  const transaction = transactionDir
    ? {
        dir: transactionDir,
        staging: path.join(transactionDir, "projection"),
        backup: path.join(transactionDir, "previous"),
      }
    : undefined;
  const done: FileEdit[] = [];
  let moved = false;

  try {
    if (transaction) {
      const { staging } = transaction;
      // The projection can contain personal config and overlay files.
      fs.mkdirSync(staging, { mode: 0o700 });
      for (const [rel, data] of projected) {
        writeStagedFile(staging, path.join(staging, rel), data);
      }
    }

    for (const edit of edits) {
      applyEdit(absProject, edit);
      done.push(edit);
    }

    if (transaction) {
      if (existing) {
        assertNoSymlinkPath(absProject, wfDir);
        const current = lstatIfPresent(wfDir);
        if (current?.dev !== existing.dev || current.ino !== existing.ino) {
          throw new WfError("ERR_CONCURRENT_WRITE", "Projection changed during sync.", 1);
        }
        fs.renameSync(wfDir, transaction.backup);
        moved = true;
      } else if (lstatIfPresent(wfDir)) {
        throw new WfError("ERR_CONCURRENT_WRITE", `${WORKFLOW_DIR_NAME} appeared during sync.`, 1);
      }
      fs.renameSync(transaction.staging, wfDir);
    } else if (existing && done.length > 0) {
      assertProjectionRootUnchanged(wfDir, existing);
    }
  } catch (err) {
    let cleanupError: unknown;
    try {
      if (transaction && moved) {
        if (lstatIfPresent(wfDir)) throw new Error("Projection path occupied during rollback.");
        fs.renameSync(transaction.backup, wfDir);
      }
    } catch (restoreErr) {
      cleanupError = restoreErr;
    }
    try {
      undoEdits(absProject, done);
    } catch (undoErr) {
      cleanupError ??= undoErr;
    }
    try {
      if (transaction && (!moved || !lstatIfPresent(transaction.backup))) {
        fs.rmSync(transaction.dir, { recursive: true, force: true });
      }
    } catch (removeErr) {
      cleanupError ??= removeErr;
    }
    if (cleanupError) {
      throw new WfError(
        "ERR_ROLLBACK_FAILED",
        `Sync failed (${(err as Error).message}) and rollback did not fully complete: ${(cleanupError as Error).message}.${transaction ? ` Transaction: "${transaction.dir}".` : ""}`,
        1,
      );
    }
    throw err;
  }

  let cleanupPending: string | undefined;
  try {
    if (transaction) fs.rmSync(transaction.dir, { recursive: true, force: true });
  } catch {
    cleanupPending = transaction?.dir;
  }
  return {
    project_dir: absProject,
    pack_name: m.name,
    pack_version: m.version,
    pack_digest: pack.digest,
    ...(cleanupPending === undefined ? {} : { cleanup_pending: cleanupPending }),
    overlay_digest: overlays.digest,
    projected_files: projected.size,
    agents_md_updated: agents.changed,
  };
}

export function syncProject(projectDir: string, options?: EngineOptions): SyncResult {
  const absProject = path.resolve(projectDir);
  assertNoSymlinkPath(absProject, absProject);
  const lockPath = path.join(absProject, ".ai-workflow.lock");

  return withFileLock(lockPath, () => {
    const { team, effective } = loadProjectConfigFromDisk(absProject);
    requireEnabled(effective);
    const { teamPack, activePack } = resolveProjectPacks(absProject, team, effective, options);
    return syncLocked(absProject, effective, activePack, team, teamPack);
  });
}

export interface InitProjectOptions extends EngineOptions {
  packSource: string;
  packRef?: string;
  packSubdir?: string;
  packSha256?: string;
  config?: ConfigObject;
  force?: boolean;
}

export function initProject(projectDir: string, options: InitProjectOptions): InitResult {
  const absProject = path.resolve(projectDir);
  if (!lstatIfPresent(absProject)) {
    assertNoSymlinkPath(path.dirname(absProject), path.dirname(absProject));
  }
  fs.mkdirSync(absProject, { recursive: true });
  assertNoSymlinkPath(absProject, absProject);
  const lockPath = path.join(absProject, ".ai-workflow.lock");

  return withFileLock(lockPath, () => {
    const configPath = resolveSafeChild(absProject, PROJECT_CONFIG_FILE);
    const hasConfig = Boolean(lstatIfPresent(configPath));
    const packRefObj = {
      source: options.packSource,
      ...(options.packRef !== undefined ? { ref: options.packRef } : {}),
      ...(options.packSubdir !== undefined ? { subdir: options.packSubdir } : {}),
      ...(options.packSha256 !== undefined ? { sha256: options.packSha256 } : {}),
    };
    const createdFiles: string[] = [];
    const skippedFiles: string[] = [];
    const edits: FileEdit[] = [];

    const localPath = resolveSafeChild(absProject, PROJECT_LOCAL_CONFIG_FILE);
    const localYaml = lstatIfPresent(localPath)
      ? readUtf8Strict(localPath, absProject, MAX_CONFIG_BYTES)
      : undefined;
    if (localYaml === null) {
      throw new WfError("ERR_SCHEMA", "Local project config must contain valid UTF-8 text.", 2);
    }

    const writeConfig = !hasConfig || options.force === true;
    const configObj: Record<string, unknown> = {
      schema_version: 2,
      workflow_enabled: true,
      pack: packRefObj,
      ...(options.config && Object.keys(options.config).length > 0
        ? { config: options.config }
        : {}),
    };
    const baseYaml = writeConfig
      ? serializeYaml(configObj)
      : readUtf8Strict(configPath, absProject, MAX_CONFIG_BYTES);
    if (baseYaml === null) {
      throw new WfError("ERR_SCHEMA", "Project config must contain valid UTF-8 text.", 2);
    }
    const teamConfig = parseProjectConfig(baseYaml);
    let config = parseProjectConfig(baseYaml, localYaml);
    requireEnabled(config);
    const { teamPack, activePack } = resolveProjectPacks(absProject, teamConfig, config, options);
    if (writeConfig) {
      configObj.pack = teamConfig.pack;
      const yaml = serializeYaml(configObj);
      config = parseProjectConfig(yaml, localYaml);
      const msg = getMessages(resolveLocale(teamConfig.locale, teamPack.manifest.locale));
      const output = Buffer.from(`${msg.projectConfigHeader}\n${yaml}`);
      if (output.length > MAX_CONFIG_BYTES) {
        throw new WfError("ERR_FILE_LIMIT", "Project config exceeds the metadata size limit.", 2);
      }
      edits.push({
        path: configPath,
        output,
        ...(hasConfig
          ? { original: readBufferSafe(absProject, configPath, MAX_CONFIG_BYTES) }
          : {}),
      });
      createdFiles.push(PROJECT_CONFIG_FILE);
    } else {
      skippedFiles.push(PROJECT_CONFIG_FILE);
    }

    const scaffold = scaffoldOutputs(teamPack, {
      PROJECT_NAME: path.basename(absProject),
      DATE: todayIso(),
    });
    for (const [destRel, output] of scaffold) {
      const destAbs = resolveSafeChild(absProject, destRel);
      if (lstatIfPresent(destAbs)) {
        skippedFiles.push(destRel);
      } else {
        edits.push({ path: destAbs, output });
        createdFiles.push(destRel);
      }
    }

    const done: FileEdit[] = [];
    try {
      for (const edit of edits) {
        applyEdit(absProject, edit);
        done.push(edit);
      }
      const sync = syncLocked(absProject, config, activePack, teamConfig, teamPack);
      return {
        project_dir: absProject,
        created_files: createdFiles.sort(),
        skipped_files: skippedFiles.sort(),
        sync,
      };
    } catch (err) {
      undoEdits(absProject, done);
      throw err;
    }
  });
}

export interface UninstallProjectOptions {
  purge?: boolean;
  dryRun?: boolean;
}

function isManagedWorkflowDir(wfDir: string): boolean {
  const previousLock = resolveSafeChild(wfDir, LOCKFILE_NAME);
  const lockBytes = lstatIfPresent(previousLock)?.isFile()
    ? readBufferSafe(wfDir, previousLock, MAX_CONFIG_BYTES)
    : undefined;
  const lock = lockBytes && parseProjectionLock(lockBytes, true);
  return Boolean(
    lockBytes &&
      lock?.schema_version === 2 &&
      typeof lock.pack_name === "string" &&
      typeof lock.pack_digest === "string" &&
      Array.isArray(lock.sources),
  );
}

function isUntouchedDefaultAgents(absProject: string, remainingText: string): boolean {
  const normalized = remainingText.replaceAll("\r\n", "\n").trim();
  if (normalized === "") return true;
  const projectName = path.basename(absProject).replace(/\p{Cc}/gu, " ");
  return SUPPORTED_LOCALES.some(
    (locale) =>
      getMessages(locale).agentsDefaultHeader(projectName).replaceAll("\r\n", "\n").trim() ===
      normalized,
  );
}

function uninstallLocked(absProject: string, options?: UninstallProjectOptions): UninstallResult {
  const purge = options?.purge === true;
  const dryRun = options?.dryRun === true;

  const filesToDelete: Array<{ rel: string; abs: string; original: Buffer }> = [];
  const filesToUpdate: Array<{ rel: string; edit: FileEdit }> = [];
  const dirsToDelete: Array<{ rel: string; abs: string; stat: fs.Stats }> = [];
  const preservedPaths: string[] = [];

  const wfDir = resolveSafeChild(absProject, WORKFLOW_DIR_NAME);
  const wfStat = lstatIfPresent(wfDir);
  if (wfStat) {
    if (!wfStat.isDirectory()) {
      throw new WfError("ERR_WORKFLOW_DIR_INVALID", `${WORKFLOW_DIR_NAME} must be a directory.`, 2);
    }
    if (!isManagedWorkflowDir(wfDir)) {
      throw new WfError(
        "ERR_UNMANAGED_WORKFLOW_DIR",
        `Refusing to remove unmanaged directory "${WORKFLOW_DIR_NAME}".`,
        2,
      );
    }
    dirsToDelete.push({ rel: WORKFLOW_DIR_NAME, abs: wfDir, stat: wfStat });
  }

  for (const rel of [PROJECT_CONFIG_FILE, PROJECT_LOCAL_CONFIG_FILE]) {
    const abs = resolveSafeChild(absProject, rel);
    const stat = lstatIfPresent(abs);
    if (!stat) continue;
    if (!stat.isFile()) {
      throw new WfError("ERR_NOT_REGULAR_FILE", `Expected a regular file at "${rel}".`, 2);
    }
    const original = readBufferSafe(absProject, abs, MAX_CONFIG_BYTES);
    filesToDelete.push({ rel, abs, original });
  }

  for (const rel of [PROJECT_OVERRIDES_DIR, PROJECT_LOCAL_OVERRIDES_DIR]) {
    const abs = resolveSafeChild(absProject, rel);
    const stat = lstatIfPresent(abs);
    if (!stat) continue;
    if (purge) {
      if (!stat.isDirectory()) {
        throw new WfError("ERR_OVERLAY_INVALID", `Overlay path "${rel}" must be a directory.`, 2);
      }
      dirsToDelete.push({ rel, abs, stat });
    } else {
      preservedPaths.push(rel);
    }
  }

  const agentsPath = resolveSafeChild(absProject, "AGENTS.md");
  const agentsPlan = prepareRemoveManagedBlock(
    absProject,
    agentsPath,
    AGENTS_BLOCK_START,
    AGENTS_BLOCK_END,
  );
  if (agentsPlan.found) {
    if (isUntouchedDefaultAgents(absProject, agentsPlan.remainingText)) {
      filesToDelete.push({ rel: "AGENTS.md", abs: agentsPath, original: agentsPlan.original });
    } else {
      filesToUpdate.push({
        rel: "AGENTS.md",
        edit: { path: agentsPath, original: agentsPlan.original, output: agentsPlan.output },
      });
    }
  }

  const gitignorePath = resolveSafeChild(absProject, ".gitignore");
  const gitignorePlan = prepareRemoveManagedBlock(
    absProject,
    gitignorePath,
    GITIGNORE_BLOCK_START,
    GITIGNORE_BLOCK_END,
    preservedPaths.includes(PROJECT_LOCAL_OVERRIDES_DIR) ? LOCAL_OVERRIDES_IGNORE_RULE : undefined,
  );
  if (gitignorePlan.found && !gitignorePlan.output.equals(gitignorePlan.original)) {
    if (gitignorePlan.remainingText.trim() === "") {
      filesToDelete.push({
        rel: ".gitignore",
        abs: gitignorePath,
        original: gitignorePlan.original,
      });
    } else {
      filesToUpdate.push({
        rel: ".gitignore",
        edit: {
          path: gitignorePath,
          original: gitignorePlan.original,
          output: gitignorePlan.output,
        },
      });
    }
  }

  const removedFiles = filesToDelete.map((f) => f.rel).sort();
  const removedDirs = dirsToDelete.map((d) => d.rel).sort();
  const updatedFiles = filesToUpdate.map((f) => f.rel).sort();
  const preserved = preservedPaths.sort();

  if (
    dryRun ||
    (filesToDelete.length === 0 && dirsToDelete.length === 0 && filesToUpdate.length === 0)
  ) {
    return {
      project_dir: absProject,
      dry_run: dryRun,
      removed_files: removedFiles,
      removed_dirs: removedDirs,
      updated_files: updatedFiles,
      preserved_paths: preserved,
    };
  }

  const transactionDir =
    filesToDelete.length > 0 || dirsToDelete.length > 0
      ? fs.mkdtempSync(path.join(absProject, ".ai-workflow.__txn-"))
      : undefined;
  const movedEntries: Array<{ abs: string; backup: string }> = [];
  const doneEdits: FileEdit[] = [];

  try {
    for (const item of filesToUpdate) {
      applyEdit(absProject, item.edit);
      doneEdits.push(item.edit);
    }

    if (transactionDir) {
      // Renaming keeps the original file metadata available for rollback.
      for (const item of filesToDelete) {
        assertNoSymlinkPath(absProject, item.abs);
        const current = lstatIfPresent(item.abs);
        if (
          !current?.isFile() ||
          current.size !== item.original.length ||
          !readBufferSafe(absProject, item.abs, item.original.length).equals(item.original)
        ) {
          throw new WfError(
            "ERR_CONCURRENT_WRITE",
            `File changed before removal: ${JSON.stringify(item.abs)}.`,
            1,
          );
        }
        const backup = path.join(transactionDir, item.rel);
        fs.renameSync(item.abs, backup);
        movedEntries.push({ abs: item.abs, backup });
      }

      for (const dir of dirsToDelete) {
        assertNoSymlinkPath(absProject, dir.abs);
        const current = lstatIfPresent(dir.abs);
        if (current?.dev !== dir.stat.dev || current.ino !== dir.stat.ino) {
          throw new WfError(
            "ERR_CONCURRENT_WRITE",
            `Directory changed during uninstall: "${dir.rel}".`,
            1,
          );
        }
        const backup = path.join(transactionDir, dir.rel);
        fs.renameSync(dir.abs, backup);
        movedEntries.push({ abs: dir.abs, backup });
      }
    }
  } catch (err) {
    let cleanupError: unknown;
    for (const moved of [...movedEntries].reverse()) {
      try {
        assertNoSymlinkPath(absProject, moved.abs);
        if (lstatIfPresent(moved.abs)) {
          throw new Error(`Path occupied during rollback: ${JSON.stringify(moved.abs)}.`);
        }
        fs.renameSync(moved.backup, moved.abs);
      } catch (restoreErr) {
        cleanupError ??= restoreErr;
      }
    }
    try {
      undoEdits(absProject, doneEdits);
    } catch (undoErr) {
      cleanupError ??= undoErr;
    }
    try {
      if (transactionDir && movedEntries.every((m) => !lstatIfPresent(m.backup))) {
        fs.rmSync(transactionDir, { recursive: true, force: true });
      }
    } catch (removeErr) {
      cleanupError ??= removeErr;
    }
    if (cleanupError) {
      throw new WfError(
        "ERR_ROLLBACK_FAILED",
        `Uninstall failed (${(err as Error).message}) and rollback did not fully complete: ${(cleanupError as Error).message}.${transactionDir ? ` Transaction: "${transactionDir}".` : ""}`,
        1,
      );
    }
    throw err;
  }

  let cleanupPending: string | undefined;
  try {
    if (transactionDir) fs.rmSync(transactionDir, { recursive: true, force: true });
  } catch {
    cleanupPending = transactionDir;
  }

  return {
    project_dir: absProject,
    dry_run: false,
    removed_files: removedFiles,
    removed_dirs: removedDirs,
    updated_files: updatedFiles,
    preserved_paths: preserved,
    ...(cleanupPending === undefined ? {} : { cleanup_pending: cleanupPending }),
  };
}

export function uninstallProject(
  projectDir: string,
  options?: UninstallProjectOptions,
): UninstallResult {
  const absProject = path.resolve(projectDir);
  if (!lstatIfPresent(absProject)?.isDirectory()) {
    throw new WfError(
      "ERR_PROJECT_NOT_FOUND",
      `Project directory does not exist: "${absProject}"`,
      2,
    );
  }
  assertNoSymlinkPath(absProject, absProject);
  if (options?.dryRun) {
    return uninstallLocked(absProject, options);
  }
  const lockPath = path.join(absProject, ".ai-workflow.lock");
  return withFileLock(lockPath, () => uninstallLocked(absProject, options));
}

export interface GenerateOptions extends EngineOptions {
  title?: string;
  vars?: Record<string, string>;
}

export function generateFromTemplate(
  projectDir: string,
  generatorName: string,
  itemId: string,
  options?: GenerateOptions,
): GenerateResult {
  if (!GENERATOR_NAME_RE.test(generatorName)) {
    throw new WfError(
      "ERR_INVALID_GENERATOR",
      `Invalid generator name "${generatorName}". Must match ${GENERATOR_NAME_RE.source}.`,
      2,
    );
  }
  if (itemId.length > 128 || !ITEM_ID_RE.test(itemId) || isProjectControlPath(itemId)) {
    throw new WfError(
      "ERR_INVALID_ID",
      `Invalid id "${itemId}". Must match ${ITEM_ID_RE.source}`,
      2,
    );
  }

  const normalizedCustomVars: Record<string, string> = Object.create(null);
  if (options?.vars) {
    for (const [rawKey, val] of Object.entries(options.vars)) {
      if (!VAR_KEY_RE.test(rawKey)) {
        throw new WfError(
          "ERR_INVALID_VAR",
          `Invalid template variable key "${rawKey}". Must match ${VAR_KEY_RE.source}`,
          2,
        );
      }
      const key = rawKey.toUpperCase();
      if (typeof val !== "string" || Object.hasOwn(normalizedCustomVars, key)) {
        throw new WfError(
          "ERR_INVALID_VAR",
          `Invalid or duplicate template variable "${rawKey}".`,
          2,
        );
      }
      normalizedCustomVars[key] = val;
    }
  }

  const absProject = path.resolve(projectDir);
  assertNoSymlinkPath(absProject, absProject);
  const lockPath = path.join(absProject, ".ai-workflow.lock");

  return withFileLock(lockPath, () => {
    const { effective: config } = loadProjectConfigFromDisk(absProject);
    requireEnabled(config);
    const pack = resolveProjectPack(absProject, config, options);
    const generators = pack.manifest.generators;
    const gen =
      generators && Object.hasOwn(generators, generatorName)
        ? generators[generatorName]
        : undefined;
    if (!gen) {
      const available = generators ? Object.keys(generators).sort().join(", ") : "(none)";
      throw new WfError(
        "ERR_GENERATOR_NOT_FOUND",
        `Pack "${pack.manifest.name}" does not define generator "${generatorName}". Available: ${available}.`,
        2,
      );
    }

    const outRelDir = `${gen.output_dir}/${itemId}`;
    const outAbsDir = resolveSafeChild(absProject, outRelDir);
    if (lstatIfPresent(outAbsDir)) {
      throw new WfError("ERR_TARGET_EXISTS", `Output directory already exists: "${outAbsDir}"`, 2);
    }

    // Build merged projection (incl. Layer 3/4 overlays) so generator templates respect overrides
    const overlays = loadOverlayLayers(absProject);
    const projected = buildProjection(pack, config, overlays);

    ensureDirSafe(absProject, path.dirname(outAbsDir));
    const staging = fs.mkdtempSync(path.join(path.dirname(outAbsDir), ".wf-gen-"));
    try {
      const createdFiles: string[] = [];
      const itemTitle = options?.title?.trim() || itemId;
      const date = todayIso();

      const yamlVars: Record<string, TemplateVarValue> = Object.assign(
        Object.create(null),
        gen.default_vars,
        {
          ID: itemId,
          TASK_ID: itemId,
          TITLE: itemTitle,
          TASK_TITLE: itemTitle,
          DATE: date,
          GENERATOR: generatorName,
        },
      );
      for (const [key, value] of Object.entries(normalizedCustomVars)) {
        yamlVars[key] = value === "true" ? true : value === "false" ? false : value;
      }
      const plainVars: Record<string, string> = Object.create(null);
      for (const [key, value] of Object.entries(yamlVars)) plainVars[key] = String(value);

      const templatePrefix = gen.templates_dir ? `${gen.templates_dir}/` : undefined;
      let totalBytes = 0;
      if (templatePrefix) {
        for (const [rel, data] of projected) {
          if (!rel.startsWith(templatePrefix)) continue;
          const tail = rel.slice(templatePrefix.length);
          const outAbs = path.join(staging, tail);
          const isYaml = /\.ya?ml$/i.test(tail);
          const text = decodeUtf8Strict(data);
          const rendered = isYaml
            ? Buffer.from(
                renderYamlTemplate(text ?? requireText(data, rel), rel, yamlVars, plainVars),
              )
            : text === null
              ? data
              : Buffer.from(renderTemplate(text, plainVars));
          totalBytes += rendered.length;
          if (totalBytes > MAX_OUTPUT_TOTAL_BYTES) {
            throw new WfError("ERR_FILE_LIMIT", "Rendered output exceeds the total size limit.", 2);
          }
          writeStagedFile(staging, outAbs, rendered);
          createdFiles.push(`${outRelDir}/${tail}`);
        }
      }

      if (createdFiles.length === 0) {
        const readmeAbs = path.join(staging, "README.md");
        const readme = `# ${itemTitle} (${itemId})\n\n- Created: ${date}\n`;
        if (Buffer.byteLength(readme) > MAX_ARCHIVE_FILE_BYTES) {
          throw new WfError("ERR_FILE_LIMIT", "Rendered output exceeds the file size limit.", 2);
        }
        writeStagedFile(staging, readmeAbs, readme);
        createdFiles.push(`${outRelDir}/README.md`);
      }

      assertNoSymlinkPath(absProject, outAbsDir);
      if (lstatIfPresent(outAbsDir)) {
        throw new WfError("ERR_TARGET_EXISTS", "Output destination already exists.", 2);
      }
      fs.renameSync(staging, outAbsDir);

      return {
        project_dir: absProject,
        generator: generatorName,
        id: itemId,
        output_dir: outAbsDir,
        vars: { ...plainVars },
        created_files: createdFiles.sort(),
      };
    } finally {
      fs.rmSync(staging, { recursive: true, force: true });
    }
  });
}

export function createTask(
  projectDir: string,
  taskId: string,
  options?: GenerateOptions,
): GenerateResult {
  return generateFromTemplate(projectDir, "task", taskId, options);
}

function packReferenceDiagnostics(resolved: ResolvedPack): DiagnosticItem[] {
  const diagnostics: DiagnosticItem[] = [];
  const m = resolved.manifest;

  if (m.entry && typeof m.entry === "object" && !resolved.files.has(m.entry.file)) {
    diagnostics.push({
      level: "error",
      code: "PACK_MISSING_FILE",
      path: m.entry.file,
      message: `Referenced entry file does not exist: "${m.entry.file}"`,
    });
  }
  if (m.gitignore && !Array.isArray(m.gitignore) && !resolved.files.has(m.gitignore.file)) {
    diagnostics.push({
      level: "error",
      code: "PACK_MISSING_FILE",
      path: m.gitignore.file,
      message: `Referenced gitignore file does not exist: "${m.gitignore.file}"`,
    });
  }

  const directories = new Set<string>();
  for (const file of resolved.files.keys()) {
    let end = file.lastIndexOf("/");
    while (end >= 0) {
      const directory = file.slice(0, end);
      if (directories.has(directory)) break;
      directories.add(directory);
      end = directory.lastIndexOf("/");
    }
  }
  const contentDir = resolveContentDir(m);
  if (!directories.has(contentDir)) {
    diagnostics.push({
      level: "error",
      code: "PACK_MISSING_DIR",
      path: contentDir,
      message: `Pack content_dir has no assets: "${contentDir}".`,
    });
  }

  if (m.scaffold_dir && !directories.has(m.scaffold_dir)) {
    diagnostics.push({
      level: "error",
      code: "PACK_MISSING_DIR",
      path: m.scaffold_dir,
      message: `Referenced scaffold_dir has no Pack assets: "${m.scaffold_dir}".`,
    });
  }

  if (m.generators) {
    for (const [genName, gen] of Object.entries(m.generators)) {
      if (gen.templates_dir) {
        const expectedDir = `${contentDir}/${gen.templates_dir}`;
        if (!directories.has(expectedDir)) {
          diagnostics.push({
            level: "error",
            code: "PACK_MISSING_DIR",
            path: `${contentDir}/${gen.templates_dir}`,
            message: `Generator "${genName}" templates_dir has no assets under "${expectedDir}/".`,
          });
        }
      }
    }
  }

  return diagnostics;
}

function checkPackReferences(pack: ResolvedPack): void {
  const problem = packReferenceDiagnostics(pack)[0];
  if (problem) throw new WfError(problem.code, problem.message, 2);
}

function inspectPack(absPack: string, resolved: ResolvedPack): PackValidationReport {
  const diagnostics = packReferenceDiagnostics(resolved);
  const m = resolved.manifest;
  if (diagnostics.length === 0) {
    try {
      scaffoldOutputs(resolved, { PROJECT_NAME: "project", DATE: "2000-01-01" });
      const config: ProjectConfig = {
        schema_version: 2,
        workflow_enabled: true,
        pack: { source: absPack },
        config: Object.create(null),
      };
      buildProjection(resolved, config, { project: new Map(), local: new Map(), digest: "" });
      buildAgentsManagedBlock(resolved, config);
      buildDefaultGitignoreBlock(resolved, config);
    } catch (err) {
      diagnostics.push({
        level: "error",
        code: err instanceof WfError ? err.code : "ERR_PACK_INVALID",
        message: (err as Error).message,
      });
    }
  }

  const hasErrors = diagnostics.some((d) => d.level === "error");
  if (!hasErrors) {
    diagnostics.push({
      level: "pass",
      code: "PACK_VALID",
      message: `Pack "${m.name}@${m.version}" passed all schema and reference checks (${resolved.files.size} files).`,
    });
  }

  return {
    ok: !hasErrors,
    pack_dir: absPack,
    pack_name: m.name,
    pack_version: m.version,
    digest: resolved.digest,
    diagnostics,
  };
}

export function validatePack(packDir: string, options?: EngineOptions): PackValidationReport {
  const absPack = path.resolve(packDir);
  let resolved: ResolvedPack;
  try {
    const resolveOpts =
      options?.cacheDir !== undefined
        ? { baseDir: path.dirname(absPack), cacheDir: options.cacheDir }
        : { baseDir: path.dirname(absPack) };
    resolved = resolvePack({ source: `file:${absPack}` }, resolveOpts);
  } catch (err) {
    return {
      ok: false,
      pack_dir: absPack,
      diagnostics: [
        {
          level: "error",
          code: err instanceof WfError ? err.code : "ERR_PACK_INVALID",
          message: (err as Error).message,
        },
      ],
    };
  }
  return inspectPack(absPack, resolved);
}

function managedBlockMatches(
  text: string | null,
  start: string,
  end: string,
  file: string,
  body: string,
  atEnd = false,
): boolean {
  if (text === null) return false;
  const normalized = text.replaceAll("\r\n", "\n");
  const bounds = findManagedBlockBounds(normalized, start, end, file);
  return (
    bounds !== null &&
    (!atEnd || !normalized.slice(bounds.afterLine).trim()) &&
    normalized.slice(bounds.startIdx, bounds.endIdx) === [start, body.trimEnd(), end].join("\n")
  );
}

function inspectProject(
  absProject: string,
  options: EngineOptions | undefined,
  diagnostics: DiagnosticItem[],
): DoctorReport {
  if (!lstatIfPresent(absProject)?.isDirectory()) {
    diagnostics.push({
      level: "error",
      code: "PROJECT_NOT_FOUND",
      message: `Project directory does not exist: "${absProject}"`,
    });
    return { ok: false, project_dir: absProject, diagnostics };
  }
  assertNoSymlinkPath(absProject, absProject);

  let config: ProjectConfig;
  let teamConfig: ProjectConfig;
  try {
    ({ team: teamConfig, effective: config } = loadProjectConfigFromDisk(absProject));
  } catch (err) {
    diagnostics.push({
      level: "error",
      code: err instanceof WfError ? err.code : "CONFIG_INVALID",
      message: (err as Error).message,
    });
    return { ok: false, project_dir: absProject, diagnostics };
  }

  if (!config.workflow_enabled) {
    diagnostics.push({
      level: "info",
      code: "WORKFLOW_DISABLED",
      message: "workflow_enabled is false in .ai-project.yaml.",
    });
    return { ok: true, project_dir: absProject, diagnostics };
  }

  let pack: ResolvedPack;
  let teamPack: ResolvedPack;
  try {
    ({ teamPack, activePack: pack } = resolveProjectPacks(absProject, teamConfig, config, options));
    checkPackReferences(teamPack);
  } catch (err) {
    diagnostics.push({
      level: "error",
      code: err instanceof WfError ? err.code : "PACK_RESOLVE_FAILED",
      message: (err as Error).message,
    });
    return { ok: false, project_dir: absProject, diagnostics };
  }

  const m = pack.manifest;

  // 1. Validate 4-layer overlays & lockfile integrity
  let overlays: OverlayLayers;
  try {
    overlays = loadOverlayLayers(absProject);
  } catch (err) {
    diagnostics.push({
      level: "error",
      code: err instanceof WfError ? err.code : "OVERLAY_INVALID",
      message: (err as Error).message,
    });
    return {
      ok: false,
      project_dir: absProject,
      pack_name: m.name,
      pack_version: m.version,
      diagnostics,
    };
  }

  const lockfilePath = resolveSafeChild(absProject, `${WORKFLOW_DIR_NAME}/${LOCKFILE_NAME}`);
  if (!lstatIfPresent(lockfilePath)?.isFile()) {
    diagnostics.push({
      level: "error",
      code: "LOCKFILE_MISSING",
      path: `${WORKFLOW_DIR_NAME}/${LOCKFILE_NAME}`,
      message: `Missing ${WORKFLOW_DIR_NAME}/${LOCKFILE_NAME}. Run "wf sync" to project workflow rules.`,
    });
  } else {
    try {
      const lockBytes = readBufferSafe(absProject, lockfilePath, MAX_CONFIG_BYTES);
      const lock = parseProjectionLock(lockBytes);
      if (!lock) {
        throw new WfError("LOCKFILE_CORRUPT", "Expected lockfile object.", 2);
      }
      const { synced_at: timestamp } = lock;
      if (!isValidLockTimestamp(timestamp)) {
        throw new WfError("LOCKFILE_CORRUPT", "Invalid lockfile timestamp.", 2);
      }
      const expected = buildProjection(pack, config, overlays);
      expected.set(LOCKFILE_NAME, lockBytes);
      const expectedEntries = validateFileTree(expected);
      const projectionRoot = resolveSafeChild(absProject, WORKFLOW_DIR_NAME);

      if (
        !lockBytes.equals(
          serializeLock({ ...expectedLock(pack, config, overlays), synced_at: timestamp }),
        ) ||
        !projectionMatches(
          projectionRoot,
          fs.lstatSync(projectionRoot),
          lockBytes,
          expected,
          expectedEntries,
        )
      ) {
        diagnostics.push({
          level: "error",
          code: "PACK_DRIFT",
          path: `${WORKFLOW_DIR_NAME}/${LOCKFILE_NAME}`,
          message: `Projected .ai-workflow/ is out of date or modified relative to "${m.name}@${m.version}" + overlays. Run "wf sync" to restore.`,
        });
      } else {
        diagnostics.push({
          level: "pass",
          code: "LOCKFILE_SYNCED",
          message: `Synced with ${m.name}@${m.version} (${pack.digest.slice(0, 12)}).`,
        });
      }
    } catch (error) {
      diagnostics.push({
        level: "error",
        code: error instanceof WfError ? error.code : "LOCKFILE_CORRUPT",
        path: `${WORKFLOW_DIR_NAME}/${LOCKFILE_NAME}`,
        message: `Cannot verify project projection: ${(error as Error).message} Run "wf sync" to restore.`,
      });
    }
  }

  // 2. Validate AGENTS.md managed entry block
  const agentsPath = resolveSafeChild(absProject, "AGENTS.md");
  if (!lstatIfPresent(agentsPath)?.isFile()) {
    diagnostics.push({
      level: "error",
      code: "AGENTS_MD_MISSING",
      path: "AGENTS.md",
      message: `Missing project root AGENTS.md with workflow entry block. Run "wf sync".`,
    });
  } else {
    const text = readUtf8Strict(agentsPath, absProject, MAX_MANAGED_FILE_BYTES);
    try {
      if (
        !managedBlockMatches(
          text,
          AGENTS_BLOCK_START,
          AGENTS_BLOCK_END,
          agentsPath,
          buildAgentsManagedBlock(teamPack, teamConfig),
        )
      ) {
        diagnostics.push({
          level: "error",
          code: "AGENTS_MD_UNMANAGED",
          path: "AGENTS.md",
          message: "AGENTS.md is missing the expected managed workflow block. Run wf sync.",
        });
      }
    } catch (err) {
      diagnostics.push({
        level: "error",
        code: err instanceof WfError ? err.code : "AGENTS_MD_UNMANAGED",
        path: "AGENTS.md",
        message: (err as Error).message,
      });
    }
  }

  // 3. Validate .gitignore managed block (BOM/CRLF/binary safe)
  const gitignorePath = resolveSafeChild(absProject, ".gitignore");
  if (!lstatIfPresent(gitignorePath)?.isFile()) {
    diagnostics.push({
      level: "error",
      code: "GITIGNORE_MISSING",
      path: ".gitignore",
      message: `Missing .gitignore protecting ${WORKFLOW_DIR_NAME}/ and local overrides.`,
    });
  } else {
    const rawText = readUtf8Strict(gitignorePath, absProject, MAX_MANAGED_FILE_BYTES);
    if (rawText === null) {
      diagnostics.push({
        level: "error",
        code: "GITIGNORE_BINARY",
        path: ".gitignore",
        message: ".gitignore is binary or non-UTF-8.",
      });
    } else if (
      !managedBlockMatches(
        rawText,
        GITIGNORE_BLOCK_START,
        GITIGNORE_BLOCK_END,
        gitignorePath,
        buildDefaultGitignoreBlock(teamPack, teamConfig),
        true,
      )
    ) {
      diagnostics.push({
        level: "error",
        code: "GITIGNORE_INCOMPLETE",
        path: ".gitignore",
        message: ".gitignore must end with the expected managed rules. Run wf sync.",
      });
    }
  }

  const hasErrors = diagnostics.some((d) => d.level === "error");
  if (!hasErrors) {
    diagnostics.push({
      level: "pass",
      code: "PROJECT_HEALTHY",
      message: `Project "${path.basename(absProject)}" passed all infrastructure checks for "${m.name}@${m.version}".`,
    });
  }

  return {
    ok: !hasErrors,
    project_dir: absProject,
    pack_name: m.name,
    pack_version: m.version,
    diagnostics,
  };
}

export function doctorProject(projectDir: string, options?: EngineOptions): DoctorReport {
  const absProject = path.resolve(projectDir);
  const diagnostics: DiagnosticItem[] = [];
  try {
    return inspectProject(absProject, options, diagnostics);
  } catch (err) {
    diagnostics.push({
      level: "error",
      code: err instanceof WfError ? err.code : "ERR_INTERNAL",
      message: (err as Error).message,
    });
    return { ok: false, project_dir: absProject, diagnostics };
  }
}

export interface InitPackOptions {
  name?: string;
  description?: string;
  extendsSource?: string;
}

export function initPack(
  packDir: string,
  options?: InitPackOptions,
): { pack_dir: string; created_files: string[] } {
  const absPack = path.resolve(packDir);
  if (!lstatIfPresent(absPack)) {
    assertNoSymlinkPath(path.dirname(absPack), path.dirname(absPack));
  }
  assertNoSymlinkPath(absPack, absPack);
  if (lstatIfPresent(path.join(absPack, "pack.yaml"))) {
    throw new WfError("ERR_PACK_EXISTS", `pack.yaml already exists in "${absPack}".`, 2);
  }
  fs.mkdirSync(absPack, { recursive: true });
  const fallbackName =
    path
      .basename(absPack)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "custom-pack";
  const name = options?.name ?? fallbackName;
  const description = options?.description ?? "Custom AI workflow pack.";

  const manifestObj: Record<string, unknown> = {
    schema_version: 2,
    name,
    version: "0.1.0",
    description,
    locale: "zh",
    content_dir: DEFAULT_CONTENT_DIR,
    entry: { file: "entry.md" },
    gitignore: ["docs/wip/*", "!docs/wip/README.md"],
    config: {
      roster: {
        builder: [],
        reviewer: [],
      },
    },
    generators: {
      task: {
        output_dir: "docs/wip",
        templates_dir: "templates/task",
        default_vars: {
          PHASE: "1-plan",
        },
      },
    },
  };
  if (options?.extendsSource) {
    manifestObj.extends = [{ source: options.extendsSource }];
  }

  const manifestYaml = serializeYaml(manifestObj);
  parsePackManifest(manifestYaml);
  const filesToWrite: Array<[string, string]> = [
    ["pack.yaml", manifestYaml],
    [
      "entry.md",
      `> **工作流入口（${name}）**：先读 \`.ai-workflow/README.md\` 与 \`.ai-workflow/config.yaml\`，按需加载本工作流规范。`,
    ],
    [
      `${DEFAULT_CONTENT_DIR}/README.md`,
      `# ${name}\n\n${description}\n\n- 生效配置：\`config.yaml\`（四层合并结果）\n- 主流程：\`workflow.md\`\n`,
    ],
    [
      `${DEFAULT_CONTENT_DIR}/workflow.md`,
      `# ${name} 工作流\n\n在此自由定义本工作流的岗位、事件总线、验收标准或任意协作规则。\n`,
    ],
    [
      `${DEFAULT_CONTENT_DIR}/templates/task/01-brief.md`,
      "# {{TITLE}}（`{{ID}}`）\n\n- 阶段：`{{PHASE}}`\n- 日期：{{DATE}}\n",
    ],
  ];

  const created: string[] = [];
  const edits = filesToWrite.map(([rel, content]) => {
    const output = resolveSafeChild(absPack, rel);
    if (lstatIfPresent(output)) {
      throw new WfError("ERR_PACK_EXISTS", `Target file already exists in pack: "${rel}".`, 2);
    }
    return { rel, edit: { path: output, output: Buffer.from(content) } };
  });
  const done: FileEdit[] = [];
  try {
    for (const item of edits) {
      applyEdit(absPack, item.edit);
      done.push(item.edit);
      created.push(item.rel);
    }
  } catch (err) {
    undoEdits(absPack, done);
    throw err;
  }
  return { pack_dir: absPack, created_files: created };
}

export interface BundlePackOptions extends EngineOptions {
  outFile?: string;
}

export function bundlePack(packDir: string, options?: BundlePackOptions): PackBundleResult {
  const absPack = path.resolve(packDir);
  const context =
    options?.cacheDir !== undefined
      ? { baseDir: path.dirname(absPack), cacheDir: options.cacheDir }
      : { baseDir: path.dirname(absPack) };
  const resolved = resolvePack({ source: `file:${absPack}` }, context);
  const validation = inspectPack(absPack, resolved);
  if (!validation.ok) {
    const firstErr = validation.diagnostics.find((item) => item.level === "error");
    throw new WfError(
      "ERR_PACK_INVALID",
      `Refusing to bundle invalid pack: ${firstErr?.message ?? "validation failed"}`,
      2,
    );
  }
  const m = resolved.manifest;
  const { extends: _omittedExtends, ...standaloneManifest } = m;

  const entries: Array<{ path: string; data: Buffer }> = [];
  const contentPrefix = `${resolveContentDir(m)}/`;
  const scaffoldPrefix = m.scaffold_dir === undefined ? undefined : `${m.scaffold_dir}/`;
  const entryPath = typeof m.entry === "object" ? m.entry.file : undefined;
  const ignorePath = m.gitignore && !Array.isArray(m.gitignore) ? m.gitignore.file : undefined;
  for (const [rel, data] of resolved.files) {
    if (rel === "pack.yaml") continue;
    if (
      rel.startsWith(contentPrefix) ||
      (scaffoldPrefix && rel.startsWith(scaffoldPrefix)) ||
      rel === entryPath ||
      rel === ignorePath
    ) {
      entries.push({ path: `${m.name}/${rel}`, data });
    }
  }
  entries.push({
    path: `${m.name}/pack.yaml`,
    data: Buffer.from(serializeYaml(standaloneManifest), "utf8"),
  });

  const tgzBuf = createDeterministicTarGz(entries);
  const outPath = path.resolve(
    options?.outFile ?? path.join(process.cwd(), `${m.name}-${m.version}.tgz`),
  );
  ensureDirSafe(path.dirname(outPath), path.dirname(outPath));
  atomicWriteFile(path.dirname(outPath), outPath, tgzBuf);

  return {
    pack_dir: absPack,
    pack_name: m.name,
    pack_version: m.version,
    output_path: outPath,
    sha256: sha256Hex(tgzBuf),
    file_count: entries.length,
    bytes: tgzBuf.length,
  };
}
