import { mock } from "bun:test";
import * as fs from "node:fs";
import { join } from "node:path";

const orig: typeof fs = { ...fs };
const trigger = process.env.SX_RACE_MOVE_TRIGGER ?? "";
const from = process.env.SX_RACE_MOVE_FROM ?? "";
const to = process.env.SX_RACE_MOVE_TO ?? "";
const timing = process.env.SX_RACE_MOVE_TIMING ?? "before-open";
const barrierPhase = process.env.SX_RACE_BARRIER ?? "";
const barrierDir = process.env.SX_BARRIER_DIR ?? "";
const waitBudgetMs = 30_000;
let moved = false;
let paused = false;

function waitForRelease(releaseFile: string): void {
  const waitBuffer = new Int32Array(new SharedArrayBuffer(4));
  const until = Date.now() + waitBudgetMs;
  while (!orig.existsSync(releaseFile) && Date.now() < until)
    Atomics.wait(waitBuffer, 0, 0, 5);
}

function openSync(...args: Parameters<typeof fs.openSync>): number {
  const [path] = args;
  const shouldMove =
    !moved && trigger !== "" && from !== "" && to !== "" && path === trigger;
  if (shouldMove && timing !== "after-open") {
    moved = true;
    orig.renameSync(from, to);
  }
  const fd: number = Reflect.apply(orig.openSync, orig, args);
  if (shouldMove && timing === "after-open") {
    moved = true;
    orig.renameSync(from, to);
  }
  if (
    !paused &&
    trigger !== "" &&
    barrierPhase !== "" &&
    barrierDir !== "" &&
    path === trigger
  ) {
    paused = true;
    orig.writeFileSync(
      join(barrierDir, `${barrierPhase}.reached`),
      "reached\n",
    );
    waitForRelease(join(barrierDir, `${barrierPhase}.release`));
  }
  return fd;
}

void mock.module("node:fs", () => ({ ...orig, openSync }));
