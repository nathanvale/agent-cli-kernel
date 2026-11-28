import { lstatSync } from "node:fs";
import type { Stats } from "node:fs";
import { join } from "node:path";
import { errorCode } from "./error-code.ts";

export type SharedRefusalReason =
  | "parent-step"
  | "outside-root"
  | "symbolic-link"
  | "linked-folder"
  | "not-regular"
  | "not-private"
  | "root-changed";

export type SharedRefusal<Reason extends string = SharedRefusalReason> = {
  readonly kind: "refused";
  readonly path: string;
  readonly reason: Reason;
  readonly message: string;
};

export type RootIdentity = {
  readonly dev: number;
  readonly ino: number;
};

export type AncestorPolicy = {
  readonly requirePrivate: boolean;
  readonly expectedRoot?: RootIdentity | undefined;
};

export type BasicAncestorPolicy = {
  readonly requirePrivate: false;
  readonly expectedRoot?: undefined;
};

export function makeRefusal<Reason extends string>(
  path: string,
  reason: Reason,
  message: string,
): SharedRefusal<Reason> {
  return { kind: "refused", path, reason, message };
}

export function stripTrailingSlashes(path: string): string {
  if (path === "/") return path;
  let end = path.length;
  while (end > 1 && path.codePointAt(end - 1) === 47) end -= 1;
  return path.slice(0, end);
}

export function lstatOptional(path: string): Stats | undefined {
  try {
    return lstatSync(path);
  } catch (error) {
    if (errorCode(error) === "ENOENT") return undefined;
    throw error;
  }
}

export function isPrivateDirectory(stats: Stats): boolean {
  return (
    stats.isDirectory() &&
    !stats.isSymbolicLink() &&
    stats.uid === process.getuid?.() &&
    (stats.mode & 0o022) === 0
  );
}

function parentStepRefusal(path: string): SharedRefusal<"parent-step"> {
  return makeRefusal(
    path,
    "parent-step",
    `${path} contains a ".." segment. Repair: pass the path as written, without "..".`,
  );
}

export function outsideRootRefusal(
  path: string,
  realRoot: string,
): SharedRefusal<"outside-root"> {
  return makeRefusal(
    path,
    "outside-root",
    `${path} is outside root ${realRoot}. Repair: pass a path inside ${realRoot}.`,
  );
}

export function changedAfterOpenRefusal(
  path: string,
): SharedRefusal<"outside-root"> {
  return makeRefusal(
    path,
    "outside-root",
    `${path} changed between open and verification. Repair: retry once nothing is replacing the path.`,
  );
}

export function symbolicLinkRefusal(
  path: string,
  realRoot: string,
): SharedRefusal<"symbolic-link"> {
  return makeRefusal(
    path,
    "symbolic-link",
    `${path} is a symbolic link. Repair: replace the link with a regular file inside ${realRoot}.`,
  );
}

function linkedFolderRefusal(
  path: string,
  current: string,
  realRoot: string,
): SharedRefusal<"linked-folder"> {
  return makeRefusal(
    path,
    "linked-folder",
    `${path} crosses linked folder ${current}. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
  );
}

function nonFolderAncestorRefusal(
  path: string,
  current: string,
): SharedRefusal<"not-regular"> {
  return makeRefusal(
    path,
    "not-regular",
    `${path} has non-folder ancestor ${current}. Repair: pass a file path whose parent levels are folders.`,
  );
}

export function notFolderRootRefusal(
  root: string,
): SharedRefusal<"not-regular"> {
  return makeRefusal(
    root,
    "not-regular",
    `${root} is not a folder. Repair: pass an existing folder as the root.`,
  );
}

export function notRegularFileRefusal(
  path: string,
  realRoot: string,
): SharedRefusal<"not-regular"> {
  return makeRefusal(
    path,
    "not-regular",
    `${path} is not a regular file. Repair: replace it with a regular file inside ${realRoot}.`,
  );
}

export function notPrivateRootRefusal(
  realRoot: string,
): SharedRefusal<"not-private"> {
  return makeRefusal(
    realRoot,
    "not-private",
    `${realRoot} is not a private folder. Repair: set owner to the current user and remove group and other write bits (mode 0700).`,
  );
}

export function notPrivateAncestorRefusal(
  path: string,
  current: string,
): SharedRefusal<"not-private"> {
  return makeRefusal(
    path,
    "not-private",
    `${path} crosses non-private folder ${current}. Repair: set owner to the current user and remove group and other write bits (mode 0700).`,
  );
}

export function rootChangedRefusal(
  realRoot: string,
): SharedRefusal<"root-changed"> {
  return makeRefusal(
    realRoot,
    "root-changed",
    `${realRoot} root identity changed during the command. Repair: retry once nothing is replacing the state root.`,
  );
}

export function checkParentStep(
  path: string,
): SharedRefusal<"parent-step"> | undefined {
  if (path.split("/").includes("..")) return parentStepRefusal(path);
  return undefined;
}

function checkRoot(
  realRoot: string,
  originalPath: string,
  policy: AncestorPolicy,
):
  | { readonly kind: "missing" }
  | SharedRefusal<
      "linked-folder" | "not-regular" | "not-private" | "root-changed"
    >
  | undefined {
  const stats = lstatOptional(realRoot);
  if (stats === undefined)
    return policy.requirePrivate || policy.expectedRoot !== undefined
      ? rootChangedRefusal(realRoot)
      : { kind: "missing" };
  if (stats.isSymbolicLink())
    return linkedFolderRefusal(originalPath, realRoot, realRoot);
  if (!stats.isDirectory()) return notFolderRootRefusal(realRoot);
  if (
    policy.expectedRoot !== undefined &&
    (stats.dev !== policy.expectedRoot.dev ||
      stats.ino !== policy.expectedRoot.ino)
  )
    return rootChangedRefusal(realRoot);
  if (policy.requirePrivate && !isPrivateDirectory(stats))
    return notPrivateRootRefusal(realRoot);
  return undefined;
}

export function walkRootedAncestors(
  realRoot: string,
  ancestorSegments: readonly string[],
  originalPath: string,
  policy: BasicAncestorPolicy,
):
  | { readonly kind: "ok" }
  | { readonly kind: "missing" }
  | SharedRefusal<"linked-folder" | "not-regular">;
export function walkRootedAncestors(
  realRoot: string,
  ancestorSegments: readonly string[],
  originalPath: string,
  policy: AncestorPolicy,
):
  | { readonly kind: "ok" }
  | { readonly kind: "missing" }
  | SharedRefusal<
      "linked-folder" | "not-regular" | "not-private" | "root-changed"
    >;
export function walkRootedAncestors(
  realRoot: string,
  ancestorSegments: readonly string[],
  originalPath: string,
  policy: AncestorPolicy,
):
  | { readonly kind: "ok" }
  | { readonly kind: "missing" }
  | SharedRefusal<
      "linked-folder" | "not-regular" | "not-private" | "root-changed"
    > {
  const rootRefusal = checkRoot(realRoot, originalPath, policy);
  if (rootRefusal !== undefined) return rootRefusal;
  let current = realRoot;
  for (const segment of ancestorSegments) {
    current = join(current, segment);
    const entry = lstatOptional(current);
    if (entry === undefined) return { kind: "missing" };
    if (entry.isSymbolicLink())
      return linkedFolderRefusal(originalPath, current, realRoot);
    if (!entry.isDirectory())
      return nonFolderAncestorRefusal(originalPath, current);
    if (policy.requirePrivate && !isPrivateDirectory(entry))
      return notPrivateAncestorRefusal(originalPath, current);
  }
  return { kind: "ok" };
}
