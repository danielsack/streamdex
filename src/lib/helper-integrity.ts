import {
  constants,
  closeSync,
  fchmodSync,
  fstatSync,
  openSync,
  readFileSync,
} from "node:fs";
import { createHash } from "node:crypto";

// The packer drops execute bits. Check the same file descriptor we will chmod.
export function prepareHelper(path: string, digest?: string): void {
  const fd = openSync(
    path,
    constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
  );
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.nlink !== 1 ||
      stat.uid !== process.getuid?.() ||
      stat.size === 0 ||
      stat.size > 16 * 1024 * 1024 ||
      (stat.mode & 0o7022) !== 0
    )
      throw Error("Unsafe helper file");
    if (
      digest !== undefined &&
      createHash("sha256").update(readFileSync(fd)).digest("hex") !== digest
    )
      throw Error("Helper integrity mismatch");
    if (!(stat.mode & 0o100)) fchmodSync(fd, (stat.mode & 0o666) | 0o100);
  } finally {
    closeSync(fd);
  }
}
