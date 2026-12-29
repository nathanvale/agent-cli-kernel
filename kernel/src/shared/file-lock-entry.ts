import {
  checkFileLock as checkFileLockWithSeam,
  takeFileLock as takeFileLockWithSeam,
  type CheckFileLockResult,
  type FileLockCause,
  type HeldFileLock,
  type TakeFileLockResult,
} from "./file-lock.ts";

export type {
  CheckFileLockResult,
  FileLockCause,
  HeldFileLock,
  TakeFileLockResult,
};

export function takeFileLock(path: string): TakeFileLockResult {
  return takeFileLockWithSeam(path);
}

export function checkFileLock(path: string): CheckFileLockResult {
  return checkFileLockWithSeam(path);
}
