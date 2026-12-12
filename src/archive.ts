import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import {
  assertSafeRelativePath,
  atomicWriteFile,
  ensureDirSafe,
  portablePathKey,
} from "./fs-safe.js";
import { writeStagedFile } from "./staging.js";
import { WfError } from "./types.js";

export const MAX_ARCHIVE_INPUT_BYTES = 64 * 1024 * 1024;
export const MAX_ARCHIVE_EXPANDED_BYTES = 128 * 1024 * 1024;
export const MAX_ARCHIVE_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_ARCHIVE_ENTRIES = 4096;

export interface ArchiveEntry {
  path: string;
  data: Buffer;
}

function archivePathRegistry() {
  const entries = new Map<string, { path: string; directory: boolean }>();
  return (rel: string, directory: boolean): void => {
    const parts = rel.split("/");
    if (parts.length > 64)
      throw new WfError("ERR_ARCHIVE_LIMIT", "Archive path exceeds 64 levels.", 2);
    let name = "";
    for (const [index, part] of parts.entries()) {
      name = name ? `${name}/${part}` : part;
      const isDir = index < parts.length - 1 || directory;
      const key = portablePathKey(name);
      const previous = entries.get(key);
      if (previous && (previous.path !== name || !previous.directory || !isDir)) {
        throw new WfError(
          "ERR_ARCHIVE_DUPLICATE_PATH",
          `Conflicting archive path: ${JSON.stringify(name)}.`,
          2,
        );
      }
      entries.set(key, { path: name, directory: isDir });
    }
  };
}

function sortedArchiveEntries(entries: ArchiveEntry[]): ArchiveEntry[] {
  if (entries.length > MAX_ARCHIVE_ENTRIES)
    throw new WfError("ERR_ARCHIVE_LIMIT", "Too many archive entries.", 2);
  const register = archivePathRegistry();
  let size = 1024;
  return entries
    .map(({ path, data }) => {
      const rel = assertSafeRelativePath(path);
      register(rel, false);
      size += 512 + Math.ceil(data.length / 512) * 512;
      if (data.length > MAX_ARCHIVE_FILE_BYTES || size > MAX_ARCHIVE_EXPANDED_BYTES) {
        throw new WfError("ERR_ARCHIVE_LIMIT", "Archive file or total exceeds the size limit.", 2);
      }
      return { path: rel, data };
    })
    .sort((a, b) => Buffer.compare(Buffer.from(a.path), Buffer.from(b.path)));
}

function writeOctal(buf: Buffer, offset: number, length: number, value: number): void {
  const str = value.toString(8).padStart(length - 1, "0");
  buf.write(str, offset, length - 1, "ascii");
  buf[offset + length - 1] = 0;
}

function splitUstarPath(posixPath: string): { prefix: string; name: string } {
  const byteLen = Buffer.byteLength(posixPath, "utf8");
  if (byteLen <= 100) {
    return { prefix: "", name: posixPath };
  }
  for (
    let slashIdx = posixPath.lastIndexOf("/");
    slashIdx > 0;
    slashIdx = posixPath.lastIndexOf("/", slashIdx - 1)
  ) {
    const prefix = posixPath.slice(0, slashIdx);
    const name = posixPath.slice(slashIdx + 1);
    if (Buffer.byteLength(prefix, "utf8") <= 155 && Buffer.byteLength(name, "utf8") <= 100) {
      return { prefix, name };
    }
  }
  throw new WfError(
    "ERR_TAR_PATH_TOO_LONG",
    `Archive path exceeds POSIX USTAR limits: "${posixPath}"`,
    2,
  );
}

/**
 * Creates a bit-for-bit deterministic POSIX USTAR .tar.gz archive (zero external binary deps).
 */
export function createDeterministicTarGz(entries: ArchiveEntry[]): Buffer {
  const sorted = sortedArchiveEntries(entries);

  const chunks: Buffer[] = [];

  for (const entry of sorted) {
    const header = Buffer.alloc(512, 0);
    const { prefix, name } = splitUstarPath(entry.path);
    header.write(name, 0, 100, "utf8");
    writeOctal(header, 100, 8, 0o644); // mode
    writeOctal(header, 108, 8, 0); // uid
    writeOctal(header, 116, 8, 0); // gid
    writeOctal(header, 124, 12, entry.data.length); // size
    writeOctal(header, 136, 12, 0); // mtime = 0 for determinism
    header.fill(0x20, 148, 156); // checksum placeholder spaces
    header[156] = 0x30; // '0' regular file
    header.write("ustar", 257, 5, "ascii");
    header[262] = 0;
    header.write("00", 263, 2, "ascii");
    if (prefix.length > 0) {
      header.write(prefix, 345, 155, "utf8");
    }

    let sum = 0;
    for (let i = 0; i < 512; i++) {
      sum += header[i] ?? 0;
    }
    const chk = sum.toString(8).padStart(6, "0");
    header.write(chk, 148, 6, "ascii");
    header[154] = 0;
    header[155] = 0x20;

    chunks.push(header, entry.data);
    const rem = entry.data.length % 512;
    if (rem !== 0) {
      chunks.push(Buffer.alloc(512 - rem, 0));
    }
  }

  // Two 512-byte zero blocks mark end-of-archive
  chunks.push(Buffer.alloc(1024, 0));
  const tarBuf = Buffer.concat(chunks);
  const gz = zlib.gzipSync(tarBuf, { level: 9 });
  // Normalize gzip header mtime (bytes 4..7) and OS byte (byte 9) for cross-OS determinism
  if (gz.length >= 10) {
    gz.writeUInt32LE(0, 4);
    gz[9] = 0x03; // Unix
  }
  if (gz.length > MAX_ARCHIVE_INPUT_BYTES) {
    throw new WfError("ERR_ARCHIVE_LIMIT", "Compressed archive exceeds the size limit.", 2);
  }
  return gz;
}

function invalidArchive(message: string): never {
  throw new WfError("ERR_CORRUPT_ARCHIVE", message, 2);
}

function strictUtf8(buf: Buffer): string {
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(buf);
  } catch {
    return invalidArchive("Tar metadata is not valid UTF-8.");
  }
}

function readNullTerminated(buf: Buffer, start: number, len: number): string {
  const slice = buf.subarray(start, start + len);
  const zero = slice.indexOf(0);
  return strictUtf8(zero === -1 ? slice : slice.subarray(0, zero));
}

function parseOctal(buf: Buffer, start: number, len: number): number {
  const str = buf.subarray(start, start + len).toString("latin1");
  if (!/^ *[0-7]+[\0 ]*$/.test(str)) invalidArchive("Invalid numeric field in tar header.");
  return Number.parseInt(str, 8);
}

const HARMLESS_PAX_KEYS = new Set([
  "atime",
  "ctime",
  "mtime",
  "uid",
  "gid",
  "uname",
  "gname",
  "comment",
  "charset",
  "hdrcharset",
]);

function paxPath(data: Buffer, global: boolean): string | undefined {
  if (data.length > 64 * 1024)
    throw new WfError("ERR_ARCHIVE_LIMIT", "PAX metadata exceeds 64 KiB.", 2);
  let pathOverride: string | undefined;
  for (let offset = 0; offset < data.length; ) {
    const space = data.indexOf(32, offset);
    if (space < offset || space - offset > 6) invalidArchive("Invalid PAX record length.");
    const lengthText = data.toString("ascii", offset, space);
    if (!/^[1-9][0-9]*$/.test(lengthText)) invalidArchive("Invalid PAX record length.");
    const end = offset + Number(lengthText);
    if (end <= space + 2 || end > data.length || data[end - 1] !== 10) {
      invalidArchive("Truncated PAX record.");
    }
    const record = strictUtf8(data.subarray(space + 1, end - 1));
    const equals = record.indexOf("=");
    if (equals < 1) invalidArchive("Invalid PAX key.");
    const key = record.slice(0, equals);
    if (key === "path" && !global && pathOverride === undefined) {
      pathOverride = assertSafeRelativePath(record.slice(equals + 1));
    } else if (!HARMLESS_PAX_KEYS.has(key)) {
      throw new WfError(
        "ERR_ARCHIVE_UNSUPPORTED_TYPE",
        `Unsupported PAX attribute: ${JSON.stringify(key)}.`,
        2,
      );
    }
    offset = end;
  }
  return pathOverride;
}

/** Validate the archive before writing, then extract only regular files and directories. */
export function extractTarGzSafe(tgzBuffer: Buffer, destDir: string): string[] {
  return extractTarGz(tgzBuffer, destDir, (root, target, data) => {
    atomicWriteFile(root, target, data, undefined, null);
  });
}

/** Extract into a private, temporary directory managed by the resolver. */
export function extractTarGzToStaging(tgzBuffer: Buffer, destDir: string): string[] {
  return extractTarGz(tgzBuffer, destDir, (root, target, data) => {
    writeStagedFile(root, target, data, { durable: false });
  });
}

function extractTarGz(
  tgzBuffer: Buffer,
  destDir: string,
  writeFile: (root: string, target: string, data: Buffer) => void,
): string[] {
  if (tgzBuffer.length > MAX_ARCHIVE_INPUT_BYTES) {
    throw new WfError("ERR_ARCHIVE_LIMIT", "Compressed archive exceeds the size limit.", 2);
  }
  let tarBuf: Buffer;
  try {
    tarBuf = zlib.gunzipSync(tgzBuffer, { maxOutputLength: MAX_ARCHIVE_EXPANDED_BYTES });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ERR_BUFFER_TOO_LARGE") {
      throw new WfError("ERR_ARCHIVE_LIMIT", "Expanded archive exceeds the size limit.", 2);
    }
    return invalidArchive("Invalid gzip stream.");
  }
  const register = archivePathRegistry();
  const entries: Array<{ rel: string; data?: Buffer }> = [];
  let offset = 0;
  let count = 0;
  let override: string | undefined;
  let localPax = false;
  let ended = false;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    if (header.every((byte) => byte === 0)) {
      if (
        localPax ||
        tarBuf.length - offset < 1024 ||
        (tarBuf.length - offset) % 512 ||
        !tarBuf.subarray(offset).every((byte) => byte === 0)
      ) {
        invalidArchive("Invalid tar terminator or unattached PAX metadata.");
      }
      ended = true;
      break;
    }
    if (++count > MAX_ARCHIVE_ENTRIES)
      throw new WfError("ERR_ARCHIVE_LIMIT", "Too many tar entries.", 2);
    let sum = 0;
    for (const [index, byte] of header.entries()) sum += index >= 148 && index < 156 ? 32 : byte;
    if (parseOctal(header, 148, 8) !== sum) invalidArchive("Tar header checksum mismatch.");

    const type = String.fromCharCode(header[156] ?? 0);
    const size = parseOctal(header, 124, 12);
    if (size > MAX_ARCHIVE_FILE_BYTES)
      throw new WfError("ERR_ARCHIVE_LIMIT", "Tar entry exceeds the size limit.", 2);
    const dataStart = offset + 512;
    offset = dataStart + Math.ceil(size / 512) * 512;
    if (offset > tarBuf.length) invalidArchive("Truncated tar entry.");
    const data = tarBuf.subarray(dataStart, dataStart + size);

    if (type === "x" || type === "g") {
      if (localPax) invalidArchive("Unexpected tar metadata before a pending PAX entry.");
      const result = paxPath(data, type === "g");
      if (type === "x") {
        localPax = true;
        override = result;
      }
      continue;
    }
    if (type === "1" || type === "2") {
      throw new WfError("ERR_ARCHIVE_SYMLINK", "Refusing to extract link entry from archive.", 2);
    }
    if (type !== "0" && type !== "\0" && type !== "5") {
      throw new WfError(
        "ERR_ARCHIVE_UNSUPPORTED_TYPE",
        `Unsupported tar entry type ${JSON.stringify(type)}.`,
        2,
      );
    }

    const name = readNullTerminated(header, 0, 100);
    const prefix =
      header.toString("ascii", 257, 262) === "ustar" ? readNullTerminated(header, 345, 155) : "";
    const rawPath = override ?? (prefix ? `${prefix}/${name}` : name);
    override = undefined;
    localPax = false;
    const directory = type === "5";
    if (directory && size !== 0) invalidArchive("Tar directory has file content.");
    if (directory && (rawPath === "." || rawPath === "./")) continue;
    const rel = assertSafeRelativePath(rawPath);
    register(rel, directory);
    entries.push(directory ? { rel } : { rel, data });
  }
  if (!ended) invalidArchive("Missing tar terminator.");

  ensureDirSafe(destDir, destDir);
  if (fs.readdirSync(destDir).length) {
    throw new WfError("ERR_ARCHIVE_DEST_NOT_EMPTY", "Archive destination must be empty.", 2);
  }
  const absDest = path.resolve(destDir);
  const files: string[] = [];
  for (const { rel, data } of entries) {
    const target = path.resolve(absDest, ...rel.split("/"));
    if (data === undefined) {
      ensureDirSafe(absDest, target);
    } else {
      writeFile(absDest, target, data);
      files.push(rel);
    }
  }
  return files;
}
