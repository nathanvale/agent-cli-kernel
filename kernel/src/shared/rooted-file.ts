import {
  closeSync,
  constants,
  fchmodSync,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  openSync,
  readSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeSync,
} from "node:fs";
import { basename, isAbsolute, join, relative, resolve, sep } from "node:path";
import { errorCode } from "./error-code.ts";
import {
  changedAfterOpenRefusal,
  checkParentStep,
  lstatOptional,
  makeRefusal,
  notFolderRootRefusal,
  notRegularFileRefusal,
  outsideRootRefusal,
  symbolicLinkRefusal,
  walkRootedAncestors,
} from "./rooted-ancestors.ts";

export type RootedRefusal = {
  readonly kind: "refused";
  readonly path: string;
  readonly message: string;
  readonly reason:
    | "parent-step"
    | "outside-root"
    | "symbolic-link"
    | "linked-folder"
    | "hard-link"
    | "not-regular"
    | "over-limit";
};

type RootedWriteRefusal = {
  readonly kind: "refused";
  readonly path: string;
  readonly message: string;
  readonly reason: Exclude<RootedRefusal["reason"], "over-limit">;
};

export type RootedFacts = {
  readonly dev: number;
  readonly ino: number;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  readonly size: number;
  readonly mtimeMs: number;
};

export type RootedFileResult =
  | {
      readonly kind: "read";
      readonly bytes: Uint8Array;
      readonly facts: RootedFacts;
    }
  | { readonly kind: "missing" }
  | RootedRefusal;

export type RootedWriteOptions = {
  readonly mode?: number | "keep";
  readonly createOnly?: boolean;
};

export type RootedWriteResult =
  | {
      readonly kind: "written";
      readonly facts: RootedFacts;
    }
  | { readonly kind: "missing" }
  | {
      readonly kind: "refused";
      readonly path: string;
      readonly message: string;
      readonly reason: Exclude<RootedRefusal["reason"], "over-limit">;
    }
  | {
      readonly kind: "failed";
      readonly path: string;
      readonly step:
        | "open"
        | "chmod"
        | "write"
        | "file-sync"
        | "rename"
        | "link";
      readonly code: string;
      readonly message: string;
    }
  | {
      readonly kind: "failed";
      readonly path: string;
      readonly step: "already-exists";
      readonly code: "EEXIST";
      readonly message: string;
    }
  | {
      readonly kind: "unconfirmed";
      readonly path: string;
      readonly step: "unlink-temp";
      readonly code?: string;
      readonly message: string;
    }
  | {
      readonly kind: "unconfirmed";
      readonly path: string;
      readonly step: "folder-sync";
      readonly code?: string;
      readonly message: string;
    }
  | {
      readonly kind: "unconfirmed";
      readonly path: string;
      readonly step: "read-back";
      readonly message: string;
    };

type RootedWriteFailure = Extract<
  RootedWriteResult,
  { readonly kind: "failed" }
>;

type RootedWriteFailureStep = RootedWriteFailure["step"];

type RootedWriteErrorStep = Exclude<RootedWriteFailureStep, "already-exists">;

type UnlinkTempUnconfirmed = Extract<
  RootedWriteResult,
  { readonly kind: "unconfirmed"; readonly step: "unlink-temp" }
>;

type FolderSyncUnconfirmed = Extract<
  RootedWriteResult,
  { readonly kind: "unconfirmed"; readonly step: "folder-sync" }
>;

const permissionBitMask = 0o7777;

type OpenedStats = {
  readonly dev: number;
  readonly ino: number;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  readonly size: number;
  readonly mtimeMs: number;
  readonly nlink: number;
};

function refusal<R extends RootedRefusal["reason"]>(
  path: string,
  reason: R,
  message: string,
): {
  readonly kind: "refused";
  readonly path: string;
  readonly reason: R;
  readonly message: string;
} {
  return makeRefusal(path, reason, message);
}

function realpathOptional(path: string): string | undefined {
  try {
    return realpathSync.native(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

function withinRoot(root: string, target: string): string | undefined {
  const rel = relative(root, target);
  if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel))
    return undefined;
  return rel;
}

function resolveRealRoot(root: string):
  | {
      readonly kind: "ok";
      readonly resolvedRoot: string;
      readonly realRoot: string;
    }
  | { readonly kind: "missing" }
  | RootedWriteRefusal {
  const realRoot = realpathOptional(root);
  if (realRoot === undefined) return { kind: "missing" };
  const status = lstatOptional(realRoot);
  if (status === undefined) return { kind: "missing" };
  if (!status.isDirectory()) return notFolderRootRefusal(root);
  const lexicalRoot = resolve(root);
  const resolvedRoot =
    realpathOptional(lexicalRoot) === realRoot ? lexicalRoot : realRoot;
  return { kind: "ok", resolvedRoot, realRoot };
}

function relativeInside(
  resolvedRoot: string,
  realRoot: string,
  path: string,
): string | RootedWriteRefusal {
  const rel = isAbsolute(path)
    ? (withinRoot(resolvedRoot, resolve(path)) ??
      withinRoot(realRoot, resolve(path)))
    : withinRoot(realRoot, resolve(realRoot, path));
  if (rel === undefined) return outsideRootRefusal(path, realRoot);
  if (rel === "")
    return refusal(
      path,
      "not-regular",
      `${path} is the root folder, not a regular file. Repair: pass a file path inside ${realRoot}.`,
    );
  return rel;
}

function openNoFollow(
  targetPath: string,
  realRoot: string,
  originalPath: string,
):
  | { readonly kind: "fd"; readonly fd: number }
  | { readonly kind: "missing" }
  | RootedRefusal {
  try {
    const fd = openSync(
      targetPath,
      constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
    );
    return { kind: "fd", fd };
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return { kind: "missing" };
    if (code === "ELOOP" || code === "EMLINK")
      return symbolicLinkRefusal(originalPath, realRoot);
    if (code === "EISDIR") return notRegularFileRefusal(originalPath, realRoot);
    throw error;
  }
}

function checkDescriptor(
  fd: number,
  realRoot: string,
  originalPath: string,
  limitBytes: number,
): { readonly kind: "ok"; readonly status: OpenedStats } | RootedRefusal {
  const status = fstatSync(fd);
  if (!status.isFile()) return notRegularFileRefusal(originalPath, realRoot);
  if (status.nlink !== 1)
    return refusal(
      originalPath,
      "hard-link",
      `${originalPath} is a hard link (link count ${String(status.nlink)}). Repair: replace it with a copy, or remove the other link.`,
    );
  if (status.size > limitBytes)
    return refusal(
      originalPath,
      "over-limit",
      `${originalPath} is ${String(status.size)} bytes, above the ${String(limitBytes)} byte limit. Repair: reduce the file size to at most ${String(limitBytes)} bytes.`,
    );
  return { kind: "ok", status };
}

type FileIdentity = {
  readonly dev: number;
  readonly ino: number;
};

function recheckParent(
  parentSegments: readonly string[],
  parentPath: string,
  realRoot: string,
  originalPath: string,
  parentIdentity?: FileIdentity,
): { readonly kind: "ok" } | { readonly kind: "missing" } | RootedWriteRefusal {
  const walked = walkRootedAncestors(realRoot, parentSegments, originalPath, {
    requirePrivate: false,
  });
  if (walked.kind === "missing") return walked;
  if (walked.kind === "refused") {
    if (walked.reason === "linked-folder")
      return refusal(
        originalPath,
        "linked-folder",
        `${originalPath} parent folder ${parentPath} changed to a symbolic link. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
      );
    return walked;
  }
  if (parentIdentity !== undefined) {
    const parentEntry = lstatOptional(parentPath);
    if (parentEntry === undefined) return { kind: "missing" };
    if (
      !parentEntry.isDirectory() ||
      parentEntry.dev !== parentIdentity.dev ||
      parentEntry.ino !== parentIdentity.ino
    )
      return changedAfterOpenRefusal(originalPath);
  }
  return { kind: "ok" };
}

function recheckOpened(
  status: OpenedStats,
  targetPath: string,
  parentSegments: readonly string[],
  parentPath: string,
  realRoot: string,
  originalPath: string,
  parentIdentity?: FileIdentity,
): { readonly kind: "ok" } | { readonly kind: "missing" } | RootedWriteRefusal {
  const parentCheck = recheckParent(
    parentSegments,
    parentPath,
    realRoot,
    originalPath,
    parentIdentity,
  );
  if (parentCheck.kind !== "ok") return parentCheck;
  const entry = lstatOptional(targetPath);
  if (entry === undefined) return { kind: "missing" };
  if (entry.isSymbolicLink())
    return symbolicLinkRefusal(originalPath, realRoot);
  if (entry.dev !== status.dev || entry.ino !== status.ino)
    return changedAfterOpenRefusal(originalPath);
  return { kind: "ok" };
}

function readBounded(
  fd: number,
  originalPath: string,
  limitBytes: number,
  openedSize: number,
): Uint8Array | RootedRefusal {
  const maxCapacity = limitBytes + 1;
  let buffer = new Uint8Array(Math.min(openedSize, limitBytes) + 1);
  let length = 0;
  for (;;) {
    if (length === buffer.length) {
      const nextCapacity = Math.min(buffer.length * 2, maxCapacity);
      const grown = new Uint8Array(nextCapacity);
      grown.set(buffer);
      buffer = grown;
    }
    const bytesRead = readSync(
      fd,
      buffer,
      length,
      buffer.length - length,
      null,
    );
    if (bytesRead === 0) break;
    length += bytesRead;
    if (length > limitBytes)
      return refusal(
        originalPath,
        "over-limit",
        `${originalPath} exceeded the ${String(limitBytes)} byte limit while reading. Repair: reduce the file size to at most ${String(limitBytes)} bytes.`,
      );
  }
  return buffer.slice(0, length);
}

function resolveRootedTarget(
  root: string,
  path: string,
):
  | {
      readonly kind: "ok";
      readonly realRoot: string;
      readonly parentSegments: readonly string[];
      readonly parentPath: string;
      readonly targetPath: string;
    }
  | { readonly kind: "missing" }
  | RootedWriteRefusal {
  const parentStep = checkParentStep(path);
  if (parentStep !== undefined) return parentStep;
  const resolved = resolveRealRoot(root);
  if (resolved.kind !== "ok") return resolved;
  const { resolvedRoot, realRoot } = resolved;
  const rel = relativeInside(resolvedRoot, realRoot, path);
  if (typeof rel !== "string") return rel;
  const segments = rel.split(sep);
  const parentSegments = segments.slice(0, -1);
  const walked = walkRootedAncestors(realRoot, parentSegments, path, {
    requirePrivate: false,
  });
  if (walked.kind !== "ok") return walked;
  return {
    kind: "ok",
    realRoot,
    parentSegments,
    parentPath: join(realRoot, ...parentSegments),
    targetPath: join(realRoot, ...segments),
  };
}

export function readRootedFile(
  root: string,
  path: string,
  limitBytes: number,
  seam?: { readonly afterOpen?: () => void },
): RootedFileResult {
  if (!Number.isSafeInteger(limitBytes) || limitBytes < 0)
    throw new RangeError(
      `Rooted file limit must be a non-negative integer, got ${String(limitBytes)}.`,
    );
  const resolved = resolveRootedTarget(root, path);
  if (resolved.kind !== "ok") return resolved;
  const { realRoot, parentSegments, parentPath, targetPath } = resolved;
  const opened = openNoFollow(targetPath, realRoot, path);
  if (opened.kind !== "fd") return opened;
  try {
    const checked = checkDescriptor(opened.fd, realRoot, path, limitBytes);
    if (checked.kind !== "ok") return checked;
    seam?.afterOpen?.();
    const rechecked = recheckOpened(
      checked.status,
      targetPath,
      parentSegments,
      parentPath,
      realRoot,
      path,
    );
    if (rechecked.kind !== "ok") return rechecked;
    const bytes = readBounded(opened.fd, path, limitBytes, checked.status.size);
    if (!(bytes instanceof Uint8Array)) return bytes;
    const { dev, ino, uid, gid, mode, size, mtimeMs } = checked.status;
    return {
      kind: "read",
      bytes,
      facts: { dev, ino, uid, gid, mode, size, mtimeMs },
    };
  } finally {
    closeSync(opened.fd);
  }
}

function verifiedByteLength(bytes: Uint8Array): number {
  const proto: unknown = Object.getPrototypeOf(Uint8Array.prototype);
  try {
    if (bytes instanceof Uint8Array) {
      const tag: unknown = Reflect.get(
        Object(proto),
        Symbol.toStringTag,
        bytes,
      );
      if (tag === "Uint8Array") {
        const length: unknown = Reflect.get(Object(proto), "byteLength", bytes);
        if (typeof length === "number") return length;
      }
    }
  } catch {
    throw new TypeError("Rooted write bytes must be a Uint8Array.");
  }
  throw new TypeError("Rooted write bytes must be a Uint8Array.");
}

type ParsedWriteOptions = {
  readonly mode: number | "keep" | undefined;
  readonly createOnly: boolean;
};

function ownProperty(object: object, key: string): unknown {
  return Object.prototype.hasOwnProperty.call(object, key)
    ? Reflect.get(object, key)
    : undefined;
}

function parseModeOption(rawMode: unknown): number | "keep" | undefined {
  if (rawMode === undefined || rawMode === "keep") return rawMode;
  if (
    typeof rawMode === "number" &&
    Number.isSafeInteger(rawMode) &&
    rawMode >= 0 &&
    rawMode <= permissionBitMask
  )
    return rawMode;
  const described =
    typeof rawMode === "number" || typeof rawMode === "string"
      ? String(rawMode)
      : typeof rawMode;
  throw new RangeError(
    `Rooted write mode must be "keep" or an integer between 0o0000 and 0o7777, got ${described}.`,
  );
}

function parseWriteOptions(
  options: RootedWriteOptions | undefined,
): ParsedWriteOptions {
  if (options === undefined) return { mode: undefined, createOnly: false };
  if (typeof options !== "object" || options === null)
    throw new TypeError("Rooted write options must be an object.");
  const mode = parseModeOption(ownProperty(options, "mode"));
  const rawCreateOnly = ownProperty(options, "createOnly");
  if (rawCreateOnly !== undefined && typeof rawCreateOnly !== "boolean")
    throw new TypeError("Rooted write createOnly option must be a boolean.");
  return { mode, createOnly: rawCreateOnly ?? false };
}

function formatOctalMode(mode: number): string {
  return `0${mode.toString(8).padStart(3, "0")}`;
}

type ExistingTarget =
  | { readonly kind: "absent" }
  | { readonly kind: "regular"; readonly mode: number }
  | RootedWriteRefusal;

function inspectExistingTarget(
  targetPath: string,
  realRoot: string,
  originalPath: string,
): ExistingTarget {
  const entry = lstatOptional(targetPath);
  if (entry === undefined) return { kind: "absent" };
  if (entry.isSymbolicLink())
    return refusal(
      originalPath,
      "symbolic-link",
      `${originalPath} is a symbolic link. Repair: replace the link with a regular file inside ${realRoot}.`,
    );
  if (!entry.isFile())
    return refusal(
      originalPath,
      "not-regular",
      `${originalPath} is not a regular file. Repair: replace it with a regular file inside ${realRoot}.`,
    );
  if (entry.nlink !== 1)
    return refusal(
      originalPath,
      "hard-link",
      `${originalPath} is a hard link (link count ${String(entry.nlink)}). Repair: replace it with a copy, or remove the other link.`,
    );
  return { kind: "regular", mode: entry.mode & permissionBitMask };
}

function checkExistingTarget(
  targetPath: string,
  realRoot: string,
  originalPath: string,
): RootedWriteRefusal | undefined {
  const inspected = inspectExistingTarget(targetPath, realRoot, originalPath);
  return inspected.kind === "refused" ? inspected : undefined;
}

const failureActions: Readonly<Record<RootedWriteErrorStep, string>> = {
  open: "open",
  chmod: "chmod",
  write: "write",
  "file-sync": "sync",
  link: "link",
  rename: "rename",
};

function writeFailure(
  path: string,
  step: RootedWriteErrorStep,
  code: string,
  temporaryRemoved = true,
): RootedWriteFailure {
  const action = failureActions[step];
  const suffix = temporaryRemoved
    ? ""
    : " Temporary file could not be confirmed removed.";
  return {
    kind: "failed",
    path,
    step,
    code,
    message: `${path} could not ${action} temporary file (${code}).${suffix}`,
  };
}

function alreadyExistsFailure(
  path: string,
  temporaryRemoved: boolean,
): RootedWriteFailure {
  const suffix = temporaryRemoved
    ? ""
    : " Temporary file could not be confirmed removed.";
  return {
    kind: "failed",
    path,
    step: "already-exists",
    code: "EEXIST",
    message: `${path} already exists (EEXIST).${suffix}`,
  };
}

function modeMismatchFailure(
  path: string,
  actualMode: number,
  expectedMode: number,
  temporaryRemoved: boolean,
): RootedWriteFailure {
  const suffix = temporaryRemoved
    ? ""
    : " Temporary file could not be confirmed removed.";
  return {
    kind: "failed",
    path,
    step: "chmod",
    code: "MODE_MISMATCH",
    message: `${path} temporary file mode ${formatOctalMode(actualMode)} did not match expected mode ${formatOctalMode(expectedMode)}.${suffix}`,
  };
}

function verifyModeBeforePublish(
  fd: number,
  state: DescriptorState,
  target: WriteTarget,
  tempStatus: OpenedStats,
  targetMode: number | undefined,
  ops: Pick<WriteOps, "fchmod" | "close">,
): { readonly kind: "ok" } | RootedWriteFailure {
  if (targetMode === undefined) return { kind: "ok" };
  // Platform: write by a non-root owner clears S_ISUID and S_ISGID on Linux (verified) and Darwin.
  ops.fchmod(fd, targetMode);
  const actualMode = fstatSync(fd).mode & permissionBitMask;
  if (actualMode === targetMode) return { kind: "ok" };
  const removed = cleanupTemporary(fd, state, ops.close, target, tempStatus);
  return modeMismatchFailure(
    target.originalPath,
    actualMode,
    targetMode,
    removed,
  );
}

function applyAndSyncModeBeforePublish(
  fd: number,
  state: DescriptorState,
  target: WriteTarget,
  tempStatus: OpenedStats,
  targetMode: number | undefined,
  ops: Pick<WriteOps, "fchmod" | "sync" | "close">,
  setStep: (step: Exclude<RootedWriteErrorStep, "open">) => void,
): { readonly kind: "ok" } | RootedWriteFailure {
  if (targetMode === undefined) return { kind: "ok" };
  setStep("chmod");
  const verifiedMode = verifyModeBeforePublish(
    fd,
    state,
    target,
    tempStatus,
    targetMode,
    ops,
  );
  if (verifiedMode.kind !== "ok") return verifiedMode;
  setStep("file-sync");
  ops.sync(fd);
  return { kind: "ok" };
}

function removeTemporary(
  target: WriteTarget,
  tempStatus?: OpenedStats,
): boolean {
  try {
    const parent = recheckParent(
      target.parentSegments,
      target.parentPath,
      target.realRoot,
      target.originalPath,
      target.parentIdentity,
    );
    if (parent.kind !== "ok") return false;
    const entry = lstatOptional(target.tempPath);
    if (entry === undefined) return true;
    if (entry.isSymbolicLink() || !entry.isFile()) return false;
    if (
      tempStatus !== undefined &&
      (entry.dev !== tempStatus.dev || entry.ino !== tempStatus.ino)
    )
      return false;
    unlinkSync(target.tempPath);
    return lstatOptional(target.tempPath) === undefined;
  } catch {
    return false;
  }
}

function bytesEqual(
  actual: Uint8Array,
  expected: Uint8Array,
  length: number,
): boolean {
  if (actual.byteLength !== length) return false;
  for (let index = 0; index < length; index += 1)
    if (actual[index] !== expected[index]) return false;
  return true;
}

type WriteTarget = {
  readonly realRoot: string;
  readonly parentSegments: readonly string[];
  readonly parentPath: string;
  readonly parentIdentity: FileIdentity;
  readonly targetPath: string;
  readonly tempPath: string;
  readonly originalPath: string;
};

function folderSyncFailure(path: string, code: string): FolderSyncUnconfirmed {
  return {
    kind: "unconfirmed",
    path,
    step: "folder-sync",
    code,
    message: `${path} was renamed, but syncing its parent folder failed (${code}).`,
  };
}

type WriteSeam = Parameters<typeof writeRootedFile>[4];

type WriteOps = Required<
  Pick<
    NonNullable<WriteSeam>,
    | "open"
    | "fchmod"
    | "write"
    | "sync"
    | "close"
    | "rename"
    | "link"
    | "unlink"
  >
>;

type DescriptorState = {
  closed: boolean;
};

function closeOnce(
  fd: number,
  state: DescriptorState,
  close: (fd: number) => void,
): void {
  if (state.closed) return;
  state.closed = true;
  close(fd);
}

function cleanupTemporary(
  fd: number,
  state: DescriptorState,
  close: (fd: number) => void,
  target: WriteTarget,
  tempStatus?: OpenedStats,
): boolean {
  const removed = removeTemporary(target, tempStatus);
  try {
    closeOnce(fd, state, close);
  } catch {
    return removed;
  }
  return removed;
}

function recheckWriteState(
  tempStatus: OpenedStats,
  target: WriteTarget,
): { readonly kind: "ok" } | RootedWriteRefusal {
  const {
    realRoot,
    parentSegments,
    parentPath,
    parentIdentity,
    targetPath,
    tempPath,
    originalPath,
  } = target;
  const rechecked = recheckOpened(
    tempStatus,
    tempPath,
    parentSegments,
    parentPath,
    realRoot,
    originalPath,
    parentIdentity,
  );
  if (rechecked.kind === "missing")
    return changedAfterOpenRefusal(originalPath);
  if (rechecked.kind !== "ok") return rechecked;
  const tempCheck = checkExistingTarget(tempPath, realRoot, originalPath);
  if (tempCheck !== undefined) return tempCheck;
  const targetCheck = checkExistingTarget(targetPath, realRoot, originalPath);
  if (targetCheck !== undefined) return targetCheck;
  return { kind: "ok" };
}

function writeAll(
  fd: number,
  bytes: Uint8Array,
  length: number,
  originalPath: string,
  write: (
    fd: number,
    bytes: Uint8Array,
    offset: number,
    length: number,
  ) => number,
): void {
  let offset = 0;
  while (offset < length) {
    const written = write(fd, bytes, offset, length - offset);
    if (written === 0)
      throw new Error(`Short write to temporary file for ${originalPath}.`);
    offset += written;
  }
}

function openCheckedTemporary(
  target: WriteTarget,
  targetMode: number | undefined,
  open: (path: string, flags: number, mode?: number) => number,
  close: (fd: number) => void,
):
  | {
      readonly kind: "ok";
      readonly fd: number;
      readonly state: DescriptorState;
      readonly tempStatus: OpenedStats;
    }
  | RootedWriteRefusal
  | RootedWriteFailure {
  let fd: number;
  try {
    const flags =
      constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW;
    fd =
      targetMode === undefined
        ? open(target.tempPath, flags)
        : open(target.tempPath, flags, targetMode & 0o600);
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined)
      return writeFailure(target.originalPath, "open", code);
    throw error;
  }
  const state: DescriptorState = { closed: false };
  let tempStatus: OpenedStats | undefined;
  try {
    tempStatus = fstatSync(fd);
    const rechecked = recheckWriteState(tempStatus, target);
    if (rechecked.kind !== "ok") {
      cleanupTemporary(fd, state, close, target, tempStatus);
      return rechecked;
    }
    return { kind: "ok", fd, state, tempStatus };
  } catch (error) {
    const removed = cleanupTemporary(fd, state, close, target, tempStatus);
    const code = errorCode(error);
    if (code !== undefined)
      return writeFailure(target.originalPath, "open", code, removed);
    throw error;
  }
}

function unlinkTempAfterLink(
  target: WriteTarget,
  tempStatus: OpenedStats,
  unlink: (path: string) => void,
): { readonly kind: "ok" } | UnlinkTempUnconfirmed {
  const parent = recheckParent(
    target.parentSegments,
    target.parentPath,
    target.realRoot,
    target.originalPath,
    target.parentIdentity,
  );
  if (parent.kind !== "ok")
    return {
      kind: "unconfirmed",
      path: target.originalPath,
      step: "unlink-temp",
      message: `${target.originalPath} was linked, but its parent folder changed before removing the temporary file.`,
    };
  const entry = lstatOptional(target.tempPath);
  if (entry === undefined) return { kind: "ok" };
  if (
    entry.isSymbolicLink() ||
    !entry.isFile() ||
    entry.dev !== tempStatus.dev ||
    entry.ino !== tempStatus.ino
  )
    return {
      kind: "unconfirmed",
      path: target.originalPath,
      step: "unlink-temp",
      message: `${target.originalPath} was linked, but its temporary file changed before removal.`,
    };
  try {
    unlink(target.tempPath);
    return { kind: "ok" };
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined)
      return {
        kind: "unconfirmed",
        path: target.originalPath,
        step: "unlink-temp",
        code,
        message: `${target.originalPath} was linked, but removing its temporary file failed (${code}).`,
      };
    throw error;
  }
}

function syncParentFolder(
  target: WriteTarget,
  syncFolder: (fd: number) => void,
): { readonly kind: "ok" } | FolderSyncUnconfirmed {
  const directoryFlag = constants.O_DIRECTORY ?? 0;
  let folderFd: number;
  try {
    folderFd = openSync(
      target.parentPath,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        directoryFlag,
    );
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined) return folderSyncFailure(target.originalPath, code);
    throw error;
  }
  try {
    const stats = fstatSync(folderFd);
    if (
      !stats.isDirectory() ||
      stats.dev !== target.parentIdentity.dev ||
      stats.ino !== target.parentIdentity.ino
    )
      return {
        kind: "unconfirmed",
        path: target.originalPath,
        step: "folder-sync",
        message: `${target.originalPath} was renamed, but its parent folder changed before folder sync.`,
      };
    syncFolder(folderFd);
    return { kind: "ok" };
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined) return folderSyncFailure(target.originalPath, code);
    throw error;
  } finally {
    closeSync(folderFd);
  }
}

const defaultWriteOps: WriteOps = {
  open: openSync,
  fchmod: fchmodSync,
  write: writeSync,
  sync: fsyncSync,
  close: closeSync,
  rename: renameSync,
  link: linkSync,
  unlink: unlinkSync,
};

function pickWriteOp<T>(override: T | undefined, fallback: T): T {
  return override ?? fallback;
}

function resolveWriteOps(seam?: WriteSeam): WriteOps {
  return {
    open: pickWriteOp(seam?.open, defaultWriteOps.open),
    fchmod: pickWriteOp(seam?.fchmod, defaultWriteOps.fchmod),
    write: pickWriteOp(seam?.write, defaultWriteOps.write),
    sync: pickWriteOp(seam?.sync, defaultWriteOps.sync),
    close: pickWriteOp(seam?.close, defaultWriteOps.close),
    rename: pickWriteOp(seam?.rename, defaultWriteOps.rename),
    link: pickWriteOp(seam?.link, defaultWriteOps.link),
    unlink: pickWriteOp(seam?.unlink, defaultWriteOps.unlink),
  };
}

function finishCreateOnlyUnlink(
  fd: number,
  state: DescriptorState,
  close: (fd: number) => void,
  target: WriteTarget,
  tempStatus: OpenedStats,
  unlink: (path: string) => void,
): { readonly kind: "ok" } | UnlinkTempUnconfirmed {
  let unlinked: { readonly kind: "ok" } | UnlinkTempUnconfirmed;
  try {
    unlinked = unlinkTempAfterLink(target, tempStatus, unlink);
  } catch (error) {
    try {
      closeOnce(fd, state, close);
    } catch {
      throw error;
    }
    throw error;
  }
  if (unlinked.kind !== "ok") {
    try {
      closeOnce(fd, state, close);
    } catch {
      return unlinked;
    }
    return unlinked;
  }
  return { kind: "ok" };
}

function classifyWriteError(
  originalPath: string,
  step: Exclude<RootedWriteErrorStep, "open"> | undefined,
  removed: boolean,
  error: unknown,
): RootedWriteFailure {
  const code = errorCode(error);
  if (step === "link" && code === "EEXIST")
    return alreadyExistsFailure(originalPath, removed);
  if (step !== undefined && code !== undefined)
    return writeFailure(originalPath, step, code, removed);
  throw error;
}

function writeAndRename(
  target: WriteTarget,
  bytes: Uint8Array,
  length: number,
  targetMode: number | undefined,
  createOnly: boolean,
  seam?: WriteSeam,
):
  | { readonly kind: "ok" }
  | RootedWriteRefusal
  | RootedWriteFailure
  | UnlinkTempUnconfirmed {
  const { tempPath, targetPath, originalPath } = target;
  const ops = resolveWriteOps(seam);
  seam?.beforeCreate?.(tempPath);
  const opened = openCheckedTemporary(target, targetMode, ops.open, ops.close);
  if (opened.kind !== "ok") return opened;
  const { fd, state, tempStatus } = opened;
  let step: Exclude<RootedWriteErrorStep, "open"> | undefined;
  try {
    if (targetMode !== undefined) {
      step = "chmod";
      ops.fchmod(fd, targetMode);
    }
    step = "write";
    writeAll(fd, bytes, length, originalPath, ops.write);
    step = "file-sync";
    ops.sync(fd);
    const verifiedMode = applyAndSyncModeBeforePublish(
      fd,
      state,
      target,
      tempStatus,
      targetMode,
      ops,
      (nextStep) => {
        step = nextStep;
      },
    );
    if (verifiedMode.kind !== "ok") return verifiedMode;
    step = undefined;
    seam?.beforeRename?.(tempPath);
    const rechecked = recheckWriteState(tempStatus, target);
    if (rechecked.kind !== "ok") {
      cleanupTemporary(fd, state, ops.close, target, tempStatus);
      return rechecked;
    }
    if (createOnly) {
      step = "link";
      ops.link(tempPath, targetPath);
    } else {
      step = "rename";
      ops.rename(tempPath, targetPath);
    }
  } catch (error) {
    const removed = cleanupTemporary(fd, state, ops.close, target, tempStatus);
    return classifyWriteError(originalPath, step, removed, error);
  }
  if (createOnly) {
    const unlinked = finishCreateOnlyUnlink(
      fd,
      state,
      ops.close,
      target,
      tempStatus,
      ops.unlink,
    );
    if (unlinked.kind !== "ok") return unlinked;
  }
  closeOnce(fd, state, ops.close);
  return { kind: "ok" };
}

export function writeRootedFile(
  root: string,
  path: string,
  bytes: Uint8Array,
  options?: RootedWriteOptions,
  seam?: {
    readonly beforeCreate?: (tempPath: string) => void;
    readonly open?: (path: string, flags: number, mode?: number) => number;
    readonly fchmod?: (fd: number, mode: number) => void;
    readonly write?: (
      fd: number,
      bytes: Uint8Array,
      offset: number,
      length: number,
    ) => number;
    readonly sync?: (fd: number) => void;
    readonly close?: (fd: number) => void;
    readonly beforeRename?: (tempPath: string) => void;
    readonly rename?: (from: string, to: string) => void;
    readonly link?: (from: string, to: string) => void;
    readonly unlink?: (path: string) => void;
    readonly afterRename?: () => void;
    readonly syncFolder?: (fd: number) => void;
  },
): RootedWriteResult {
  const length = verifiedByteLength(bytes);
  const parsed = parseWriteOptions(options);
  const resolved = resolveRootedTarget(root, path);
  if (resolved.kind !== "ok") return resolved;
  const { realRoot, parentSegments, parentPath, targetPath } = resolved;
  const parentEntry = lstatSync(parentPath);
  const existing = inspectExistingTarget(targetPath, realRoot, path);
  if (existing.kind === "refused") return existing;
  const targetMode =
    parsed.mode === "keep"
      ? existing.kind === "regular"
        ? existing.mode
        : undefined
      : parsed.mode;
  const tempPath = join(
    parentPath,
    `.${basename(targetPath)}.tmp-${String(process.pid)}-${crypto.randomUUID()}`,
  );
  const target: WriteTarget = {
    realRoot,
    parentSegments,
    parentPath,
    parentIdentity: { dev: parentEntry.dev, ino: parentEntry.ino },
    targetPath,
    tempPath,
    originalPath: path,
  };
  const renamed = writeAndRename(
    target,
    bytes,
    length,
    targetMode,
    parsed.createOnly,
    seam,
  );
  if (renamed.kind !== "ok") return renamed;
  seam?.afterRename?.();
  const synced = syncParentFolder(target, seam?.syncFolder ?? fsyncSync);
  if (synced.kind !== "ok") return synced;
  let readBack: RootedFileResult;
  try {
    readBack = readRootedFile(root, path, length);
  } catch (error) {
    const code = errorCode(error);
    if (code !== undefined)
      return {
        kind: "unconfirmed",
        path,
        step: "read-back",
        message: `${path} was published, but read-back failed (${code}).`,
      };
    throw error;
  }
  if (readBack.kind !== "read" || !bytesEqual(readBack.bytes, bytes, length))
    return {
      kind: "unconfirmed",
      path,
      step: "read-back",
      message: `${path} was renamed, but read-back did not match the written bytes.`,
    };
  if (
    targetMode !== undefined &&
    (readBack.facts.mode & permissionBitMask) !== targetMode
  )
    return {
      kind: "unconfirmed",
      path,
      step: "read-back",
      message: `${path} was published, but read-back mode ${formatOctalMode(readBack.facts.mode & permissionBitMask)} did not match expected mode ${formatOctalMode(targetMode)}.`,
    };
  return { kind: "written", facts: readBack.facts };
}
