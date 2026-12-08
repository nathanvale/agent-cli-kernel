import { expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  linkSync,
  mkdirSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import { resolveQualification } from "../../../kernel/src/addons/state/qualification.ts";
import {
  createRootedStore,
  inspectHostPath,
  openRootedStore,
  readHostBootIdentity,
  readHostFilesystemType,
} from "../../../kernel/src/addons/state/rooted-store.ts";
import type { RootedStore } from "../../../kernel/src/addons/state/rooted-store.ts";
import { readRootedFile } from "../../../kernel/src/shared/rooted-file.ts";
import { ownedFolders } from "../../support/fixture-files.ts";
import { spawnBounded } from "../kernel-repair/swarm-process.ts";

const folder = ownedFolders();
const swapPreload = resolve(import.meta.dir, "fixtures/swap-folder-preload.ts");
const rootedStoreModule = resolve(
  import.meta.dir,
  "../../../kernel/src/addons/state/rooted-store.ts",
);
const rootedFileModule = resolve(
  import.meta.dir,
  "../../../kernel/src/shared/rooted-file.ts",
);

function openedStore(root: string): RootedStore {
  const result = createRootedStore(root);
  expect(result.kind).toBe("opened");
  if (result.kind !== "opened")
    throw new Error(`Expected opened store, got ${result.kind}.`);
  return result.store;
}

test("RootedStore and readRootedFile agree on parent-step, outside-root, symbolic-link, linked-folder, and not-regular", async () => {
  const base = folder("c3-rooted-agree-");
  const root = join(base, "state");
  const outside = join(base, "outside");
  mkdirSync(outside, { mode: 0o700 });
  const store = openedStore(root);

  const parentStore = store.openRead("../outside/x");
  const parentFile = readRootedFile(root, "../outside/x", 1024);
  expect(parentStore.kind).toBe("refused");
  expect(parentFile.kind).toBe("refused");
  if (parentStore.kind === "refused" && parentFile.kind === "refused") {
    expect(parentStore.reason).toBe("parent-step");
    expect(parentFile.reason).toBe("parent-step");
    expect(parentStore.message).toBe(parentFile.message);
  }

  const outsidePath = join(outside, "escape.txt");
  const outsideStore = store.openRead(outsidePath);
  const outsideFile = readRootedFile(root, outsidePath, 1024);
  expect(outsideStore.kind).toBe("refused");
  expect(outsideFile.kind).toBe("refused");
  if (outsideStore.kind === "refused" && outsideFile.kind === "refused") {
    expect(outsideStore.reason).toBe("outside-root");
    expect(outsideFile.reason).toBe("outside-root");
    expect(outsideStore.message).toBe(outsideFile.message);
  }

  const targetOutside = join(outside, "leaf.txt");
  writeFileSync(targetOutside, "hello", { mode: 0o600 });
  symlinkSync(targetOutside, join(root, "leaf-link"));
  const linkStore = store.openRead("leaf-link");
  const linkFile = readRootedFile(root, "leaf-link", 1024);
  expect(linkStore.kind).toBe("refused");
  expect(linkFile.kind).toBe("refused");
  if (linkStore.kind === "refused" && linkFile.kind === "refused") {
    expect(linkStore.reason).toBe("symbolic-link");
    expect(linkFile.reason).toBe("symbolic-link");
    expect(linkStore.message).toBe(linkFile.message);
  }

  const linkedDirOutside = join(outside, "dir");
  mkdirSync(linkedDirOutside, { mode: 0o700 });
  writeFileSync(join(linkedDirOutside, "file.txt"), "data", { mode: 0o600 });
  symlinkSync(linkedDirOutside, join(root, "dir-link"));
  const folderStore = store.openRead("dir-link/file.txt");
  const folderFile = readRootedFile(root, "dir-link/file.txt", 1024);
  expect(folderStore.kind).toBe("refused");
  expect(folderFile.kind).toBe("refused");
  if (folderStore.kind === "refused" && folderFile.kind === "refused") {
    expect(folderStore.reason).toBe("linked-folder");
    expect(folderFile.reason).toBe("linked-folder");
    expect(folderStore.message).toBe(folderFile.message);
  }
  const writeLinked = store.openWrite("dir-link/new.lock", {
    mode: "lock",
    create: true,
  });
  expect(writeLinked.kind).toBe("refused");
  if (writeLinked.kind === "refused")
    expect(writeLinked.reason).toBe("linked-folder");
  expect(existsSync(join(linkedDirOutside, "new.lock"))).toBe(false);

  const fifo = join(root, "pipe");
  const made = await spawnBounded(["mkfifo", fifo], {
    boundMilliseconds: 10_000,
  });
  expect(made.exit).toBe(0);
  const fifoProbe = await spawnBounded(
    [
      process.execPath,
      "-e",
      `import { openRootedStore } from ${JSON.stringify(rootedStoreModule)};
import { readRootedFile } from ${JSON.stringify(rootedFileModule)};
const root = process.argv[1] ?? "";
const opened = openRootedStore(root);
if (opened.kind !== "opened") throw new Error("unexpected root state");
const storeResult = opened.store.openRead("pipe");
const fileResult = readRootedFile(root, "pipe", 1024);
console.log(JSON.stringify({ storeResult, fileResult }));`,
      root,
    ],
    { boundMilliseconds: 10_000 },
  );
  expect(fifoProbe.exit).toBe(0);
  const parsed: unknown = JSON.parse(fifoProbe.stdout.trim());
  const fifoStore: unknown =
    typeof parsed === "object" && parsed !== null
      ? Reflect.get(parsed, "storeResult")
      : undefined;
  const fifoFile: unknown =
    typeof parsed === "object" && parsed !== null
      ? Reflect.get(parsed, "fileResult")
      : undefined;
  expect(typeof fifoStore).toBe("object");
  expect(fifoStore).not.toBeNull();
  if (typeof fifoStore === "object" && fifoStore !== null) {
    expect(Reflect.get(fifoStore, "kind")).toBe("refused");
    expect(Reflect.get(fifoStore, "path")).toBe("pipe");
    expect(Reflect.get(fifoStore, "reason")).toBe("not-regular");
    expect(typeof Reflect.get(fifoStore, "message")).toBe("string");
  }
  expect(fifoFile).toEqual(fifoStore);
}, 30_000);

test("RootedStore refuses trailing-slash and dot linked roots, non-private folders, direct symlink removal, post-open leaf vanish, and root identity change, and allows hard-linked reads", async () => {
  const base = folder("c3-rooted-store-");
  const root = join(base, "state");
  const store = openedStore(root);

  expect(store.makeFolder("staging")).toEqual({ kind: "created" });
  const written = store.openWrite("staging/a", { mode: "create-exclusive" });
  expect(written.kind).toBe("opened");
  if (written.kind === "opened") {
    written.handle.writeAll(new TextEncoder().encode("payload"));
    written.handle.sync();
    written.handle.close();
  }
  linkSync(join(root, "staging", "a"), join(root, "staging", "b"));
  const hardLinked = store.openRead("staging/b");
  expect(hardLinked.kind).toBe("read");
  if (hardLinked.kind === "read")
    expect(new TextDecoder().decode(hardLinked.bytes)).toBe("payload");

  expect(store.syncFolder("staging")).toEqual({ kind: "ok" });
  const listed = store.list("staging");
  expect(listed.kind).toBe("listed");
  if (listed.kind === "listed")
    expect(listed.entries.map((entry) => entry.name)).toEqual(["a", "b"]);
  expect(store.filesystemType().kind).toBe("ok");

  const directLink = join(root, "staging", "leaf-link");
  symlinkSync(join(root, "staging", "a"), directLink);
  const removedLink = store.remove("staging/leaf-link");
  expect(removedLink.kind).toBe("refused");
  if (removedLink.kind === "refused")
    expect(removedLink.reason).toBe("symbolic-link");
  expect(existsSync(directLink)).toBe(true);
  rmSync(directLink);

  const vanishTarget = join(root, "staging", "vanish.txt");
  writeFileSync(vanishTarget, "payload", { mode: 0o600 });
  const vanishProbe = await spawnBounded(
    [
      process.execPath,
      "-e",
      `import { openRootedStore } from ${JSON.stringify(rootedStoreModule)};
const root = process.argv[1] ?? "";
const opened = openRootedStore(root);
if (opened.kind !== "opened") throw new Error("unexpected root state");
console.log(JSON.stringify(opened.store.openRead("staging/vanish.txt")));`,
      root,
    ],
    {
      boundMilliseconds: 10_000,
      env: {
        ...process.env,
        BUN_OPTIONS: `--preload ${swapPreload}`,
        SX_SWAP_MODE: "after-open-unlink-leaf",
        SX_SWAP_TRIGGER: vanishTarget,
      },
    },
  );
  expect(vanishProbe.exit).toBe(0);
  const vanishResult: unknown = JSON.parse(vanishProbe.stdout.trim());
  expect(vanishResult).toEqual({
    kind: "refused",
    path: "staging/vanish.txt",
    reason: "changed-after-open",
    message:
      "staging/vanish.txt changed between open and verification. Repair: retry once nothing is replacing the path.",
  });

  chmodSync(join(root, "staging"), 0o775);
  const notPrivate = store.openRead("staging/a");
  expect(notPrivate.kind).toBe("refused");
  if (notPrivate.kind === "refused")
    expect(notPrivate.reason).toBe("not-private");
  chmodSync(join(root, "staging"), 0o700);

  const linkRoot = join(base, "link-root");
  symlinkSync(root, linkRoot);
  for (const spelling of [
    `${linkRoot}/`,
    `${linkRoot}//`,
    `${linkRoot}/.`,
    `${linkRoot}/./`,
  ]) {
    const openedLink = openRootedStore(spelling);
    expect(openedLink.kind).toBe("refused");
    if (openedLink.kind === "refused")
      expect(openedLink.reason).toBe("symbolic-link");
    const createdLink = createRootedStore(spelling);
    expect(createdLink.kind).toBe("refused");
    if (createdLink.kind === "refused")
      expect(createdLink.reason).toBe("symbolic-link");
  }

  const movedRoot = join(base, "moved-root");
  renameSync(root, movedRoot);
  mkdirSync(root, { mode: 0o700 });
  const changed = store.inspectFolder("");
  expect(changed.kind).toBe("refused");
  if (changed.kind === "refused") expect(changed.reason).toBe("root-changed");
  rmSync(root, { recursive: true, force: true });
  renameSync(movedRoot, root);

  const probeFile = join(base, "boot-id");
  writeFileSync(probeFile, "boot-123\n", { mode: 0o600 });
  expect(readHostBootIdentity(probeFile)).toBe("boot-123");
  expect(typeof readHostFilesystemType(base)).toBe("number");
  expect(inspectHostPath(probeFile).kind).toBe("existing");
}, 30_000);

test("RootedStore rechecks ancestors on openSync ENOENT and refuses linked-folder for openRead and openWrite", async () => {
  for (const mode of [
    "before-open-empty-link",
    "before-open-dangling-link",
  ] as const) {
    const base = folder(`c3-rooted-enoent-${mode}-`);
    const root = join(base, "state");
    const store = openedStore(root);
    expect(store.makeFolder("cases")).toEqual({ kind: "created" });
    expect(store.makeFolder("cases/op-1")).toEqual({ kind: "created" });
    const leaf = join(root, "cases", "op-1", "closure");
    writeFileSync(leaf, "closed\n", { mode: 0o600 });
    const folderPath = join(root, "cases", "op-1");
    const outside = join(base, "outside", mode);

    const readProbe = await spawnBounded(
      [
        process.execPath,
        "-e",
        `import { openRootedStore } from ${JSON.stringify(rootedStoreModule)};
const root = process.argv[1] ?? "";
const opened = openRootedStore(root);
if (opened.kind !== "opened") throw new Error("unexpected root state");
console.log(JSON.stringify(opened.store.openRead("cases/op-1/closure")));`,
        root,
      ],
      {
        boundMilliseconds: 10_000,
        env: {
          ...process.env,
          BUN_OPTIONS: `--preload ${swapPreload}`,
          SX_SWAP_MODE: mode,
          SX_SWAP_TRIGGER: leaf,
          SX_SWAP_FOLDER: folderPath,
          SX_SWAP_OUTSIDE: outside,
        },
      },
    );
    expect(readProbe.exit).toBe(0);
    expect(JSON.parse(readProbe.stdout.trim())).toEqual({
      kind: "refused",
      path: "cases/op-1/closure",
      reason: "linked-folder",
      message: `cases/op-1/closure crosses linked folder ${folderPath}. Repair: replace the symbolic link with a real folder inside ${root}.`,
    });

    rmSync(folderPath, { force: true });
    mkdirSync(folderPath, { mode: 0o700 });
    const eventsLeaf = join(folderPath, "events");
    writeFileSync(eventsLeaf, "event\n", { mode: 0o600 });
    const outsideWrite = join(base, "outside", `${mode}-write`);

    const writeProbe = await spawnBounded(
      [
        process.execPath,
        "-e",
        `import { openRootedStore } from ${JSON.stringify(rootedStoreModule)};
const root = process.argv[1] ?? "";
const opened = openRootedStore(root);
if (opened.kind !== "opened") throw new Error("unexpected root state");
console.log(JSON.stringify(opened.store.openWrite("cases/op-1/events", { mode: "append" })));`,
        root,
      ],
      {
        boundMilliseconds: 10_000,
        env: {
          ...process.env,
          BUN_OPTIONS: `--preload ${swapPreload}`,
          SX_SWAP_MODE: mode,
          SX_SWAP_TRIGGER: eventsLeaf,
          SX_SWAP_FOLDER: folderPath,
          SX_SWAP_OUTSIDE: outsideWrite,
        },
      },
    );
    expect(writeProbe.exit).toBe(0);
    expect(JSON.parse(writeProbe.stdout.trim())).toEqual({
      kind: "refused",
      path: "cases/op-1/events",
      reason: "linked-folder",
      message: `cases/op-1/events crosses linked folder ${folderPath}. Repair: replace the symbolic link with a real folder inside ${root}.`,
    });
  }
}, 60_000);

test("qualification.match preserves OS error codes and store refusal reasons", () => {
  const base = folder("c3-qual-errno-");
  const blocker = join(base, "blocker");
  writeFileSync(blocker, "not a folder", { mode: 0o600 });
  const underFile = join(blocker, "state");

  const qualification = resolveQualification();
  const underFileMatch = qualification.match(underFile, "test-route");
  expect(underFileMatch.matched).toBe(false);
  if (!underFileMatch.matched) {
    expect(underFileMatch.detail).toContain("filesystem unreadable (ENOTDIR)");
    expect(underFileMatch.detail).toContain(
      "devices root unreadable (ENOTDIR), coordination unreadable (ENOTDIR), operations unreadable (ENOTDIR), settled unreadable (ENOTDIR), staging unreadable (ENOTDIR)",
    );
  }

  const realRoot = join(base, "real-state");
  mkdirSync(realRoot, { mode: 0o700 });
  const linkedRoot = join(base, "linked-state");
  symlinkSync(realRoot, linkedRoot);
  const linkedMatch = qualification.match(linkedRoot, "test-route");
  expect(linkedMatch.matched).toBe(false);
  if (!linkedMatch.matched) {
    expect(linkedMatch.detail).toContain(
      "filesystem unreadable (symbolic-link)",
    );
    expect(linkedMatch.detail).toContain(
      "devices root unreadable (symbolic-link), coordination unreadable (symbolic-link), operations unreadable (symbolic-link), settled unreadable (symbolic-link), staging unreadable (symbolic-link)",
    );
  }
});

test("RootedStore refuses each invalid StorePath guard and rename/link destination link or non-regular target with exact reason and message", () => {
  const base = folder("c3-rooted-path-guards-");
  const root = join(base, "state");
  const store = openedStore(root);

  const expectOutside = (badPath: string) => {
    expect(store.openRead(badPath)).toEqual({
      kind: "refused",
      path: badPath,
      reason: "outside-root",
      message: `${badPath} is outside root ${root}. Repair: pass a path inside ${root}.`,
    });
  };

  expectOutside("file\0name");
  expectOutside("sub\\file");
  expectOutside("");
  expectOutside("a//b");
  expectOutside(".");
  expectOutside("a/./b");
  expectOutside(join(base, "outside.txt"));

  const src = store.openWrite("src.txt", { mode: "create-exclusive" });
  expect(src.kind).toBe("opened");
  if (src.kind === "opened") src.handle.close();

  const renameDest = join(root, "rename-dest");
  symlinkSync(join(root, "src.txt"), renameDest);
  expect(store.rename("src.txt", "rename-dest", { overwrite: true })).toEqual({
    kind: "refused",
    path: "rename-dest",
    reason: "symbolic-link",
    message: `rename-dest is a symbolic link. Repair: replace the link with a regular file inside ${root}.`,
  });

  const linkDest = join(root, "link-dest");
  symlinkSync(join(root, "src.txt"), linkDest);
  expect(store.link("src.txt", "link-dest")).toEqual({
    kind: "refused",
    path: "link-dest",
    reason: "symbolic-link",
    message: `link-dest is a symbolic link. Repair: replace the link with a regular file inside ${root}.`,
  });

  expect(store.makeFolder("link-dir")).toEqual({ kind: "created" });
  expect(store.link("src.txt", "link-dir")).toEqual({
    kind: "refused",
    path: "link-dir",
    reason: "not-regular",
    message: `link-dir is not a regular file. Repair: replace it with a regular file inside ${root}.`,
  });
});
