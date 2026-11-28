import { mock } from "bun:test";
import * as fs from "node:fs";
import { dirname } from "node:path";

const orig: typeof fs = { ...fs };
const mode = process.env.SX_SWAP_MODE ?? "";
const trigger = process.env.SX_SWAP_TRIGGER ?? "";
const folder = process.env.SX_SWAP_FOLDER ?? "";
const outside = process.env.SX_SWAP_OUTSIDE ?? "";
let swapped = false;

function swapFolder(): void {
  orig.renameSync(folder, outside);
  orig.symlinkSync(outside, folder);
}

function swapFolderToEmptyLink(): void {
  orig.mkdirSync(outside, { recursive: true, mode: 0o700 });
  orig.rmSync(folder, { recursive: true, force: true });
  orig.symlinkSync(outside, folder);
}

function swapFolderToDanglingLink(): void {
  orig.rmSync(folder, { recursive: true, force: true });
  orig.symlinkSync(outside, folder);
}

function swapStagedOperationToSymlink(eventsPath: string): void {
  const stagedOperation = dirname(eventsPath);
  orig.renameSync(stagedOperation, outside);
  orig.symlinkSync(outside, stagedOperation);
}

function swapRootDirectory(): void {
  orig.renameSync(folder, outside);
  orig.mkdirSync(folder, { mode: 0o700 });
}

function swapAfterOpen(): void {
  const bytes = orig.readFileSync(trigger);
  orig.renameSync(trigger, outside);
  orig.writeFileSync(trigger, bytes, { mode: 0o600 });
}

function shouldSwap(path: Parameters<typeof fs.openSync>[0]): boolean {
  if (swapped || trigger === "") return false;
  if (
    mode !== "after-open-unlink-leaf" &&
    mode !== "after-open-remove-folder" &&
    mode !== "before-open-remove-folder" &&
    outside === ""
  )
    return false;
  if (
    mode === "after-stage" ||
    mode === "after-stage-symlink-op" ||
    mode === "after-open-operation-events"
  )
    return (
      typeof path === "string" &&
      path.startsWith(`${trigger}/`) &&
      path.endsWith("/events")
    );
  return path === trigger;
}

function openSync(...args: Parameters<typeof fs.openSync>): number {
  if (!shouldSwap(args[0])) return Reflect.apply(orig.openSync, orig, args);
  swapped = true;
  if (mode === "before-open" && folder !== "") {
    swapFolder();
    return Reflect.apply(orig.openSync, orig, args);
  }
  if (mode === "before-open-empty-link" && folder !== "") {
    swapFolderToEmptyLink();
    return Reflect.apply(orig.openSync, orig, args);
  }
  if (mode === "before-open-dangling-link" && folder !== "") {
    swapFolderToDanglingLink();
    return Reflect.apply(orig.openSync, orig, args);
  }
  if (mode === "before-open-remove-folder" && folder !== "") {
    orig.rmSync(folder, { recursive: true, force: true });
    return Reflect.apply(orig.openSync, orig, args);
  }
  const descriptor: number = Reflect.apply(orig.openSync, orig, args);
  if (mode === "after-open") swapAfterOpen();
  else if (mode === "after-open-unlink-leaf")
    orig.rmSync(trigger, { force: true });
  else if (mode === "after-open-remove-folder" && folder !== "")
    orig.rmSync(folder, { recursive: true, force: true });
  else if (
    (mode === "after-open-folder" || mode === "after-stage") &&
    folder !== ""
  )
    swapFolder();
  else if (mode === "after-open-empty-link" && folder !== "")
    swapFolderToEmptyLink();
  else if (mode === "after-open-dangling-link" && folder !== "")
    swapFolderToDanglingLink();
  else if (
    (mode === "after-stage-symlink-op" ||
      mode === "after-open-operation-events") &&
    typeof args[0] === "string"
  )
    swapStagedOperationToSymlink(args[0]);
  else if (mode === "after-open-root-swap" && folder !== "")
    swapRootDirectory();
  return descriptor;
}

void mock.module("node:fs", () => ({ ...orig, openSync }));
