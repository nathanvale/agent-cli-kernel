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
import { join } from "node:path";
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
  const fifoStore = store.openRead("pipe");
  const fifoFile = readRootedFile(root, "pipe", 1024);
  expect(fifoStore.kind).toBe("refused");
  expect(fifoFile.kind).toBe("refused");
  if (fifoStore.kind === "refused" && fifoFile.kind === "refused") {
    expect(fifoStore.reason).toBe("not-regular");
    expect(fifoFile.reason).toBe("not-regular");
    expect(fifoStore.message).toBe(fifoFile.message);
  }
}, 30_000);

test("RootedStore refuses trailing-slash linked root, non-private folders, and root identity change, and allows hard-linked reads", () => {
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

  chmodSync(join(root, "staging"), 0o775);
  const notPrivate = store.openRead("staging/a");
  expect(notPrivate.kind).toBe("refused");
  if (notPrivate.kind === "refused")
    expect(notPrivate.reason).toBe("not-private");
  chmodSync(join(root, "staging"), 0o700);

  const linkRoot = join(base, "link-root");
  symlinkSync(root, linkRoot);
  const trailing = openRootedStore(`${linkRoot}/`);
  expect(trailing.kind).toBe("refused");
  if (trailing.kind === "refused")
    expect(trailing.reason).toBe("symbolic-link");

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
});
