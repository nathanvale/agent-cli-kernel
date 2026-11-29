import { arch, release } from "node:os";
import { errorCode } from "../../shared/error-code.ts";
import { glibc, loadLinuxFlock } from "./linux-flock.ts";
import type { FlockResult } from "./linux-flock.ts";
import type {
  OpenedStoreFile,
  RootedStore,
  StorePath,
  StoreWriteOpenResult,
} from "./rooted-store.ts";

// Platform: <sys/fcntl.h>: O_EXLOCK 0x00000020. Only Darwin gives it lock meaning.
const darwinExclusiveLock = 0x20;
// O_CLOEXEC, set by the route itself (accepted decision BN-03, 17 November
// 2026). Bun's node:fs leaves it off on 1.4.0 and 1.4.2 (observed) and sets
// it on 1.4.4, and a child started outside Bun.spawn inherits a descriptor
// without it and keeps the lock after its owner dies.
// Darwin <sys/fcntl.h>; Linux <asm-generic/fcntl.h>.
const darwinCloseOnExec = 0x01000000;
const linuxCloseOnExec = 0o2000000;

const routes = {
  darwin: "darwin O_EXLOCK at open",
  linux: (library: string) => `linux flock(LOCK_EX|LOCK_NB) through ${library}`,
} as const;
const qualifiedOn = `qualified on: ${routes.darwin}; ${routes.linux(glibc)}`;

export type LockAttempt =
  | { readonly kind: "held"; readonly release: () => void }
  | { readonly kind: "busy" }
  | { readonly kind: "failed"; readonly code: string };

export type CoordinationRoute =
  | {
      readonly available: true;
      readonly route: string;
      readonly basis: string;
      readonly tryLock: (
        store: RootedStore,
        path: StorePath,
        create?: boolean,
      ) => LockAttempt;
    }
  | {
      readonly available: false;
      readonly reason:
        | "coordination-unqualified-platform"
        | "coordination-self-check-failed";
      readonly detail: string;
    };

function facts(): string {
  return `platform ${process.platform} ${arch()}, kernel release ${release()}`;
}

function opened(handle: OpenedStoreFile): LockAttempt {
  let open = true;
  return {
    kind: "held",
    release() {
      if (!open) return;
      open = false;
      try {
        handle.close();
      } catch {
        return;
      }
    },
  };
}

function mapNotOpened(
  result: Exclude<StoreWriteOpenResult, { readonly kind: "opened" }>,
): LockAttempt {
  if (result.kind === "busy") return { kind: "busy" };
  if (result.kind === "missing") return { kind: "failed", code: "ENOENT" };
  if (result.kind === "exists") return { kind: "failed", code: "EEXIST" };
  return { kind: "failed", code: result.reason };
}

function openLockFile(
  store: RootedStore,
  path: StorePath,
  create: boolean,
  extraFlags: number,
):
  | { readonly kind: "opened"; readonly handle: OpenedStoreFile }
  | { readonly kind: "stopped"; readonly attempt: LockAttempt } {
  let result: StoreWriteOpenResult;
  try {
    result = store.openWrite(path, {
      mode: "lock",
      create,
      extraFlags,
    });
  } catch (error) {
    return {
      kind: "stopped",
      attempt: { kind: "failed", code: errorCode(error) ?? "UNKNOWN" },
    };
  }
  return result.kind === "opened"
    ? { kind: "opened", handle: result.handle }
    : { kind: "stopped", attempt: mapNotOpened(result) };
}

function darwinTryLock(
  store: RootedStore,
  path: StorePath,
  create = true,
): LockAttempt {
  const result = openLockFile(
    store,
    path,
    create,
    darwinExclusiveLock | darwinCloseOnExec,
  );
  return result.kind === "opened" ? opened(result.handle) : result.attempt;
}

function flockTryLock(lock: (fd: number) => FlockResult) {
  return (store: RootedStore, path: StorePath, create = true): LockAttempt => {
    const openResult = openLockFile(store, path, create, linuxCloseOnExec);
    if (openResult.kind !== "opened") return openResult.attempt;
    let result: FlockResult;
    try {
      result = lock(openResult.handle.fd);
    } catch {
      result = { kind: "failed", code: "flock-call-threw" };
    }
    if (result.kind === "held") return opened(openResult.handle);
    openResult.handle.close();
    return result;
  };
}

export function resolveCoordination(library?: string): CoordinationRoute {
  if (library === undefined && process.platform === "darwin")
    return {
      available: true,
      route: routes.darwin,
      basis: `${routes.darwin}; ${facts()}`,
      tryLock: darwinTryLock,
    };
  if (library === undefined && process.platform !== "linux")
    return {
      available: false,
      reason: "coordination-unqualified-platform",
      detail: `${facts()}; no coordination route; ${qualifiedOn}`,
    };
  const loaded = loadLinuxFlock(library);
  if (!loaded.ok)
    return {
      available: false,
      reason: "coordination-self-check-failed",
      detail: `${facts()}; ${routes.linux(loaded.library)}: ${loaded.step}; ${qualifiedOn}`,
    };
  return {
    available: true,
    route: routes.linux(loaded.library),
    basis: `${routes.linux(loaded.library)}; ${facts()}; filesystem not checked`,
    tryLock: flockTryLock(loaded.lock),
  };
}

export async function waitLock(
  tryLock: (path: StorePath) => LockAttempt,
  path: StorePath,
  boundMilliseconds: number,
  intervalMilliseconds = 10,
): Promise<LockAttempt> {
  const until = performance.now() + boundMilliseconds;
  for (;;) {
    const attempt = tryLock(path);
    if (attempt.kind !== "busy" || performance.now() >= until) return attempt;
    await new Promise((resolve) => setTimeout(resolve, intervalMilliseconds));
  }
}
