import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { WfError } from "./types.js";

export const MAX_MANAGED_FILE_BYTES = 8 * 1024 * 1024;

export const AGENTS_BLOCK_START = "<!-- AI-WORKFLOW:START -->";
export const AGENTS_BLOCK_END = "<!-- AI-WORKFLOW:END -->";
export const GITIGNORE_BLOCK_START = "# >>> ai-workflow managed start >>>";
export const GITIGNORE_BLOCK_END = "# <<< ai-workflow managed end <<<";

export function toPosixPath(relPath: string): string {
  return relPath.split(path.sep).join("/");
}

export function isHiddenSegment(segment: string): boolean {
  return segment.startsWith(".");
}

// Compare path segments conservatively across case-insensitive and Unicode-normalizing filesystems.
export function portablePathKey(relative: string): string {
  return relative.normalize("NFC").toUpperCase().toLowerCase().normalize("NFC");
}

export function registerPortableFile(
  entries: Map<string, { relative: string; directory: boolean }>,
  relative: string,
): void {
  if (assertSafeRelativePath(relative) !== relative) {
    throw new WfError("ERR_INVALID_PATH", "Expected a canonical portable path.", 2);
  }
  const parts = relative.split("/");
  if (parts.length > 64) {
    throw new WfError("ERR_PATH_LIMIT", "Managed path exceeds 64 levels.", 2);
  }
  let prefix = "";
  for (const [index, part] of parts.entries()) {
    prefix = prefix ? `${prefix}/${part}` : part;
    const key = portablePathKey(prefix);
    const directory = index < parts.length - 1;
    const previous = entries.get(key);
    if (previous && (previous.relative !== prefix || !previous.directory || !directory)) {
      throw new WfError("ERR_PATH_COLLISION", `Conflicting managed path "${prefix}".`, 2);
    }
    entries.set(key, { relative: prefix, directory });
  }
}

export function assertSafeRelativePath(relPath: string): string {
  const cleaned = relPath.replaceAll("\\", "/");
  const segments = cleaned.split("/");
  if (
    !relPath ||
    Buffer.from(relPath, "utf8").toString("utf8") !== relPath ||
    path.posix.isAbsolute(cleaned) ||
    cleaned.length > 4096 ||
    segments.some(
      (part) =>
        part === ".." ||
        /[<>:"|?*\p{Cc}]/u.test(part) ||
        (part !== "." && /[. ]$/.test(part)) ||
        /^(?:con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part) ||
        Buffer.byteLength(part, "utf8") > 255,
    )
  ) {
    throw new WfError(
      "ERR_PATH_TRAVERSAL",
      `Invalid or non-portable relative path: ${JSON.stringify(relPath)}`,
      2,
    );
  }
  const normalized = path.posix.normalize(cleaned).replace(/\/$/, "");
  if (normalized === ".") {
    throw new WfError("ERR_PATH_TRAVERSAL", "Expected a path below the managed root.", 2);
  }
  return normalized;
}

export function lstatIfPresent(file: string): fs.Stats | undefined {
  try {
    return fs.lstatSync(file);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw err;
  }
}

export function assertNoSymlinkPath(rootDir: string, targetPath: string): void {
  const absRoot = path.resolve(rootDir);
  const absTarget = path.resolve(targetPath);

  const rel = path.relative(absRoot, absTarget);
  if (rel === ".." || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    throw new WfError("ERR_PATH_ESCAPE", `Target path "${absTarget}" escapes root "${absRoot}"`, 2);
  }

  // Verify root itself exists and is not a symlink escape
  const rootStat = lstatIfPresent(absRoot);
  if (rootStat) {
    if (rootStat.isSymbolicLink()) {
      throw new WfError(
        "ERR_SYMLINK_ROOT",
        `Root directory cannot be a symbolic link: "${absRoot}"`,
        2,
      );
    }
  }

  if (rel === "") {
    return;
  }

  const segments = rel.split(path.sep).filter(Boolean);
  let cursor = absRoot;
  for (const seg of segments) {
    cursor = path.join(cursor, seg);
    const stat = lstatIfPresent(cursor);
    if (!stat) {
      // Once a component does not exist yet, remaining segments cannot be symlinks.
      break;
    }
    if (stat.isSymbolicLink()) {
      throw new WfError(
        "ERR_SYMLINK_ESCAPE",
        `Refusing to traverse symbolic link within managed tree: "${cursor}"`,
        2,
      );
    }
  }
}

export function resolveSafeChild(rootDir: string, relPath: string): string {
  const safeRel = assertSafeRelativePath(relPath);
  const target = path.resolve(rootDir, ...safeRel.split("/"));
  assertNoSymlinkPath(rootDir, target);
  return target;
}

const UTF8_DECODER = new TextDecoder("utf-8", { fatal: true, ignoreBOM: true });

export function ensureDirSafe(rootDir: string, dirPath: string): void {
  assertNoSymlinkPath(rootDir, dirPath);
  fs.mkdirSync(dirPath, { recursive: true });
  assertNoSymlinkPath(rootDir, dirPath);
}

export function atomicWriteFile(
  rootDir: string,
  targetPath: string,
  content: Buffer | string,
  mode?: number,
  expectedOriginal?: Buffer | null,
): void {
  const absTarget = path.resolve(targetPath);
  const parentDir = path.dirname(absTarget);
  ensureDirSafe(rootDir, parentDir);

  assertNoSymlinkPath(rootDir, absTarget);
  const original = lstatIfPresent(absTarget);
  if (original && !original.isFile()) {
    throw new WfError(
      "ERR_NOT_REGULAR_FILE",
      `Expected a regular file at ${JSON.stringify(absTarget)}.`,
      2,
    );
  }
  if (
    expectedOriginal === null
      ? original !== undefined
      : expectedOriginal !== undefined &&
        (!original ||
          original.size !== expectedOriginal.length ||
          !readBufferSafe(rootDir, absTarget, expectedOriginal.length).equals(expectedOriginal))
  ) {
    throw new WfError(
      "ERR_CONCURRENT_WRITE",
      `File changed before update: ${JSON.stringify(absTarget)}.`,
      1,
    );
  }
  if (original && (original.mode & 0o222) === 0) {
    throw new WfError(
      "ERR_READ_ONLY_FILE",
      `Refusing to replace read-only file ${JSON.stringify(absTarget)}.`,
      2,
    );
  }
  const parentIdentity = fs.statSync(parentDir);
  const nonce = crypto.randomBytes(6).toString("hex");
  const tmpPath = path.join(parentDir, `.wf-${process.pid}-${nonce}.tmp`);
  try {
    const buf = typeof content === "string" ? Buffer.from(content, "utf8") : content;
    const fd = fs.openSync(tmpPath, "wx", mode ?? 0o644);
    try {
      if (original && mode === undefined) fs.fchmodSync(fd, original.mode & 0o777);
      fs.writeFileSync(fd, buf);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    assertNoSymlinkPath(rootDir, absTarget);
    const currentParent = fs.statSync(parentDir);
    const current = lstatIfPresent(absTarget);
    if (
      !sameEntry(parentIdentity, currentParent) ||
      !sameEntry(original, current) ||
      original?.mtimeMs !== current?.mtimeMs ||
      original?.size !== current?.size
    ) {
      throw new WfError(
        "ERR_CONCURRENT_WRITE",
        `File changed during update: ${JSON.stringify(absTarget)}.`,
        1,
      );
    }
    fs.renameSync(tmpPath, absTarget);
  } catch (err) {
    try {
      assertNoSymlinkPath(rootDir, parentDir);
      if (sameEntry(parentIdentity, lstatIfPresent(parentDir)) && lstatIfPresent(tmpPath)) {
        fs.unlinkSync(tmpPath);
      }
    } catch {
      // Ignore cleanup failure
    }
    throw err;
  }
}

function sameEntry(a: fs.Stats | undefined, b: fs.Stats | undefined): boolean {
  return a?.dev === b?.dev && a?.ino === b?.ino;
}

function sameReadSnapshot(before: fs.Stats, after: fs.Stats): boolean {
  return (
    sameEntry(before, after) &&
    before.size === after.size &&
    before.mtimeMs === after.mtimeMs &&
    before.ctimeMs === after.ctimeMs
  );
}

export function readBufferSafe(rootDir: string, filePath: string, maxBytes?: number): Buffer {
  assertNoSymlinkPath(rootDir, filePath);
  const before = fs.lstatSync(filePath);
  if (!before.isFile()) {
    throw new WfError(
      "ERR_NOT_REGULAR_FILE",
      `Expected a regular file at ${JSON.stringify(filePath)}.`,
      2,
    );
  }
  const fd = fs.openSync(
    filePath,
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0) | (fs.constants.O_NONBLOCK ?? 0),
  );
  try {
    assertNoSymlinkPath(rootDir, filePath);
    const opened = fs.fstatSync(fd);
    if (
      !opened.isFile() ||
      !sameReadSnapshot(before, opened) ||
      !sameReadSnapshot(opened, fs.lstatSync(filePath))
    ) {
      throw new WfError(
        "ERR_CONCURRENT_READ",
        `File changed during open: ${JSON.stringify(filePath)}.`,
        1,
      );
    }
    if (maxBytes === undefined) return fs.readFileSync(fd);
    if (opened.size > maxBytes) {
      throw new WfError(
        "ERR_FILE_LIMIT",
        `File exceeds ${maxBytes} bytes: ${JSON.stringify(filePath)}.`,
        2,
      );
    }
    const data = Buffer.allocUnsafe(opened.size);
    let offset = 0;
    while (offset < data.length) {
      const read = fs.readSync(fd, data, offset, data.length - offset, null);
      if (!read) break;
      offset += read;
    }
    if (offset !== data.length || !sameReadSnapshot(opened, fs.fstatSync(fd))) {
      throw new WfError(
        "ERR_CONCURRENT_READ",
        `File changed during read: ${JSON.stringify(filePath)}.`,
        1,
      );
    }
    return data;
  } finally {
    fs.closeSync(fd);
  }
}

export function isBinaryBuffer(buf: Buffer): boolean {
  return buf.includes(0);
}

export function decodeUtf8Strict(raw: Buffer): string | null {
  if (isBinaryBuffer(raw)) return null;
  try {
    return UTF8_DECODER.decode(raw);
  } catch {
    return null;
  }
}

export function readUtf8Strict(
  filePath: string,
  rootDir = path.dirname(filePath),
  maxBytes?: number,
): string | null {
  return (
    decodeUtf8Strict(readBufferSafe(rootDir, filePath, maxBytes))?.replace(/^\uFEFF/, "") ?? null
  );
}

export function walkFilesSafe(
  rootDir: string,
  options?: {
    includeHidden?: boolean;
    skipDirs?: Set<string>;
    skipSymlinks?: boolean;
    maxFiles?: number;
    maxEntries?: number;
    skipPath?: (relative: string) => boolean;
    onEntry?: (relative: string, stat: fs.Stats) => void;
  },
): Array<{ relPath: string; absPath: string }> {
  const absRoot = path.resolve(rootDir);
  if (!lstatIfPresent(absRoot)) {
    return [];
  }
  assertNoSymlinkPath(absRoot, absRoot);

  const includeHidden = options?.includeHidden ?? false;
  const skipDirs = options?.skipDirs ?? new Set<string>();
  const results: Array<{ relPath: string; absPath: string }> = [];

  let entryCount = 0;
  const visit = (currentDir: string, relPrefix: string): void => {
    assertNoSymlinkPath(absRoot, currentDir);
    if (relPrefix.split("/").length > 64) {
      throw new WfError("ERR_PATH_LIMIT", "Managed directory exceeds 64 levels.", 2);
    }
    const entries = fs.readdirSync(currentDir, { withFileTypes: true });
    entries.sort((a, b) => Buffer.compare(Buffer.from(a.name), Buffer.from(b.name)));

    for (const entry of entries) {
      if (++entryCount > (options?.maxEntries ?? Number.POSITIVE_INFINITY)) {
        throw new WfError("ERR_FILE_LIMIT", "Managed directory has too many entries.", 2);
      }
      if (!includeHidden && isHiddenSegment(entry.name)) {
        continue;
      }
      const nextAbs = path.join(currentDir, entry.name);
      const nextRel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
      if (skipDirs.has(nextRel) || skipDirs.has(entry.name) || options?.skipPath?.(nextRel)) {
        continue;
      }
      const st = fs.lstatSync(nextAbs);
      if (st.isSymbolicLink()) {
        if (options?.skipSymlinks) continue;
        throw new WfError(
          "ERR_SYMLINK_ESCAPE",
          `Symbolic link found inside managed directory: "${nextAbs}"`,
          2,
        );
      }
      options?.onEntry?.(nextRel, st);
      if (st.isDirectory()) {
        visit(nextAbs, nextRel);
      } else if (st.isFile()) {
        if (results.length >= (options?.maxFiles ?? 10_000)) {
          throw new WfError("ERR_FILE_LIMIT", "Managed directory has too many files.", 2);
        }
        results.push({ relPath: nextRel, absPath: nextAbs });
      }
    }
  };

  visit(absRoot, "");
  return results;
}

const lockWait = new Int32Array(new SharedArrayBuffer(4));

export function withFileLock<T>(lockPath: string, fn: () => T, timeoutMs = 10_000): T {
  const parent = path.dirname(lockPath);
  ensureDirSafe(parent, parent);
  const deadline = performance.now() + timeoutMs;
  while (true) {
    let fd: number;
    try {
      fd = fs.openSync(lockPath, "wx", 0o600);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "EEXIST") throw err;
      const lock = lstatIfPresent(lockPath);
      if (lock && !lock.isFile()) {
        throw new WfError("ERR_INVALID_LOCK", "Lock path must be a regular file.", 2);
      }
      const remaining = deadline - performance.now();
      if (remaining <= 0) {
        throw new WfError(
          "ERR_LOCK_TIMEOUT",
          `Could not acquire ${JSON.stringify(lockPath)}. If its recorded process has exited, remove the lock before retrying.`,
          1,
        );
      }
      // Never steal a live lock based on its age. A process may be doing slow I/O.
      Atomics.wait(lockWait, 0, 0, Math.min(25, remaining));
      continue;
    }

    const owned = fs.fstatSync(fd);
    const release = (): void => {
      try {
        fs.closeSync(fd);
      } finally {
        assertNoSymlinkPath(parent, parent);
        if (sameEntry(owned, lstatIfPresent(lockPath))) fs.unlinkSync(lockPath);
      }
    };
    process.once("exit", release);
    try {
      fs.writeFileSync(fd, `${process.pid}\n`);
      return fn();
    } finally {
      process.removeListener("exit", release);
      release();
    }
  }
}

export interface ManagedBlockResult {
  changed: boolean;
  existed: boolean;
}

function splitPreservingStyle(rawBuf: Buffer): {
  bom: string;
  eol: "\r\n" | "\n";
  text: string;
} {
  if (isBinaryBuffer(rawBuf)) {
    throw new WfError(
      "ERR_BINARY_FILE",
      "Refusing to edit binary file with managed text block.",
      2,
    );
  }
  let text: string;
  try {
    text = UTF8_DECODER.decode(rawBuf);
  } catch {
    throw new WfError(
      "ERR_NON_UTF8_FILE",
      "Refusing to edit non-UTF-8 file with managed text block.",
      2,
    );
  }
  let bom = "";
  if (text.startsWith("\uFEFF")) {
    bom = "\uFEFF";
    text = text.slice(1);
  }
  const eol: "\r\n" | "\n" = text.includes("\r\n") ? "\r\n" : "\n";
  return { bom, eol, text };
}

export function findManagedBlockBounds(
  text: string,
  startMarker: string,
  endMarker: string,
  filePath: string,
): { startIdx: number; endIdx: number; afterLine: number } | null {
  let begin = -1;
  let end = -1;
  let afterLine = -1;
  const matches = text.matchAll(/[^\n]*(?:\n|$)/g);
  for (const line of matches) {
    const body = line[0].replace(/\r?\n$/, "");
    if (body === startMarker) {
      if (begin !== -1)
        throw new WfError("ERR_DUPLICATE_MANAGED_BLOCK", "Duplicate start marker.", 2);
      begin = line.index;
    }
    if (body === endMarker) {
      if (end !== -1) throw new WfError("ERR_DUPLICATE_MANAGED_BLOCK", "Duplicate end marker.", 2);
      end = line.index + body.length;
      afterLine = line.index + line[0].length;
    }
  }
  if (begin === -1 && end === -1) return null;
  if (begin === -1 || end === -1 || end <= begin) {
    throw new WfError(
      "ERR_MALFORMED_MANAGED_BLOCK",
      `Malformed managed block markers in ${JSON.stringify(filePath)}.`,
      2,
    );
  }
  return { startIdx: begin, endIdx: end, afterLine };
}

type ManagedBlockOptions = {
  position?: "top" | "bottom";
  createDefaultPrefix?: string;
  moveToEnd?: boolean;
};

export function prepareManagedBlock(
  rootDir: string,
  targetPath: string,
  startMarker: string,
  endMarker: string,
  blockContent: string,
  options?: ManagedBlockOptions,
): ManagedBlockResult & { original?: Buffer; output?: Buffer } {
  assertNoSymlinkPath(rootDir, targetPath);
  const existing = lstatIfPresent(targetPath);
  const original = existing
    ? readBufferSafe(rootDir, targetPath, MAX_MANAGED_FILE_BYTES)
    : undefined;
  const { bom, eol, text } = splitPreservingStyle(original ?? Buffer.alloc(0));
  const body = blockContent.trimEnd().replaceAll("\r\n", "\n");
  if (body.split("\n").some((line) => line === startMarker || line === endMarker)) {
    throw new WfError(
      "ERR_MALFORMED_MANAGED_BLOCK",
      "Managed block content contains a boundary marker.",
      2,
    );
  }
  const block = [startMarker, body.replaceAll("\n", eol), endMarker].join(eol);
  const bounds = findManagedBlockBounds(text, startMarker, endMarker, targetPath);
  let nextText: string;
  if (bounds && options?.moveToEnd && text.slice(bounds.afterLine).trim()) {
    const preserved = text.slice(0, bounds.startIdx) + text.slice(bounds.afterLine);
    const separator = preserved.endsWith("\n") ? "" : eol;
    nextText = preserved + separator + block + eol;
  } else if (bounds) {
    nextText = text.slice(0, bounds.startIdx) + block + text.slice(bounds.endIdx);
  } else if (!original && options?.createDefaultPrefix) {
    nextText = options.createDefaultPrefix.trimEnd() + eol + eol + block + eol;
  } else if (options?.position === "top") {
    nextText = block + eol + (text ? eol + text : "");
  } else {
    const sep = !text || /(?:\r?\n){2}$/.test(text) ? "" : text.endsWith("\n") ? eol : eol + eol;
    nextText = text + sep + block + eol;
  }
  if (Buffer.byteLength(bom + nextText) > MAX_MANAGED_FILE_BYTES) {
    throw new WfError(
      "ERR_FILE_LIMIT",
      `Managed file would exceed ${MAX_MANAGED_FILE_BYTES} bytes.`,
      2,
    );
  }
  const output = Buffer.from(bom + nextText, "utf8");
  return {
    existed: original !== undefined,
    changed: original === undefined || !output.equals(original),
    ...(original === undefined ? {} : { original }),
    ...(!original?.equals(output) ? { output } : {}),
  };
}

export function upsertManagedBlock(
  rootDir: string,
  targetPath: string,
  startMarker: string,
  endMarker: string,
  blockContent: string,
  options?: ManagedBlockOptions,
): ManagedBlockResult {
  const update = prepareManagedBlock(
    rootDir,
    targetPath,
    startMarker,
    endMarker,
    blockContent,
    options,
  );
  if (update.output) atomicWriteFile(rootDir, targetPath, update.output);
  return { changed: update.changed, existed: update.existed };
}

type ManagedBlockRemovalPlan =
  | { found: false }
  | { found: true; original: Buffer; output: Buffer; remainingText: string };

export function prepareRemoveManagedBlock(
  rootDir: string,
  targetPath: string,
  startMarker: string,
  endMarker: string,
  retainedBody?: string,
): ManagedBlockRemovalPlan {
  assertNoSymlinkPath(rootDir, targetPath);
  const existing = lstatIfPresent(targetPath);
  if (!existing) return { found: false };
  if (!existing.isFile()) {
    throw new WfError(
      "ERR_NOT_REGULAR_FILE",
      `Expected a regular file at ${JSON.stringify(targetPath)}.`,
      2,
    );
  }
  const original = readBufferSafe(rootDir, targetPath, MAX_MANAGED_FILE_BYTES);
  const { bom, eol, text } = splitPreservingStyle(original);
  const bounds = findManagedBlockBounds(text, startMarker, endMarker, targetPath);
  if (!bounds) return { found: false };

  if (retainedBody !== undefined) {
    const block = [startMarker, retainedBody, endMarker].join(eol);
    const remainingText = text.slice(0, bounds.startIdx) + block + text.slice(bounds.endIdx);
    return {
      found: true,
      original,
      output: Buffer.from(bom + remainingText, "utf8"),
      remainingText,
    };
  }

  let before = text.slice(0, bounds.startIdx);
  let after = text.slice(bounds.afterLine);

  if (before === "" && after.startsWith(eol)) {
    after = after.slice(eol.length);
  } else if (after === "" && before.length > 0) {
    before = before.replace(/(?:\r?\n)+$/, "");
    if (before.length > 0) {
      before += eol;
    }
  } else if (before.endsWith(eol + eol) && after.startsWith(eol)) {
    after = after.slice(eol.length);
  }

  const remainingText = before + after;
  const output = Buffer.from(bom + remainingText, "utf8");
  return {
    found: true,
    original,
    output,
    remainingText,
  };
}

export function removeManagedBlock(
  rootDir: string,
  targetPath: string,
  startMarker: string,
  endMarker: string,
  dryRun = false,
): { found: boolean; removed: boolean } {
  assertNoSymlinkPath(rootDir, targetPath);
  if (!lstatIfPresent(targetPath)) return { found: false, removed: false };
  const rawBuf = readBufferSafe(rootDir, targetPath, MAX_MANAGED_FILE_BYTES);
  const { bom, text } = splitPreservingStyle(rawBuf);
  const bounds = findManagedBlockBounds(text, startMarker, endMarker, targetPath);
  if (!bounds) return { found: false, removed: false };
  if (!dryRun) {
    atomicWriteFile(
      rootDir,
      targetPath,
      bom + text.slice(0, bounds.startIdx) + text.slice(bounds.afterLine),
    );
  }
  return { found: true, removed: !dryRun };
}

export function sha256Hex(data: Buffer | string): string {
  return crypto.createHash("sha256").update(data).digest("hex");
}
