import { dlopen, ptr, read } from "bun:ffi";
import {
  closeSync,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
  statfsSync,
  writeSync,
  type Stats,
} from "node:fs";
import { dirname, resolve } from "node:path";
import { errorCode } from "./error-code.ts";

export type FileLockCause =
  | "link"
  | "not-a-plain-file"
  | "wrong-owner"
  | "wrong-mode"
  | "folder-not-private"
  | "replaced"
  | "cannot-open";

export type HeldFileLock = {
  readonly stillHeld: () => boolean;
  readonly release: () => void;
};

export type TakeFileLockResult =
  | { readonly status: "taken"; readonly lock: HeldFileLock }
  | { readonly status: "held" }
  | {
      readonly status: "unusable";
      readonly cause: FileLockCause;
      readonly detail?: string;
    }
  | { readonly status: "unsupported"; readonly detail: string };

export type CheckFileLockResult =
  | { readonly status: "held" }
  | { readonly status: "free" }
  | { readonly status: "missing" }
  | {
      readonly status: "unusable";
      readonly cause: FileLockCause;
      readonly detail?: string;
    }
  | { readonly status: "unsupported"; readonly detail: string };

export type FileLockFfiCalls = {
  readonly fcntl: (fd: number, command: number, buffer: Uint8Array) => number;
  readonly errno: () => number | undefined;
};

export type FileLockFfiLoadResult =
  | { readonly ok: true; readonly calls: FileLockFfiCalls }
  | { readonly ok: false; readonly detail: string };

export type FileLockSeam = {
  readonly platform?: string;
  readonly readFilesystemType?: (folder: string) => number;
  readonly loadFfi?: () => FileLockFfiLoadResult;
  readonly fstatFile?: (
    fd: number,
  ) => Pick<Stats, "isFile" | "nlink" | "uid" | "mode">;
  readonly readBytes?: (fd: number, buffer: Uint8Array) => number;
};

type UnusableResult = {
  readonly status: "unusable";
  readonly cause: FileLockCause;
  readonly detail?: string;
};

// Platform: <sys/fcntl.h> on macOS and <asm-generic/fcntl.h> / <asm/fcntl.h> on Linux (arm64 O_NOFOLLOW is 0o100000; x86_64 is 0o400000).
const darwinFlags = {
  rdwr: 2,
  nonblock: 4,
  exlock: 0x20,
  nofollow: 0x100,
  creat: 0x200,
  cloexec: 0x01000000,
} as const;
const linuxFlags = {
  rdwr: 2,
  creat: 0o100,
  nonblock: 0o4000,
  nofollow: process.arch === "arm64" ? 0o100000 : 0o400000,
  cloexec: 0o2000000,
} as const;
// Platform: F_GETLK is 7 on macOS; F_OFD_GETLK (36) and F_OFD_SETLK (37) are Linux open file description locks.
const darwinGetLock = 7;
const linuxOfdGetLock = 36;
const linuxOfdSetLock = 37;
const flockUnlockType = 2;
const linuxEagain = 11;
const linuxEacces = 13;
const lockFileMode = 0o600;
const stampBufferBytes = 128;
const stampPrefix = "agent-cli-kernel file lock 1 ";
const loaderDetailCharacters = 160;
// Platform: Copies the state add-on's localFilesystem rule (linuxLocalFilesystems plus linuxOverlayFilesystem in kernel/src/addons/state/qualification.ts) because src/shared sits in base.roots and cannot import optional add-on roots; Linux <linux/magic.h> f_type values for local filesystems (btrfs, ext2/3/4, xfs, tmpfs, zfs, f2fs, bcachefs, and overlay); macOS assigns statfs f_type per boot by VFS registration order, so only the root volume "/" f_type is accepted as local APFS.
const linuxLocalDiskTypes: ReadonlySet<number> = new Set([
  0x9123683e, 0xef53, 0x58465342, 0x01021994, 0x2fc12fc1, 0xf2f52010,
  0xca451a4e, 0x794c7630,
]);

let cachedDarwinFfi: FileLockFfiLoadResult | undefined;
let cachedLinuxFfi: FileLockFfiLoadResult | undefined;

function unusable(cause: FileLockCause, detail?: string): UnusableResult {
  return detail === undefined
    ? { status: "unusable", cause }
    : { status: "unusable", cause, detail };
}

function errorDetail(error: unknown): string {
  return (
    errorCode(error) ?? (error instanceof Error ? error.message : String(error))
  );
}

function closeQuietly(fd: number): void {
  try {
    closeSync(fd);
  } catch {
    return;
  }
}

function readErrno(
  location: () => ReturnType<typeof ptr> | bigint | null,
): number | undefined {
  const pointer = location();
  return pointer === null || pointer === 0 || typeof pointer === "bigint"
    ? undefined
    : read.i32(pointer, 0);
}

function ffiLoadFailure(error: unknown): FileLockFfiLoadResult {
  const message = error instanceof Error ? error.message : String(error);
  return {
    ok: false,
    detail: `load: ${message.slice(0, loaderDetailCharacters)}`,
  };
}

function openDarwinFfi(): FileLockFfiLoadResult {
  try {
    const { symbols } = dlopen("/usr/lib/system/libsystem_kernel.dylib", {
      __fcntl: { args: ["i32", "i32", "ptr"], returns: "i32" },
      __error: { args: [], returns: "ptr" },
    });
    return {
      ok: true,
      calls: {
        fcntl: (fd, command, buffer) =>
          symbols.__fcntl(fd, command, ptr(buffer)),
        errno: () => readErrno(() => symbols.__error()),
      },
    };
  } catch (error) {
    return ffiLoadFailure(error);
  }
}

function openLinuxFfi(): FileLockFfiLoadResult {
  try {
    const { symbols } = dlopen("libc.so.6", {
      fcntl: { args: ["i32", "i32", "ptr"], returns: "i32" },
      __errno_location: { args: [], returns: "ptr" },
    });
    return {
      ok: true,
      calls: {
        fcntl: (fd, command, buffer) => symbols.fcntl(fd, command, ptr(buffer)),
        errno: () => readErrno(() => symbols.__errno_location()),
      },
    };
  } catch (error) {
    return ffiLoadFailure(error);
  }
}

export function loadPlatformFfi(
  isDarwin: boolean,
  seam?: FileLockSeam,
): FileLockFfiLoadResult {
  if (seam?.loadFfi !== undefined) return seam.loadFfi();
  if (isDarwin) {
    cachedDarwinFfi ??= openDarwinFfi();
    return cachedDarwinFfi;
  }
  cachedLinuxFfi ??= openLinuxFfi();
  return cachedLinuxFfi;
}

// Platform: struct flock whole-file write lock (l_type F_WRLCK is 3 at offset 20 on macOS, 1 at offset 0 on Linux; l_whence SEEK_SET is 0, l_start 0, l_len 0, l_pid 0).
function createWriteLockRecord(isDarwin: boolean): {
  readonly buffer: Uint8Array;
  readonly readType: () => number;
} {
  const buffer = new Uint8Array(32);
  const view = new DataView(buffer.buffer);
  if (isDarwin) view.setInt16(20, 3, true);
  else view.setInt16(0, 1, true);
  return {
    buffer,
    readType: () => view.getInt16(isDarwin ? 20 : 0, true),
  };
}

function askLockHeld(
  fd: number,
  isDarwin: boolean,
  seam?: FileLockSeam,
):
  | { readonly ok: true; readonly held: boolean }
  | { readonly ok: false; readonly detail: string } {
  const loaded = loadPlatformFfi(isDarwin, seam);
  if (!loaded.ok) return loaded;
  const record = createWriteLockRecord(isDarwin);
  const command = isDarwin ? darwinGetLock : linuxOfdGetLock;
  if (loaded.calls.fcntl(fd, command, record.buffer) !== 0) {
    const errno = loaded.calls.errno();
    return {
      ok: false,
      detail: errno === undefined ? "errno-unknown" : `errno-${errno}`,
    };
  }
  return { ok: true, held: record.readType() !== flockUnlockType };
}

function currentProcessUid(): number | undefined {
  return process.getuid === undefined ? undefined : process.getuid();
}

function checkFolder(path: string, uid: number): UnusableResult | undefined {
  try {
    const stats = lstatSync(dirname(path));
    if (!stats.isDirectory() || stats.uid !== uid || (stats.mode & 0o077) !== 0)
      return unusable("folder-not-private");
    return undefined;
  } catch (error) {
    return unusable("cannot-open", errorDetail(error));
  }
}

function formatDiskType(type: number): string {
  return `0x${type.toString(16).toUpperCase()}`;
}

function readDiskType(
  folder: string,
  seam?: FileLockSeam,
):
  | { readonly ok: true; readonly type: number }
  | { readonly ok: false; readonly detail: string } {
  try {
    const type =
      seam?.readFilesystemType !== undefined
        ? seam.readFilesystemType(folder)
        : statfsSync(folder).type;
    return { ok: true, type };
  } catch (error) {
    return {
      ok: false,
      detail: `filesystem unreadable (${errorDetail(error)})`,
    };
  }
}

function checkLocalDisk(
  path: string,
  isDarwin: boolean,
  seam?: FileLockSeam,
): { readonly status: "unsupported"; readonly detail: string } | undefined {
  const folder = readDiskType(dirname(path), seam);
  if (!folder.ok) return { status: "unsupported", detail: folder.detail };
  if (isDarwin) {
    const root = readDiskType("/", seam);
    if (!root.ok) return { status: "unsupported", detail: root.detail };
    return folder.type === root.type
      ? undefined
      : {
          status: "unsupported",
          detail: `filesystem ${formatDiskType(folder.type)} is not the local root disk (${formatDiskType(root.type)})`,
        };
  }
  return linuxLocalDiskTypes.has(folder.type)
    ? undefined
    : {
        status: "unsupported",
        detail: `filesystem ${formatDiskType(folder.type)} is not a supported local disk`,
      };
}

function checkOpenedFile(
  fd: number,
  uid: number,
  seam?: FileLockSeam,
): UnusableResult | undefined {
  const stats =
    seam?.fstatFile !== undefined ? seam.fstatFile(fd) : fstatSync(fd);
  if (!stats.isFile()) return unusable("not-a-plain-file");
  if (stats.nlink > 1) return unusable("link");
  if (stats.uid !== uid) return unusable("wrong-owner");
  if ((stats.mode & 0o077) !== 0) return unusable("wrong-mode");
  return undefined;
}

function inspectPathTypeForUnsupportedOpen(
  path: string,
  code: string,
):
  | UnusableResult
  | { readonly status: "unsupported"; readonly detail: string } {
  try {
    const now = lstatSync(path, { throwIfNoEntry: false });
    if (now?.isSymbolicLink()) return unusable("link");
    if (now !== undefined && !now.isFile()) return unusable("not-a-plain-file");
    return { status: "unsupported", detail: code };
  } catch (error) {
    return unusable("cannot-open", errorDetail(error));
  }
}

function classifyOpenError(
  path: string,
  error: unknown,
):
  | UnusableResult
  | { readonly status: "unsupported"; readonly detail: string } {
  const code = errorCode(error);
  if (code === "EOPNOTSUPP" || code === "ENOTSUP" || code === "ENOLCK")
    return inspectPathTypeForUnsupportedOpen(path, code);
  if (code === "ELOOP") return unusable("link");
  if (code === "EISDIR" || code === "ENXIO")
    return unusable("not-a-plain-file");
  return unusable("cannot-open", errorDetail(error));
}

function stampFor(fd: number): string {
  const inode = fstatSync(fd, { bigint: true }).ino;
  return `${stampPrefix}${inode}\n`;
}

function readStampText(fd: number, seam?: FileLockSeam): string {
  const buffer = Buffer.alloc(stampBufferBytes);
  const count =
    seam?.readBytes !== undefined
      ? seam.readBytes(fd, buffer)
      : readSync(fd, buffer, 0, buffer.length, 0);
  return buffer.subarray(0, count).toString("utf8");
}

function writeFullStamp(fd: number, stamp: string): void {
  const bytes = Buffer.from(stamp, "utf8");
  let offset = 0;
  while (offset < bytes.length) {
    const written = writeSync(fd, bytes, offset, bytes.length - offset, offset);
    if (written <= 0) throw new Error("Short write while stamping file lock.");
    offset += written;
  }
}

function descriptorMatchesPath(path: string, fd: number): boolean {
  const now = lstatSync(path, { throwIfNoEntry: false, bigint: true });
  const mine = fstatSync(fd, { bigint: true });
  return now !== undefined && now.ino === mine.ino && now.dev === mine.dev;
}

function pathNamesDescriptor(path: string, fd: number): boolean {
  try {
    return descriptorMatchesPath(path, fd);
  } catch {
    return false;
  }
}

function checkPlatformAndPreconditions(
  path: string,
  seam?: FileLockSeam,
):
  | {
      readonly ok: true;
      readonly resolvedPath: string;
      readonly isDarwin: boolean;
      readonly uid: number;
    }
  | {
      readonly ok: false;
      readonly result:
        | UnusableResult
        | { readonly status: "unsupported"; readonly detail: string };
    } {
  const resolvedPath = resolve(path);
  const platform = seam?.platform ?? process.platform;
  if (platform !== "darwin" && platform !== "linux")
    return {
      ok: false,
      result: {
        status: "unsupported",
        detail: `File locks are supported only on macOS and Linux (got ${platform}).`,
      },
    };
  const uid = currentProcessUid();
  if (uid === undefined)
    return {
      ok: false,
      result: {
        status: "unsupported",
        detail: "Process user identity is unavailable.",
      },
    };
  const isDarwin = platform === "darwin";
  const folder = checkFolder(resolvedPath, uid);
  if (folder !== undefined) return { ok: false, result: folder };
  return { ok: true, resolvedPath, isDarwin, uid };
}

function takeOpenFlags(isDarwin: boolean): number {
  return isDarwin
    ? darwinFlags.rdwr |
        darwinFlags.creat |
        darwinFlags.nofollow |
        darwinFlags.nonblock |
        darwinFlags.exlock |
        darwinFlags.cloexec
    : linuxFlags.rdwr |
        linuxFlags.creat |
        linuxFlags.nofollow |
        linuxFlags.nonblock |
        linuxFlags.cloexec;
}

function checkOpenFlags(isDarwin: boolean): number {
  return isDarwin
    ? darwinFlags.nofollow | darwinFlags.nonblock | darwinFlags.cloexec
    : linuxFlags.nofollow | linuxFlags.nonblock | linuxFlags.cloexec;
}

function acquireLinuxOfdLock(
  fd: number,
  calls: FileLockFfiCalls,
):
  | { readonly status: "held" }
  | { readonly status: "unsupported"; readonly detail: string }
  | undefined {
  const record = createWriteLockRecord(false);
  if (calls.fcntl(fd, linuxOfdSetLock, record.buffer) === 0) return undefined;
  const errno = calls.errno();
  if (errno === linuxEagain || errno === linuxEacces) return { status: "held" };
  return {
    status: "unsupported",
    detail: errno === undefined ? "errno-unknown" : `errno-${errno}`,
  };
}

function makeHeldLock(path: string, fd: number): HeldFileLock {
  let open = true;
  return {
    stillHeld: () => open && pathNamesDescriptor(path, fd),
    release() {
      if (!open) return;
      open = false;
      closeSync(fd);
    },
  };
}

function stampLockedFile(
  path: string,
  fd: number,
  seam?: FileLockSeam,
): UnusableResult | undefined {
  if (!descriptorMatchesPath(path, fd)) return unusable("replaced");
  const expectedStamp = stampFor(fd);
  const currentText = readStampText(fd, seam);
  if (currentText === "") writeFullStamp(fd, expectedStamp);
  else if (currentText !== expectedStamp) return unusable("replaced");
  return undefined;
}

function openForTake(
  resolvedPath: string,
  isDarwin: boolean,
):
  | { readonly ok: true; readonly fd: number }
  | { readonly ok: false; readonly result: TakeFileLockResult } {
  try {
    return {
      ok: true,
      fd: openSync(resolvedPath, takeOpenFlags(isDarwin), lockFileMode),
    };
  } catch (error) {
    const code = errorCode(error);
    if (isDarwin && (code === "EAGAIN" || code === "EWOULDBLOCK"))
      return { ok: false, result: { status: "held" } };
    return { ok: false, result: classifyOpenError(resolvedPath, error) };
  }
}

function finalizeTakenDescriptor(
  resolvedPath: string,
  fd: number,
  uid: number,
  linuxFfi: FileLockFfiCalls | undefined,
  seam?: FileLockSeam,
): TakeFileLockResult {
  let keepOpen = false;
  try {
    const problem = checkOpenedFile(fd, uid, seam);
    if (problem !== undefined) return problem;

    if (linuxFfi !== undefined) {
      const lockError = acquireLinuxOfdLock(fd, linuxFfi);
      if (lockError !== undefined) return lockError;
    }

    const stampError = stampLockedFile(resolvedPath, fd, seam);
    if (stampError !== undefined) return stampError;

    keepOpen = true;
    return { status: "taken", lock: makeHeldLock(resolvedPath, fd) };
  } catch (error) {
    return unusable("cannot-open", errorDetail(error));
  } finally {
    if (!keepOpen) closeQuietly(fd);
  }
}

export function takeFileLock(
  path: string,
  seam?: FileLockSeam,
): TakeFileLockResult {
  const pre = checkPlatformAndPreconditions(path, seam);
  if (!pre.ok) return pre.result;
  const { resolvedPath, isDarwin, uid } = pre;

  const disk = checkLocalDisk(resolvedPath, isDarwin, seam);
  if (disk !== undefined) return disk;

  let linuxFfi: FileLockFfiCalls | undefined;
  if (!isDarwin) {
    const loaded = loadPlatformFfi(false, seam);
    if (!loaded.ok) return { status: "unsupported", detail: loaded.detail };
    linuxFfi = loaded.calls;
  }

  const opened = openForTake(resolvedPath, isDarwin);
  if (!opened.ok) return opened.result;
  return finalizeTakenDescriptor(resolvedPath, opened.fd, uid, linuxFfi, seam);
}

export function checkFileLock(
  path: string,
  seam?: FileLockSeam,
): CheckFileLockResult {
  const pre = checkPlatformAndPreconditions(path, seam);
  if (!pre.ok) return pre.result;
  const { resolvedPath, isDarwin, uid } = pre;

  const disk = checkLocalDisk(resolvedPath, isDarwin, seam);
  if (disk !== undefined) return disk;

  let fd: number;
  try {
    fd = openSync(resolvedPath, checkOpenFlags(isDarwin));
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { status: "missing" };
    return classifyOpenError(resolvedPath, error);
  }

  try {
    const problem = checkOpenedFile(fd, uid, seam);
    if (problem !== undefined) return problem;
    const stampMatched = readStampText(fd, seam) === stampFor(fd);
    const held = askLockHeld(fd, isDarwin, seam);
    if (!held.ok) return { status: "unsupported", detail: held.detail };
    if (held.held) return { status: "held" };
    return stampMatched && descriptorMatchesPath(resolvedPath, fd)
      ? { status: "free" }
      : unusable("replaced");
  } catch (error) {
    return unusable("cannot-open", errorDetail(error));
  } finally {
    closeQuietly(fd);
  }
}
