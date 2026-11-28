import {
  readRootedFile as readRootedFileWithSeam,
  type RootedFacts,
  type RootedFileResult,
  type RootedRefusal,
  type RootedWriteResult,
  writeRootedFile as writeRootedFileWithSeam,
} from "./rooted-file.ts";

export type { RootedFacts, RootedFileResult, RootedRefusal, RootedWriteResult };

export function readRootedFile(
  root: string,
  path: string,
  limitBytes: number,
): RootedFileResult {
  return readRootedFileWithSeam(root, path, limitBytes);
}

export function writeRootedFile(
  root: string,
  path: string,
  bytes: Uint8Array,
): RootedWriteResult {
  return writeRootedFileWithSeam(root, path, bytes);
}
