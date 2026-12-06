import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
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
      readonly kind: "unconfirmed";
      readonly path: string;
      readonly message: string;
    };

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

function checkExistingTarget(
  targetPath: string,
  realRoot: string,
  originalPath: string,
): RootedWriteRefusal | undefined {
  const entry = lstatOptional(targetPath);
  if (entry === undefined) return undefined;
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
  return undefined;
}

function removeTemporary(target: WriteTarget, tempStatus?: OpenedStats): void {
  try {
    const parent = recheckParent(
      target.parentSegments,
      target.parentPath,
      target.realRoot,
      target.originalPath,
      target.parentIdentity,
    );
    if (parent.kind !== "ok") return;
    const entry = lstatOptional(target.tempPath);
    if (entry === undefined || entry.isSymbolicLink() || !entry.isFile())
      return;
    if (
      tempStatus !== undefined &&
      (entry.dev !== tempStatus.dev || entry.ino !== tempStatus.ino)
    )
      return;
    unlinkSync(target.tempPath);
  } catch {
    return;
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

type WriteSeam = {
  readonly beforeCreate?: (tempPath: string) => void;
  readonly write?: (
    fd: number,
    bytes: Uint8Array,
    offset: number,
    length: number,
  ) => number;
  readonly sync?: (fd: number) => void;
  readonly close?: (fd: number) => void;
  readonly beforeRename?: (tempPath: string) => void;
  readonly afterRename?: () => void;
};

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
): void {
  removeTemporary(target, tempStatus);
  try {
    closeOnce(fd, state, close);
  } catch {
    return;
  }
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
  close: (fd: number) => void,
):
  | {
      readonly kind: "ok";
      readonly fd: number;
      readonly state: DescriptorState;
      readonly tempStatus: OpenedStats;
    }
  | RootedWriteRefusal {
  const fd = openSync(
    target.tempPath,
    constants.O_CREAT |
      constants.O_EXCL |
      constants.O_WRONLY |
      constants.O_NOFOLLOW,
  );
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
    cleanupTemporary(fd, state, close, target, tempStatus);
    throw error;
  }
}

function writeAndRename(
  target: WriteTarget,
  bytes: Uint8Array,
  length: number,
  seam?: WriteSeam,
): { readonly kind: "ok" } | RootedWriteRefusal {
  const { tempPath, targetPath, originalPath } = target;
  const write = seam?.write ?? writeSync;
  const sync = seam?.sync ?? fsyncSync;
  const close = seam?.close ?? closeSync;
  seam?.beforeCreate?.(tempPath);
  const opened = openCheckedTemporary(target, close);
  if (opened.kind !== "ok") return opened;
  const { fd, state, tempStatus } = opened;
  try {
    writeAll(fd, bytes, length, originalPath, write);
    sync(fd);
    seam?.beforeRename?.(tempPath);
    const rechecked = recheckWriteState(tempStatus, target);
    if (rechecked.kind !== "ok") {
      cleanupTemporary(fd, state, close, target, tempStatus);
      return rechecked;
    }
    renameSync(tempPath, targetPath);
  } catch (error) {
    cleanupTemporary(fd, state, close, target, tempStatus);
    throw error;
  }
  closeOnce(fd, state, close);
  return { kind: "ok" };
}

export function writeRootedFile(
  root: string,
  path: string,
  bytes: Uint8Array,
  seam?: {
    readonly beforeCreate?: (tempPath: string) => void;
    readonly write?: (
      fd: number,
      bytes: Uint8Array,
      offset: number,
      length: number,
    ) => number;
    readonly sync?: (fd: number) => void;
    readonly close?: (fd: number) => void;
    readonly beforeRename?: (tempPath: string) => void;
    readonly afterRename?: () => void;
  },
): RootedWriteResult {
  const length = verifiedByteLength(bytes);
  const resolved = resolveRootedTarget(root, path);
  if (resolved.kind !== "ok") return resolved;
  const { realRoot, parentSegments, parentPath, targetPath } = resolved;
  const parentEntry = lstatSync(parentPath);
  const existing = checkExistingTarget(targetPath, realRoot, path);
  if (existing !== undefined) return existing;
  const tempPath = join(
    parentPath,
    `.${basename(targetPath)}.tmp-${String(process.pid)}-${crypto.randomUUID()}`,
  );
  const renamed = writeAndRename(
    {
      realRoot,
      parentSegments,
      parentPath,
      parentIdentity: { dev: parentEntry.dev, ino: parentEntry.ino },
      targetPath,
      tempPath,
      originalPath: path,
    },
    bytes,
    length,
    seam,
  );
  if (renamed.kind !== "ok") return renamed;
  seam?.afterRename?.();
  const readBack = readRootedFile(root, path, length);
  if (readBack.kind !== "read" || !bytesEqual(readBack.bytes, bytes, length))
    return {
      kind: "unconfirmed",
      path,
      message: `${path} was renamed, but read-back did not match the written bytes.`,
    };
  return { kind: "written", facts: readBack.facts };
}
