import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  readlinkSync,
  readSync,
  realpathSync,
  renameSync,
  rmSync,
  statfsSync,
  statSync,
  writeSync,
} from "node:fs";
import type { Dirent, Stats } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { errorCode } from "../../shared/error-code.ts";
import { readDarwinStatfs } from "./darwin-system.ts";
import {
  checkParentStep,
  isPrivateDirectory,
  lstatOptional,
  makeRefusal,
  notFolderRootRefusal,
  notPrivateAncestorRefusal,
  notPrivateRootRefusal,
  notRegularFileRefusal,
  outsideRootRefusal,
  rootChangedRefusal,
  stripTrailingSlashes,
  symbolicLinkRefusal,
  walkRootedAncestors,
} from "../../shared/rooted-ancestors.ts";
import type {
  AncestorPolicy,
  RootIdentity,
  SharedRefusal,
  SharedRefusalReason,
} from "../../shared/rooted-ancestors.ts";

export type StorePath = string;

export type StoreRefusalReason = SharedRefusalReason | "changed-after-open";

export type StoreRefusal = SharedRefusal<StoreRefusalReason>;

function changedAfterOpenRefusal(
  path: StorePath,
): SharedRefusal<"changed-after-open"> {
  return makeRefusal(
    path,
    "changed-after-open",
    `${path} changed between open and verification. Repair: retry once nothing is replacing the path.`,
  );
}

export type StoreFileFacts = {
  readonly dev: number;
  readonly ino: number;
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
  readonly size: number;
  readonly mtimeMs: number;
};

export type StoreFolderFacts = {
  readonly dev: number;
  readonly ino: number;
  readonly uid: number;
  readonly mode: number;
};

export type StoreEntry = {
  readonly name: string;
  readonly kind: "directory" | "file" | "symbolic-link" | "other";
};

export type OpenedStoreFile = {
  readonly fd: number;
  readonly facts: StoreFileFacts;
  readonly readAll: () => Uint8Array;
  readonly writeAll: (bytes: Uint8Array) => void;
  readonly sync: () => void;
  readonly close: () => void;
};

export type OpenWriteOptions =
  | { readonly mode: "create-exclusive" }
  | { readonly mode: "append" }
  | {
      readonly mode: "lock";
      readonly create: boolean;
      readonly extraFlags?: number;
    };

export type StoreReadResult =
  | {
      readonly kind: "read";
      readonly bytes: Uint8Array;
      readonly facts: StoreFileFacts;
    }
  | { readonly kind: "missing" }
  | StoreRefusal;

export type StoreWriteOpenResult =
  | { readonly kind: "opened"; readonly handle: OpenedStoreFile }
  | { readonly kind: "missing" }
  | { readonly kind: "exists" }
  | { readonly kind: "busy" }
  | StoreRefusal;

export type StoreRenameResult =
  | { readonly kind: "ok" }
  | { readonly kind: "missing" }
  | { readonly kind: "exists" }
  | StoreRefusal;

export type StoreLinkResult =
  | { readonly kind: "ok" }
  | { readonly kind: "missing" }
  | { readonly kind: "exists" }
  | StoreRefusal;

export type StoreRemoveResult =
  | { readonly kind: "ok" }
  | { readonly kind: "missing" }
  | StoreRefusal;

export type StoreFolderResult =
  | { readonly kind: "created" | "exists" }
  | StoreRefusal;

export type StoreListResult =
  | { readonly kind: "listed"; readonly entries: readonly StoreEntry[] }
  | { readonly kind: "missing" }
  | StoreRefusal;

export type StoreInspectFolderResult =
  | { readonly kind: "directory"; readonly facts: StoreFolderFacts }
  | { readonly kind: "missing" }
  | StoreRefusal;

export type StoreSyncResult =
  | { readonly kind: "ok" }
  | { readonly kind: "missing" }
  | StoreRefusal;

export type StoreFilesystemTypeResult =
  | { readonly kind: "ok"; readonly type: number; readonly name?: never }
  | { readonly kind: "ok"; readonly type: number; readonly name: string }
  | StoreRefusal;

export type RootedStore = {
  readonly openRead: (path: StorePath) => StoreReadResult;
  readonly openWrite: (
    path: StorePath,
    options: OpenWriteOptions,
  ) => StoreWriteOpenResult;
  readonly rename: (
    from: StorePath,
    to: StorePath,
    options?: { readonly overwrite?: boolean },
  ) => StoreRenameResult;
  readonly link: (from: StorePath, to: StorePath) => StoreLinkResult;
  readonly remove: (
    path: StorePath,
    options?: { readonly recursive?: boolean },
  ) => StoreRemoveResult;
  readonly makeFolder: (path: StorePath) => StoreFolderResult;
  readonly list: (path: StorePath) => StoreListResult;
  readonly inspectFolder: (path: StorePath) => StoreInspectFolderResult;
  readonly syncFolder: (path: StorePath) => StoreSyncResult;
  readonly filesystemType: () => StoreFilesystemTypeResult;
};

export type RootedStoreResult =
  | { readonly kind: "opened"; readonly store: RootedStore }
  | { readonly kind: "missing" }
  | StoreRefusal;

export type HostPathIdentity = {
  readonly dev: bigint;
  readonly ino: bigint;
};

export type HostPathInspection =
  | {
      readonly kind: "existing";
      readonly realPath: string;
      readonly self: HostPathIdentity;
      readonly parent: HostPathIdentity;
    }
  | { readonly kind: "link"; readonly target: string }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" };

type ResolvedTarget = {
  readonly kind: "ok";
  readonly segments: readonly string[];
  readonly parentSegments: readonly string[];
  readonly realTarget: string;
};

function toFileFacts(stats: Stats): StoreFileFacts {
  return {
    dev: stats.dev,
    ino: stats.ino,
    uid: stats.uid,
    gid: stats.gid,
    mode: stats.mode,
    size: stats.size,
    mtimeMs: stats.mtimeMs,
  };
}

function toFolderFacts(stats: Stats): StoreFolderFacts {
  return {
    dev: stats.dev,
    ino: stats.ino,
    uid: stats.uid,
    mode: stats.mode,
  };
}

function validateStorePath(
  realRoot: string,
  path: StorePath,
  allowRoot: boolean,
): ResolvedTarget | StoreRefusal {
  const parentStep = checkParentStep(path);
  if (parentStep !== undefined) return parentStep;
  if (path.includes("\0") || path.includes("\\"))
    return outsideRootRefusal(path, realRoot);
  if (path === "") {
    if (!allowRoot) return outsideRootRefusal(path, realRoot);
    return {
      kind: "ok",
      segments: [],
      parentSegments: [],
      realTarget: realRoot,
    };
  }
  const segments = path.split("/");
  if (segments.some((segment) => segment === "" || segment === "."))
    return outsideRootRefusal(path, realRoot);
  return {
    kind: "ok",
    segments,
    parentSegments: segments.slice(0, -1),
    realTarget: join(realRoot, ...segments),
  };
}

function resolveWithAncestors(
  realRoot: string,
  policy: AncestorPolicy,
  path: StorePath,
  allowRoot: boolean,
): ResolvedTarget | { readonly kind: "missing" } | StoreRefusal {
  const validated = validateStorePath(realRoot, path, allowRoot);
  if (validated.kind !== "ok") return validated;
  const walked = walkRootedAncestors(
    realRoot,
    validated.parentSegments,
    path,
    policy,
  );
  if (walked.kind !== "ok") return walked;
  return validated;
}

function checkPrivateFolderStats(
  stats: Stats,
  path: StorePath,
  realTarget: string,
  realRoot: string,
): StoreRefusal | undefined {
  if (stats.isSymbolicLink()) return symbolicLinkRefusal(path, realRoot);
  if (!stats.isDirectory()) return notRegularFileRefusal(path, realRoot);
  if (!isPrivateDirectory(stats))
    return realTarget === realRoot
      ? notPrivateRootRefusal(realRoot)
      : notPrivateAncestorRefusal(path, realTarget);
  return undefined;
}

function recheckTargetIdentity(
  realRoot: string,
  policy: AncestorPolicy,
  target: ResolvedTarget,
  path: StorePath,
  expected: RootIdentity,
): StoreRefusal | undefined {
  const walked = walkRootedAncestors(
    realRoot,
    target.parentSegments,
    path,
    policy,
  );
  if (walked.kind === "missing") return changedAfterOpenRefusal(path);
  if (walked.kind === "refused") return walked;
  const entry = lstatOptional(target.realTarget);
  if (entry === undefined) return changedAfterOpenRefusal(path);
  if (entry.isSymbolicLink()) return symbolicLinkRefusal(path, realRoot);
  if (entry.dev !== expected.dev || entry.ino !== expected.ino)
    return changedAfterOpenRefusal(path);
  return undefined;
}

function resolvePrivateFolder(
  realRoot: string,
  policy: AncestorPolicy,
  path: StorePath,
):
  | {
      readonly kind: "ok";
      readonly target: ResolvedTarget;
      readonly stats: Stats;
    }
  | { readonly kind: "missing" }
  | StoreRefusal {
  const target = resolveWithAncestors(realRoot, policy, path, true);
  if (target.kind !== "ok") return target;
  const stats = lstatOptional(target.realTarget);
  if (stats === undefined) return { kind: "missing" };
  const problem = checkPrivateFolderStats(
    stats,
    path,
    target.realTarget,
    realRoot,
  );
  if (problem !== undefined) return problem;
  return { kind: "ok", target, stats };
}

function verifyOpenedFile(
  fd: number,
  realRoot: string,
  policy: AncestorPolicy,
  target: ResolvedTarget,
  path: StorePath,
): { readonly kind: "ok"; readonly facts: StoreFileFacts } | StoreRefusal {
  const opened = fstatSync(fd);
  if (!opened.isFile()) return notRegularFileRefusal(path, realRoot);
  const problem = recheckTargetIdentity(realRoot, policy, target, path, opened);
  if (problem !== undefined) return problem;
  return { kind: "ok", facts: toFileFacts(opened) };
}

function mapOpenError(
  error: unknown,
  realRoot: string,
  policy: AncestorPolicy,
  target: ResolvedTarget,
  path: StorePath,
):
  | { readonly kind: "missing" }
  | { readonly kind: "exists" }
  | { readonly kind: "busy" }
  | StoreRefusal
  | undefined {
  const code = errorCode(error);
  if (code === "ENOENT") {
    const walked = walkRootedAncestors(
      realRoot,
      target.parentSegments,
      path,
      policy,
    );
    if (walked.kind === "refused") return walked;
    return { kind: "missing" };
  }
  if (code === "EEXIST") return { kind: "exists" };
  if (code === "EAGAIN" || code === "EWOULDBLOCK") return { kind: "busy" };
  if (code === "ELOOP" || code === "EMLINK")
    return symbolicLinkRefusal(path, realRoot);
  if (code === "EISDIR") return notRegularFileRefusal(path, realRoot);
  return undefined;
}

function writeFlags(options: OpenWriteOptions): number {
  const base = constants.O_NOFOLLOW | constants.O_NONBLOCK;
  if (options.mode === "create-exclusive")
    return base | constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL;
  if (options.mode === "append")
    return base | constants.O_RDWR | constants.O_APPEND;
  return (
    base |
    constants.O_RDWR |
    (options.create ? constants.O_CREAT : 0) |
    (options.extraFlags ?? 0)
  );
}

function createOpenedHandle(
  fd: number,
  facts: StoreFileFacts,
): OpenedStoreFile {
  let closed = false;
  return {
    fd,
    facts,
    readAll() {
      const size = fstatSync(fd).size;
      const bytes = new Uint8Array(size);
      let read = 0;
      while (read < size) {
        const count = readSync(fd, bytes, read, size - read, read);
        if (count === 0) break;
        read += count;
      }
      return bytes.subarray(0, read);
    },
    writeAll(bytes) {
      let offset = 0;
      while (offset < bytes.byteLength) offset += writeSync(fd, bytes, offset);
    },
    sync() {
      fsyncSync(fd);
    },
    close() {
      if (closed) return;
      closed = true;
      closeSync(fd);
    },
  };
}

function classifyEntry(entry: Dirent): StoreEntry {
  if (entry.isSymbolicLink())
    return { name: entry.name, kind: "symbolic-link" };
  if (entry.isDirectory()) return { name: entry.name, kind: "directory" };
  if (entry.isFile()) return { name: entry.name, kind: "file" };
  return { name: entry.name, kind: "other" };
}

function byCodeUnit(left: StoreEntry, right: StoreEntry): number {
  if (left.name === right.name) return 0;
  return left.name < right.name ? -1 : 1;
}

function resolveEndpoints(
  realRoot: string,
  policy: AncestorPolicy,
  from: StorePath,
  to: StorePath,
):
  | {
      readonly kind: "ok";
      readonly fromTarget: ResolvedTarget;
      readonly toTarget: ResolvedTarget;
    }
  | { readonly kind: "missing" }
  | StoreRefusal {
  const fromTarget = resolveWithAncestors(realRoot, policy, from, false);
  if (fromTarget.kind !== "ok") return fromTarget;
  const toTarget = resolveWithAncestors(realRoot, policy, to, false);
  if (toTarget.kind !== "ok") return toTarget;
  return { kind: "ok", fromTarget, toTarget };
}

function checkExistingSource(
  realRoot: string,
  from: StorePath,
  fromTarget: ResolvedTarget,
  allowDirectory: boolean,
): { readonly kind: "ok" } | { readonly kind: "missing" } | StoreRefusal {
  const source = lstatOptional(fromTarget.realTarget);
  if (source === undefined) return { kind: "missing" };
  if (source.isSymbolicLink()) return symbolicLinkRefusal(from, realRoot);
  if (allowDirectory && source.isDirectory()) {
    return isPrivateDirectory(source)
      ? { kind: "ok" }
      : notPrivateAncestorRefusal(from, fromTarget.realTarget);
  }
  return source.isFile()
    ? { kind: "ok" }
    : notRegularFileRefusal(from, realRoot);
}

function checkRenameEndpoints(
  realRoot: string,
  from: StorePath,
  fromTarget: ResolvedTarget,
  to: StorePath,
  toTarget: ResolvedTarget,
  overwrite: boolean,
):
  | { readonly kind: "ok" }
  | { readonly kind: "missing" }
  | { readonly kind: "exists" }
  | StoreRefusal {
  const source = checkExistingSource(realRoot, from, fromTarget, true);
  if (source.kind !== "ok") return source;
  const destination = lstatOptional(toTarget.realTarget);
  if (destination !== undefined) {
    if (destination.isSymbolicLink()) return symbolicLinkRefusal(to, realRoot);
    if (!overwrite) return { kind: "exists" };
  }
  return { kind: "ok" };
}

function checkLinkEndpoints(
  realRoot: string,
  from: StorePath,
  fromTarget: ResolvedTarget,
  to: StorePath,
  toTarget: ResolvedTarget,
):
  | { readonly kind: "ok" }
  | { readonly kind: "missing" }
  | { readonly kind: "exists" }
  | StoreRefusal {
  const source = checkExistingSource(realRoot, from, fromTarget, false);
  if (source.kind !== "ok") return source;
  const destination = lstatOptional(toTarget.realTarget);
  if (destination !== undefined) {
    if (destination.isSymbolicLink()) return symbolicLinkRefusal(to, realRoot);
    if (!destination.isFile()) return notRegularFileRefusal(to, realRoot);
    return { kind: "exists" };
  }
  return { kind: "ok" };
}

function openFolderDescriptor(
  realTarget: string,
  path: StorePath,
  realRoot: string,
):
  | { readonly kind: "fd"; readonly fd: number }
  | { readonly kind: "missing" }
  | StoreRefusal {
  const directoryFlag = constants.O_DIRECTORY ?? 0;
  try {
    const fd = openSync(
      realTarget,
      constants.O_RDONLY |
        constants.O_NOFOLLOW |
        constants.O_NONBLOCK |
        directoryFlag,
    );
    return { kind: "fd", fd };
  } catch (error) {
    const code = errorCode(error);
    if (code === "ENOENT") return { kind: "missing" };
    if (code === "ELOOP" || code === "EMLINK")
      return symbolicLinkRefusal(path, realRoot);
    if (code === "ENOTDIR") return notRegularFileRefusal(path, realRoot);
    throw error;
  }
}

function createStoreInstance(
  realRoot: string,
  rootIdentity: RootIdentity,
): RootedStore {
  const policy: AncestorPolicy = {
    requirePrivate: true,
    expectedRoot: rootIdentity,
  };

  function openRead(path: StorePath): StoreReadResult {
    const target = resolveWithAncestors(realRoot, policy, path, false);
    if (target.kind !== "ok") return target;
    let fd: number;
    try {
      fd = openSync(
        target.realTarget,
        constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      );
    } catch (error) {
      const mapped = mapOpenError(error, realRoot, policy, target, path);
      if (
        mapped !== undefined &&
        mapped.kind !== "exists" &&
        mapped.kind !== "busy"
      )
        return mapped;
      throw error;
    }
    try {
      const verified = verifyOpenedFile(fd, realRoot, policy, target, path);
      if (verified.kind !== "ok") return verified;
      return {
        kind: "read",
        bytes: new Uint8Array(readFileSync(fd)),
        facts: verified.facts,
      };
    } finally {
      closeSync(fd);
    }
  }

  function openWrite(
    path: StorePath,
    options: OpenWriteOptions,
  ): StoreWriteOpenResult {
    const target = resolveWithAncestors(realRoot, policy, path, false);
    if (target.kind !== "ok") return target;
    let fd: number;
    try {
      fd = openSync(target.realTarget, writeFlags(options), 0o600);
    } catch (error) {
      const mapped = mapOpenError(error, realRoot, policy, target, path);
      if (mapped !== undefined) return mapped;
      throw error;
    }
    let keep = false;
    try {
      const verified = verifyOpenedFile(fd, realRoot, policy, target, path);
      if (verified.kind !== "ok") return verified;
      keep = true;
      return {
        kind: "opened",
        handle: createOpenedHandle(fd, verified.facts),
      };
    } finally {
      if (!keep) closeSync(fd);
    }
  }

  // Platform: Node and Bun's node:fs expose only path-based renameSync,
  // linkSync, rmSync, mkdirSync, and readdirSync (no renameat/linkat/unlinkat/
  // mkdirat/openat). RootedStore verifies root identity, every ancestor, and
  // both endpoints immediately before the syscall, eliminating cross-await and
  // cross-barrier escapes while leaving a narrow kernel check-then-act window.
  function rename(
    from: StorePath,
    to: StorePath,
    options?: { readonly overwrite?: boolean },
  ): StoreRenameResult {
    const endpoints = resolveEndpoints(realRoot, policy, from, to);
    if (endpoints.kind !== "ok") return endpoints;
    const checked = checkRenameEndpoints(
      realRoot,
      from,
      endpoints.fromTarget,
      to,
      endpoints.toTarget,
      options?.overwrite === true,
    );
    if (checked.kind !== "ok") return checked;
    renameSync(endpoints.fromTarget.realTarget, endpoints.toTarget.realTarget);
    return { kind: "ok" };
  }

  function link(from: StorePath, to: StorePath): StoreLinkResult {
    const endpoints = resolveEndpoints(realRoot, policy, from, to);
    if (endpoints.kind !== "ok") return endpoints;
    const checked = checkLinkEndpoints(
      realRoot,
      from,
      endpoints.fromTarget,
      to,
      endpoints.toTarget,
    );
    if (checked.kind !== "ok") return checked;
    try {
      linkSync(endpoints.fromTarget.realTarget, endpoints.toTarget.realTarget);
      return { kind: "ok" };
    } catch (error) {
      const code = errorCode(error);
      if (code === "EEXIST") return { kind: "exists" };
      if (code === "ENOENT") return { kind: "missing" };
      throw error;
    }
  }

  function remove(
    path: StorePath,
    options?: { readonly recursive?: boolean },
  ): StoreRemoveResult {
    const target = resolveWithAncestors(realRoot, policy, path, false);
    if (target.kind !== "ok") return target;
    const entry = lstatOptional(target.realTarget);
    if (entry === undefined) return { kind: "missing" };
    if (entry.isSymbolicLink()) return symbolicLinkRefusal(path, realRoot);
    if (options?.recursive === true) {
      const folderProblem = checkPrivateFolderStats(
        entry,
        path,
        target.realTarget,
        realRoot,
      );
      if (folderProblem !== undefined) return folderProblem;
      rmSync(target.realTarget, { recursive: true, force: true });
      return { kind: "ok" };
    }
    if (entry.isDirectory()) return notRegularFileRefusal(path, realRoot);
    rmSync(target.realTarget, { force: true });
    return { kind: "ok" };
  }

  function makeFolder(path: StorePath): StoreFolderResult {
    const target = resolveWithAncestors(realRoot, policy, path, false);
    if (target.kind === "missing") return notRegularFileRefusal(path, realRoot);
    if (target.kind === "refused") return target;
    const existing = lstatOptional(target.realTarget);
    if (existing !== undefined) {
      const problem = checkPrivateFolderStats(
        existing,
        path,
        target.realTarget,
        realRoot,
      );
      return problem ?? { kind: "exists" };
    }
    let created = true;
    try {
      mkdirSync(target.realTarget, { mode: 0o700 });
    } catch (error) {
      if (errorCode(error) !== "EEXIST") throw error;
      created = false;
    }
    const after = lstatOptional(target.realTarget);
    if (after === undefined) return changedAfterOpenRefusal(path);
    const problem = checkPrivateFolderStats(
      after,
      path,
      target.realTarget,
      realRoot,
    );
    if (problem !== undefined) return problem;
    return { kind: created ? "created" : "exists" };
  }

  function list(path: StorePath): StoreListResult {
    const resolved = resolvePrivateFolder(realRoot, policy, path);
    if (resolved.kind !== "ok") return resolved;
    const entries = readdirSync(resolved.target.realTarget, {
      withFileTypes: true,
    })
      .map(classifyEntry)
      .sort(byCodeUnit);
    const problem = recheckTargetIdentity(
      realRoot,
      policy,
      resolved.target,
      path,
      resolved.stats,
    );
    if (problem !== undefined) return problem;
    return { kind: "listed", entries };
  }

  function inspectFolder(path: StorePath): StoreInspectFolderResult {
    const resolved = resolvePrivateFolder(realRoot, policy, path);
    if (resolved.kind !== "ok") return resolved;
    return { kind: "directory", facts: toFolderFacts(resolved.stats) };
  }

  function syncFolder(path: StorePath): StoreSyncResult {
    const resolved = resolvePrivateFolder(realRoot, policy, path);
    if (resolved.kind !== "ok") return resolved;
    const opened = openFolderDescriptor(
      resolved.target.realTarget,
      path,
      realRoot,
    );
    if (opened.kind !== "fd") return opened;
    try {
      const stats = fstatSync(opened.fd);
      const statsProblem = checkPrivateFolderStats(
        stats,
        path,
        resolved.target.realTarget,
        realRoot,
      );
      if (statsProblem !== undefined) return statsProblem;
      const identityProblem = recheckTargetIdentity(
        realRoot,
        policy,
        resolved.target,
        path,
        stats,
      );
      if (identityProblem !== undefined) return identityProblem;
      fsyncSync(opened.fd);
      return { kind: "ok" };
    } finally {
      closeSync(opened.fd);
    }
  }

  function filesystemType(): StoreFilesystemTypeResult {
    const walked = walkRootedAncestors(realRoot, [], "", policy);
    if (walked.kind === "missing") return rootChangedRefusal(realRoot);
    if (walked.kind === "refused") return walked;
    const type = statfsSync(realRoot).type;
    if (process.platform === "darwin") {
      const darwin = readDarwinStatfs(realRoot);
      if (darwin !== undefined)
        return { kind: "ok", type: darwin.type, name: darwin.name };
    }
    return { kind: "ok", type };
  }

  return Object.freeze({
    openRead,
    openWrite,
    rename,
    link,
    remove,
    makeFolder,
    list,
    inspectFolder,
    syncFolder,
    filesystemType,
  });
}

function prepareRootPath(root: string): string | StoreRefusal {
  const parentStep = checkParentStep(root);
  if (parentStep !== undefined) return parentStep;
  if (!isAbsolute(root) || root.includes("\0"))
    return outsideRootRefusal(root, root);
  let clean = stripTrailingSlashes(root);
  while (clean.endsWith("/.")) clean = stripTrailingSlashes(clean.slice(0, -2));
  return clean === "" ? "/" : clean;
}

export function openRootedStore(root: string): RootedStoreResult {
  const clean = prepareRootPath(root);
  if (typeof clean !== "string") return clean;
  const stats = lstatOptional(clean);
  if (stats === undefined) return { kind: "missing" };
  if (stats.isSymbolicLink()) return symbolicLinkRefusal(clean, clean);
  if (!stats.isDirectory()) return notFolderRootRefusal(clean);
  if (!isPrivateDirectory(stats)) return notPrivateRootRefusal(clean);
  const realRoot = realpathSync.native(clean);
  const realStats = lstatOptional(realRoot);
  if (realStats === undefined) return rootChangedRefusal(realRoot);
  if (!isPrivateDirectory(realStats)) return notPrivateRootRefusal(realRoot);
  if (realStats.dev !== stats.dev || realStats.ino !== stats.ino)
    return rootChangedRefusal(realRoot);
  return {
    kind: "opened",
    store: createStoreInstance(realRoot, {
      dev: realStats.dev,
      ino: realStats.ino,
    }),
  };
}

export function createRootedStore(root: string): RootedStoreResult {
  const clean = prepareRootPath(root);
  if (typeof clean !== "string") return clean;
  if (lstatOptional(clean) === undefined)
    mkdirSync(clean, { recursive: true, mode: 0o700 });
  return openRootedStore(clean);
}

export function readHostBootIdentity(sourcePath: string): string {
  return readFileSync(sourcePath, "utf8").trim();
}

export function readHostFilesystemType(path: string): number {
  return statfsSync(path).type;
}

function isMissingHostError(error: unknown): boolean {
  const code = errorCode(error);
  return code === "ENOENT" || code === "ENOTDIR";
}

function hostIdentity(path: string): HostPathIdentity {
  const stats = statSync(path, { bigint: true });
  return { dev: stats.dev, ino: stats.ino };
}

export function inspectHostPath(path: string): HostPathInspection {
  try {
    const realPath = realpathSync.native(path);
    return {
      kind: "existing",
      realPath,
      self: hostIdentity(realPath),
      parent: hostIdentity(dirname(realPath)),
    };
  } catch (error) {
    if (!isMissingHostError(error)) return { kind: "failed" };
  }
  try {
    const stats = lstatOptional(path);
    if (stats === undefined) return { kind: "missing" };
    if (stats.isSymbolicLink())
      return {
        kind: "link",
        target: resolve(dirname(path), readlinkSync(path)),
      };
    return { kind: "missing" };
  } catch (error) {
    return isMissingHostError(error) ? { kind: "missing" } : { kind: "failed" };
  }
}
