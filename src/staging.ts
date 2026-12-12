import fs from "node:fs";
import path from "node:path";
import { assertNoSymlinkPath, ensureDirSafe, lstatIfPresent } from "./fs-safe.js";
import { WfError } from "./types.js";

/** Create a new file in a private staging tree that the caller cleans up on failure. */
export function writeStagedFile(
  rootDir: string,
  targetPath: string,
  content: Buffer | string,
  { durable = true }: { durable?: boolean } = {},
): void {
  const target = path.resolve(targetPath);
  const parent = path.dirname(target);
  assertNoSymlinkPath(rootDir, parent);
  if (!lstatIfPresent(parent)) ensureDirSafe(rootDir, parent);
  const parentBefore = fs.lstatSync(parent);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0);
  const fd = fs.openSync(target, flags, 0o644);
  try {
    assertNoSymlinkPath(rootDir, target);
    const parentAfter = fs.lstatSync(parent);
    const opened = fs.fstatSync(fd);
    const entry = fs.lstatSync(target);
    if (
      parentBefore.dev !== parentAfter.dev ||
      parentBefore.ino !== parentAfter.ino ||
      !opened.isFile() ||
      opened.dev !== entry.dev ||
      opened.ino !== entry.ino
    ) {
      throw new WfError(
        "ERR_CONCURRENT_WRITE",
        `Staging path changed: ${JSON.stringify(target)}.`,
        1,
      );
    }
    fs.writeFileSync(fd, content);
    if (durable) fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
}
