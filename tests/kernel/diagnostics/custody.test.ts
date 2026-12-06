import { afterAll, describe, expect, jest, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  chmodSync,
  closeSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  renameSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { hostname } from "node:os";
import { join } from "node:path";
import {
  allocate,
  prepare,
} from "../../../kernel/src/addons/diagnostics/custody.ts";
import type {
  Allocation,
  Place,
} from "../../../kernel/src/addons/diagnostics/custody.ts";
import { nodeIo } from "../../../kernel/src/addons/diagnostics/io.ts";
import { turns } from "../lifecycle/recording-host.ts";
import {
  cleanTrees,
  dojo,
  get,
  lines,
  observe,
  open,
  run,
  start,
  tree,
  waitForFile,
  waitForLog,
  waitForRecordBytes,
} from "./harness.ts";
import type { Tree } from "./harness.ts";
import { reportUnproved, unprovedHere } from "./platform.ts";
import {
  expectAvailable,
  expectSuccess,
  expectTwinEqual,
  machine,
  statusOf,
} from "./support.ts";

afterAll(cleanTrees);
const read = ["read", ...machine] as const;
const timeout = 60_000;
const afterFault = { records: 3, pace: true } as const;

function onlyLog(dir: string) {
  const files = observe(dir).files.filter((entry) =>
    entry.name.endsWith(".jsonl"),
  );
  expect(files).toHaveLength(1);
  const [file] = files;
  if (!file) throw new Error("no log");
  return file;
}

function expectSetupRefusal(status: unknown) {
  expectAvailable(status);
  expect(get(status, "status")).toBe("available");
  expect(get(status, "sinkFailure")).toBe("setup");
  expect(get(status, "file")).toBeNull();
}

function mkfifo(path: string) {
  const made = Bun.spawnSync(["/usr/bin/mkfifo", path]);
  if (made.exitCode !== 0)
    throw new Error("UNPROVED on this host: mkfifo failed");
}

function privateParents(where: Tree) {
  mkdirSync(join(where.state, dojo, "dxs"), { recursive: true, mode: 0o700 });
  chmodSync(where.state, 0o700);
  chmodSync(join(where.state, dojo), 0o700);
  chmodSync(join(where.state, dojo, "dxs"), 0o700);
}

describe("D02 private location and modes", () => {
  test(
    "D02.xdg-location: the log is under $XDG_STATE_HOME/my-agent-dojo/dxs/diagnostics",
    async () => {
      const where = tree();
      const result = await run({
        argv: read,
        tree: where,
        script: { records: 2 },
      });
      expectSuccess(result);
      const file = onlyLog(where.dir);
      expect(get(statusOf(result), "file")).toBe(file.path);
      expect(observe(join(where.state, "dxs")).exists).toBe(false);
      expect(observe(join(where.home, ".local")).exists).toBe(false);
    },
    timeout,
  );

  test(
    "D02.home-fallback-location: without XDG_STATE_HOME the log is under $HOME/.local/state/my-agent-dojo/dxs/diagnostics",
    async () => {
      const where = tree();
      const result = await run({ argv: read, tree: where, xdg: false });
      expectSuccess(result);
      const stateRoot = join(where.home, ".local", "state");
      const file = onlyLog(join(stateRoot, dojo, "dxs", "diagnostics"));
      expect(get(statusOf(result), "file")).toBe(file.path);
      expect(observe(join(stateRoot, "dxs")).exists).toBe(false);
      expect(observe(where.state).exists).toBe(false);
    },
    timeout,
  );

  for (const [id, umask] of [
    ["D02.umask-000-modes", "000"],
    ["D02.umask-077-modes", "077"],
  ] as const)
    test(
      `${id}: directory 0700 and file 0600 under umask ${umask}`,
      async () => {
        const where = tree();
        const result = await run({ argv: read, tree: where, umask });
        expectSuccess(result);
        const view = observe(where.dir);
        expect(view.mode).toBe(0o700);
        expect(onlyLog(where.dir).mode).toBe(0o600);
        expect(observe(join(where.state, dojo, "dxs")).mode).toBe(0o700);
        expect(observe(join(where.state, dojo)).mode).toBe(0o700);
        expect(observe(where.state).mode).toBe(0o700);
      },
      timeout,
    );

  test(
    "D02.mode-before-first-byte: the file is 0600 before any record byte lands",
    async () => {
      const where = tree();
      const ready = join(where.root, "ready");
      const go = join(where.root, "go");
      const launched = start({
        argv: read,
        tree: where,
        umask: "000",
        fault: "write-stalls",
        script: { records: 2, hold: { after: 1, ready, go } },
      });
      await waitForFile(ready);
      await waitForLog(where.dir);
      const file = onlyLog(where.dir);
      expect(file.size).toBe(0);
      expect(file.mode).toBe(0o600);
      open(go);
      expectSuccess(await launched.finished);
    },
    timeout,
  );

  test(
    "D02.reported-file-is-inode: the reported path names the inode holding this run's records",
    async () => {
      const where = tree();
      const result = await run({
        argv: read,
        tree: where,
        script: { records: 3 },
      });
      expectSuccess(result);
      const reported = get(statusOf(result), "file");
      if (typeof reported !== "string") throw new Error("no reported file");
      const file = onlyLog(where.dir);
      expect(lstatSync(reported).ino).toBe(file.ino);
      const runId = get(result.envelope, "result", "runId");
      const records = lines(file.path);
      expect(records).toHaveLength(3);
      for (const entry of records) expect(get(entry, "runId")).toBe(runId);
    },
    timeout,
  );

  test(
    "D02.wide-existing-directory: an existing 0755 directory is refused, never written into",
    async () => {
      const where = tree();
      privateParents(where);
      mkdirSync(where.dir);
      chmodSync(where.dir, 0o755);
      const result = await run({ argv: read, tree: where, script: afterFault });
      expectSuccess(result);
      expectSetupRefusal(statusOf(result));
      const view = observe(where.dir);
      expect(view.mode).toBe(0o755);
      expect(view.entries).toHaveLength(0);
      await expectTwinEqual(result, { argv: read, script: afterFault });
    },
    timeout,
  );

  test(
    "D02.no-location-option: no option or extra variable moves the file",
    async () => {
      const where = tree();
      const elsewhere = join(where.root, "elsewhere");
      mkdirSync(elsewhere);
      const refused = await run({
        argv: ["read", "--diagnostics-dir", elsewhere, ...machine],
        tree: where,
      });
      expect(refused.exit).toBe(2);
      expect(get(refused.envelope, "result", "causeCode")).toBe(
        "USAGE_INVALID_INVOCATION",
      );
      const moved = await run({
        argv: read,
        tree: where,
        env: {
          DXS_DIAGNOSTICS_DIR: elsewhere,
          LOGTAPE_FILE: join(elsewhere, "x.log"),
        },
      });
      expectSuccess(moved);
      expect(observe(elsewhere).entries).toHaveLength(0);
      onlyLog(where.dir);
    },
    timeout,
  );
});

describe("D03 hostile final components", () => {
  test(
    "D03.existing-final-file: an existing file at the final name is never truncated or appended",
    async () => {
      const where = tree();
      const result = await run({
        argv: read,
        tree: where,
        script: afterFault,
        fault: "plant-file:SENTINEL-BYTES",
      });
      expectSuccess(result);
      expectSetupRefusal(statusOf(result));
      const [planted] = observe(where.dir).files;
      expect(observe(where.dir).files).toHaveLength(1);
      expect(planted ? readFileSync(planted.path, "utf8") : "").toBe(
        "SENTINEL-BYTES",
      );
      await expectTwinEqual(result, { argv: read, script: afterFault });
    },
    timeout,
  );

  test(
    "D03.symlink-final-component: a symlink at the final name is never followed",
    async () => {
      const where = tree();
      const sentinel = join(where.root, "sentinel");
      writeFileSync(sentinel, "SENTINEL", { mode: 0o644 });
      chmodSync(sentinel, 0o644);
      const before = lstatSync(sentinel);
      const result = await run({
        argv: read,
        tree: where,
        script: afterFault,
        fault: `plant-symlink:${sentinel}`,
      });
      expectSuccess(result);
      expectSetupRefusal(statusOf(result));
      const after = lstatSync(sentinel);
      expect(readFileSync(sentinel, "utf8")).toBe("SENTINEL");
      expect(after.ino).toBe(before.ino);
      expect(after.mode & 0o7777).toBe(0o644);
      expect(after.mtimeMs).toBe(before.mtimeMs);
      await expectTwinEqual(result, { argv: read, script: afterFault });
    },
    timeout,
  );

  test(
    "D03.symlink-directory: a symlinked diagnostics directory is never followed",
    async () => {
      const where = tree();
      privateParents(where);
      const target = join(where.root, "target");
      mkdirSync(target, { mode: 0o700 });
      symlinkSync(target, where.dir);
      const result = await run({ argv: read, tree: where, script: afterFault });
      expectSuccess(result);
      expectSetupRefusal(statusOf(result));
      expect(observe(target).entries).toHaveLength(0);
      expect(lstatSync(where.dir).isSymbolicLink()).toBe(true);
      await expectTwinEqual(result, { argv: read, script: afterFault });
    },
    timeout,
  );

  test(
    "D03.fifo-final-component: a FIFO at the final name never blocks the run",
    async () => {
      const where = tree();
      const result = await run({
        argv: read,
        tree: where,
        script: afterFault,
        fault: "plant-fifo",
      });
      expectSuccess(result);
      expectSetupRefusal(statusOf(result));
      expect(observe(where.dir).entries.map((entry) => entry.kind)).toContain(
        "fifo",
      );
      await expectTwinEqual(result, { argv: read, script: afterFault });
    },
    timeout,
  );

  test(
    "D03.fifo-directory: a FIFO in place of the directory is refused without blocking",
    async () => {
      const where = tree();
      privateParents(where);
      mkfifo(where.dir);
      const result = await run({ argv: read, tree: where, script: afterFault });
      expectSuccess(result);
      expectSetupRefusal(statusOf(result));
      expect(observe(where.dir).kind).toBe("fifo");
      await expectTwinEqual(result, { argv: read, script: afterFault });
    },
    timeout,
  );

  test(
    "D03.missing-directory: a missing directory is created 0700 before use, whatever the umask",
    async () => {
      const where = tree();
      privateParents(where);
      const result = await run({ argv: read, tree: where, umask: "000" });
      expectSuccess(result);
      expect(observe(where.dir).mode).toBe(0o700);
      expect(onlyLog(where.dir).mode).toBe(0o600);
    },
    timeout,
  );

  test(
    "D03.untrusted-ancestor-writable: a world-writable ancestor without the sticky bit is refused",
    async () => {
      const where = tree();
      mkdirSync(where.state);
      chmodSync(where.state, 0o777);
      const result = await run({ argv: read, tree: where, script: afterFault });
      expectSuccess(result);
      expectSetupRefusal(statusOf(result));
      expect(observe(where.state).entries).toHaveLength(0);
      await expectTwinEqual(result, { argv: read, script: afterFault });
    },
    timeout,
  );

  test(
    "D03.untrusted-ancestor-writable: a group-writable my-agent-dojo folder is refused, nothing written there",
    async () => {
      const where = tree();
      mkdirSync(join(where.state, dojo), { recursive: true, mode: 0o700 });
      chmodSync(where.state, 0o700);
      chmodSync(join(where.state, dojo), 0o770);
      const result = await run({ argv: read, tree: where, script: afterFault });
      expectSuccess(result);
      expectSetupRefusal(statusOf(result));
      expect(observe(join(where.state, dojo)).entries).toHaveLength(0);
      await expectTwinEqual(result, { argv: read, script: afterFault });
    },
    timeout,
  );
});

describe("D04 handle custody", () => {
  test(
    "D04.rename-replace-after-open: later records land in the opened inode, never the replacement",
    async () => {
      const where = tree();
      const ready = join(where.root, "ready");
      const go = join(where.root, "go");
      const launched = start({
        argv: read,
        tree: where,
        script: { records: 4, hold: { after: 1, ready, go } },
      });
      await waitForFile(ready);
      await waitForRecordBytes(where.dir);
      const original = onlyLog(where.dir);
      const moved = join(where.root, "moved.jsonl");
      renameSync(original.path, moved);
      writeFileSync(original.path, "REPLACEMENT\n", { mode: 0o600 });
      open(go);
      const result = await launched.finished;
      expectSuccess(result);
      expect(readFileSync(original.path, "utf8")).toBe("REPLACEMENT\n");
      expect(lstatSync(moved).ino).toBe(original.ino);
      expect(lines(moved).map((entry) => get(entry, "facts", "index"))).toEqual(
        [0, 1, 2, 3],
      );
      expect(get(statusOf(result), "unflushedRecords")).toBe(0);
    },
    timeout,
  );

  test(
    "D04.ancestor-swap-unsupported-destination: a directory swapped before open is refused, nothing written",
    async () => {
      const where = tree();
      const ready = join(where.root, "ready");
      const go = join(where.root, "go");
      const elsewhere = join(where.root, "elsewhere");
      mkdirSync(elsewhere, { mode: 0o700 });
      const launched = start({
        argv: read,
        tree: where,
        fault: `open-barrier:${ready}:${go}`,
        script: afterFault,
      });
      await waitForFile(ready);
      renameSync(where.dir, `${where.dir}.orig`);
      symlinkSync(elsewhere, where.dir);
      open(go);
      const result = await launched.finished;
      expectSuccess(result);
      expectSetupRefusal(statusOf(result));
      // Platform: open(O_CREAT | O_NOFOLLOW) follows a swapped ancestor and may create a 0-byte file.
      for (const entry of observe(elsewhere).files) expect(entry.size).toBe(0);
      expect(observe(`${where.dir}.orig`).files).toHaveLength(0);
      await expectTwinEqual(result, { argv: read, script: afterFault });
    },
    timeout,
  );
});

describe("D09 setup faults", () => {
  test(
    "D09.unset-home-and-xdg: no home and no state directory leave the result unchanged",
    async () => {
      const where = tree();
      const result = await run({
        argv: read,
        tree: where,
        script: afterFault,
        xdg: false,
        home: false,
      });
      expectSuccess(result);
      expectSetupRefusal(statusOf(result));
      await expectTwinEqual(result, { argv: read, script: afterFault });
    },
    timeout,
  );

  test(
    "D09.unwritable-ancestor: an unwritable state root leaves the result unchanged",
    async () => {
      const where = tree();
      mkdirSync(where.state, { mode: 0o500 });
      chmodSync(where.state, 0o500);
      try {
        const result = await run({
          argv: read,
          tree: where,
          script: afterFault,
        });
        expectSuccess(result);
        expectSetupRefusal(statusOf(result));
        expect(observe(where.state).entries).toHaveLength(0);
        await expectTwinEqual(result, { argv: read, script: afterFault });
      } finally {
        chmodSync(where.state, 0o700);
      }
    },
    timeout,
  );

  const noSpaceUnproved = unprovedHere("D09.no-space-volume");
  if (noSpaceUnproved !== undefined)
    test(`D09.no-space-volume: UNPROVED on ${process.platform}`, () => {
      expect(noSpaceUnproved.length).toBeGreaterThan(0);
      reportUnproved("D09.no-space-volume", noSpaceUnproved);
    });
  else
    test(
      "D09.no-space-volume: a full state volume leaves the result unchanged",
      async () => {
        const where = tree();
        const image = join(where.root, "vol.dmg");
        const mount = join(where.root, "vol");
        mkdirSync(mount);
        const made = Bun.spawnSync([
          "/usr/bin/hdiutil",
          "create",
          "-size",
          "2m",
          "-fs",
          "HFS+",
          "-volname",
          "t5diag",
          image,
        ]);
        if (made.exitCode !== 0)
          throw new Error(
            `UNPROVED on this host: hdiutil create refused (${made.stderr.toString()})`,
          );
        const attached = Bun.spawnSync([
          "/usr/bin/hdiutil",
          "attach",
          "-nobrowse",
          "-mountpoint",
          mount,
          image,
        ]);
        if (attached.exitCode !== 0)
          throw new Error(
            `UNPROVED on this host: hdiutil attach refused (${attached.stderr.toString()})`,
          );
        try {
          const state = join(mount, "state");
          const dir = join(state, dojo, "dxs", "diagnostics");
          mkdirSync(dir, { recursive: true, mode: 0o700 });
          for (const path of [
            state,
            join(state, dojo),
            join(state, dojo, "dxs"),
            dir,
          ])
            chmodSync(path, 0o700);
          const filler = join(mount, "filler");
          Bun.spawnSync(["/bin/dd", "if=/dev/zero", `of=${filler}`, "bs=64k"]);
          const result = await run({
            argv: read,
            tree: { ...where, state, dir },
            script: { records: 20, size: 4000 },
          });
          expectSuccess(result);
          const status = statusOf(result);
          expectAvailable(status);
          expect(
            ["setup", "write"].includes(String(get(status, "sinkFailure"))),
          ).toBe(true);
          await expectTwinEqual(result, {
            argv: read,
            script: { records: 20 },
          });
        } finally {
          Bun.spawnSync(["/usr/bin/hdiutil", "detach", mount, "-force"]);
        }
      },
      timeout,
    );
});

const lockWaitOracle = 200;
const retryIntervalOracle = 10;
const lateBy = 20;
const turnBound = 1_000;

function freePlace(): Place {
  const place = prepare(tree().dir);
  if (!place) throw new Error("The test tree has no private directory.");
  return place;
}

function heldLock(): Place {
  const place = freePlace();
  const lock = join(place.directory, ".allocation-lock");
  mkdirSync(lock, { mode: 0o700 });
  writeFileSync(join(lock, "holder"), "");
  return place;
}

async function waitForLock(
  place: Place,
  lateness: (wake: number) => number,
  abandonedAfter: (elapsed: number) => boolean = () => false,
) {
  jest.useFakeTimers();
  try {
    const began = performance.now();
    const outcome: {
      settled?: { readonly allocation: Allocation; readonly elapsed: number };
    } = {};
    void allocate(
      place,
      "lock-wait",
      nodeIo,
      () => abandonedAfter(performance.now() - began),
      () => performance.now(),
    ).then((allocation) => {
      outcome.settled = { allocation, elapsed: performance.now() - began };
    });
    let wakes = 0;
    for (let turn = 0; !outcome.settled && turn < turnBound; turn += 1) {
      await turns(1);
      if (jest.getTimerCount() > 0) {
        jest.advanceTimersToNextTimer();
        const late = lateness(wakes);
        // Platform: Bun's jest.advanceTimersByTime(0) moves the fake clock 1 ms.
        if (late > 0) jest.advanceTimersByTime(late);
        wakes += 1;
      }
    }
    if (!outcome.settled)
      throw new Error(`The lock wait did not settle in ${turnBound} turns.`);
    return { ...outcome.settled, wakes };
  } finally {
    jest.useRealTimers();
  }
}

test("the allocation lock wait ends by the run clock, not the process clock", async () => {
  jest.useFakeTimers();
  try {
    let runClock = 0;
    const began = performance.now();
    const outcome: {
      settled?: { readonly allocation: Allocation; readonly elapsed: number };
    } = {};
    void allocate(
      heldLock(),
      "run-clock",
      nodeIo,
      () => false,
      () => runClock,
    ).then((allocation) => {
      outcome.settled = { allocation, elapsed: performance.now() - began };
    });
    runClock = lockWaitOracle;
    for (let turn = 0; !outcome.settled && turn < turnBound; turn += 1) {
      await turns(1);
      if (jest.getTimerCount() > 0) jest.advanceTimersToNextTimer();
    }
    expect({
      allocation: outcome.settled?.allocation,
      endedBeforeProcessLimit:
        outcome.settled !== undefined &&
        outcome.settled.elapsed < lockWaitOracle,
    }).toEqual({ allocation: "capacity", endedBeforeProcessLimit: true });
  } finally {
    jest.useRealTimers();
  }
});

test("the allocation lock wait ends at its limit by the clock when every retry wakes late", async () => {
  const { allocation, elapsed } = await waitForLock(heldLock(), () => lateBy);
  expect(allocation).toBe("capacity");
  expect(elapsed).toBeGreaterThanOrEqual(lockWaitOracle);
  expect(elapsed).toBeLessThanOrEqual(lockWaitOracle + lateBy);
});

test("an abandoned run ends the allocation lock wait before its limit", async () => {
  const { allocation, elapsed } = await waitForLock(
    heldLock(),
    () => lateBy,
    (elapsedSoFar) => elapsedSoFar >= 2 * lateBy,
  );
  expect(allocation).toBe("abandoned");
  expect(elapsed).toBeLessThan(lockWaitOracle);
});

test("with every retry woken on time the allocation lock wait wakes every 10 ms and ends at exactly 200 ms", async () => {
  const { allocation, elapsed, wakes } = await waitForLock(heldLock(), () => 0);
  expect(allocation).toBe("capacity");
  expect(elapsed).toBe(lockWaitOracle);
  expect(wakes).toBe(lockWaitOracle / retryIntervalOracle);
});

test("the allocation lock wait arms its last retry for only the time left before its limit", async () => {
  const { allocation, elapsed } = await waitForLock(heldLock(), (wake) =>
    wake === 0 ? 3 : 0,
  );
  expect(allocation).toBe("capacity");
  expect(elapsed).toBe(lockWaitOracle);
});

test("the allocation lock wait tries the lock once even when its limit has passed by the first try", async () => {
  const checks = { count: 0 };
  const { allocation } = await waitForLock(
    freePlace(),
    () => 0,
    () => {
      checks.count += 1;
      if (checks.count === 1) jest.advanceTimersByTime(lockWaitOracle + lateBy);
      return false;
    },
  );
  if (typeof allocation !== "object")
    throw new Error(`The free lock was not taken: ${allocation}.`);
  closeSync(allocation.descriptor);
});

const localHost = createHash("sha256")
  .update(hostname())
  .digest("hex")
  .slice(0, 16);
const foreignHost =
  localHost === "0000000000000000" ? "1111111111111111" : "0000000000000000";

test(
  "unusable diagnostics folder drops first-turn records and leaves none unflushed",
  async () => {
    const unset = await run({
      argv: read,
      tree: tree(),
      script: { records: 3 },
      xdg: false,
      home: false,
    });
    expectSuccess(unset);
    expect(statusOf(unset)).toEqual({
      status: "available",
      file: null,
      sinkFailure: "setup",
      droppedRecords: 3,
      unflushedRecords: 0,
      truncatedRecords: 0,
      countsComplete: true,
      closed: false,
    });

    const where = tree();
    privateParents(where);
    mkdirSync(where.dir);
    chmodSync(where.dir, 0o755);
    const wide = await run({
      argv: read,
      tree: where,
      script: { records: 3 },
    });
    expectSuccess(wide);
    expect(statusOf(wide)).toEqual({
      status: "available",
      file: null,
      sinkFailure: "setup",
      droppedRecords: 3,
      unflushedRecords: 0,
      truncatedRecords: 0,
      countsComplete: true,
      closed: false,
    });
  },
  timeout,
);

test("removeIfPresent rethrows non-ENOENT cleanup errors so allocation reports setup", async () => {
  const place = freePlace();
  const exited = Bun.spawn([process.execPath, "-e", ""], {
    stdin: "ignore",
    stdout: "ignore",
    stderr: "ignore",
  });
  await exited.exited;
  const residue = join(
    place.directory,
    `.allocation-lock.pending-${exited.pid}-${localHost}-0000000000000000`,
  );
  mkdirSync(join(residue, "nested"), { recursive: true, mode: 0o700 });
  const allocation = await allocate(
    place,
    "residue-error",
    nodeIo,
    () => false,
    () => performance.now(),
  );
  if (typeof allocation === "object") closeSync(allocation.descriptor);
  expect(allocation).toBe("setup");
});

test("unlinkIfPresent returns false on non-ENOENT lock-entry errors so allocation reports capacity", async () => {
  const place = freePlace();
  const lock = join(place.directory, ".allocation-lock");
  mkdirSync(join(lock, `owner-99999-${foreignHost}`), {
    recursive: true,
    mode: 0o700,
  });
  const stale = new Date(Date.now() - 10 * 60 * 1000);
  utimesSync(lock, stale, stale);
  const { allocation } = await waitForLock(place, () => 0);
  if (typeof allocation === "object") closeSync(allocation.descriptor);
  expect(allocation).toBe("capacity");
});

const dayMilliseconds = 24 * 60 * 60 * 1000;

function writeClosedFixtureLog(
  dir: string,
  name: string,
  options: {
    readonly devOverride?: number;
    readonly inoOffset?: number;
    readonly sizeOffset?: number;
    readonly ageMilliseconds?: number;
    readonly fileMode?: number;
    readonly markerKind?: "dir-0700" | "dir-0755" | "file" | "symlink";
    readonly hardLinkName?: string;
  } = {},
) {
  const filePath = join(dir, name);
  const content = `${JSON.stringify({ event: "done", name })}\n`;
  writeFileSync(filePath, content, { mode: options.fileMode ?? 0o600 });
  chmodSync(filePath, options.fileMode ?? 0o600);
  if (options.ageMilliseconds !== undefined) {
    const when = new Date(Date.now() - options.ageMilliseconds);
    utimesSync(filePath, when, when);
  }
  if (options.hardLinkName !== undefined)
    linkSync(filePath, join(dir, options.hardLinkName));
  const stats = lstatSync(filePath);
  const dev = options.devOverride ?? stats.dev + 1;
  const ino = stats.ino + (options.inoOffset ?? 0);
  const size = stats.size + (options.sizeOffset ?? 0);
  const markerName = `${name}.closed-${String(dev)}-${String(ino)}-${String(size)}`;
  const markerPath = join(dir, markerName);
  const kind = options.markerKind ?? "dir-0700";
  if (kind === "dir-0700") {
    mkdirSync(markerPath, { mode: 0o700 });
    chmodSync(markerPath, 0o700);
  } else if (kind === "dir-0755") {
    mkdirSync(markerPath, { mode: 0o755 });
    chmodSync(markerPath, 0o755);
  } else if (kind === "file") {
    writeFileSync(markerPath, "", { mode: 0o700 });
  } else {
    const target = join(dir, `symlink-target-${name}`);
    mkdirSync(target, { mode: 0o700 });
    chmodSync(target, 0o700);
    symlinkSync(target, markerPath);
  }
  return { filePath, markerName, markerPath, stats };
}

describe("AC-01 closed markers across device number changes", () => {
  test(
    "AC-01: a folder whose 49 closed markers carry another dev number admits a new run and prunes the oldest",
    async () => {
      const where = tree();
      privateParents(where);
      mkdirSync(where.dir, { mode: 0o700 });
      chmodSync(where.dir, 0o700);
      const fixtures = Array.from({ length: 49 }, (_, index) => {
        const name = `run-${String(index).padStart(2, "0")}.jsonl`;
        const ageMilliseconds =
          index === 0 ? 8 * dayMilliseconds : (49 - index) * 1_000;
        return writeClosedFixtureLog(where.dir, name, { ageMilliseconds });
      });
      const oldest = fixtures[0];
      if (!oldest) throw new Error("Missing oldest fixture.");

      const result = await run({ argv: read, tree: where });
      expectSuccess(result);
      const status = statusOf(result);
      expectAvailable(status);
      expect(get(status, "sinkFailure")).toBeNull();
      const createdFile = get(status, "file");
      expect(typeof createdFile).toBe("string");
      expect(String(createdFile).startsWith(`${where.dir}/`)).toBe(true);

      const after = observe(where.dir);
      const logNames = after.files
        .filter((entry) => entry.name.endsWith(".jsonl"))
        .map((entry) => entry.name);
      expect(logNames).not.toContain("run-00.jsonl");
      expect(after.entries.map((entry) => entry.name)).not.toContain(
        oldest.markerName,
      );
      expect(logNames).toContain("run-01.jsonl");
      expect(logNames).toContain("run-48.jsonl");
      expect(logNames).toHaveLength(49);
    },
    timeout,
  );

  test("AC-01.class: closed marker matching across device numbers holds for arbitrary dev values and still refuses invalid markers or files", async () => {
    for (const devOverride of [0, 1, 16_777_231, 16_777_232, 999_999_999]) {
      const place = freePlace();
      for (let index = 0; index < 10; index += 1)
        writeClosedFixtureLog(place.directory, `ok-${index}.jsonl`, {
          devOverride,
          ageMilliseconds: 1_000,
        });
      const allocation = await allocate(
        place,
        `dev-${devOverride}`,
        nodeIo,
        () => false,
        () => performance.now(),
      );
      if (typeof allocation === "object") closeSync(allocation.descriptor);
      expect(typeof allocation).toBe("object");
    }

    const negativeCases: readonly {
      readonly label: string;
      readonly options: Parameters<typeof writeClosedFixtureLog>[2];
    }[] = [
      { label: "wrong-ino", options: { inoOffset: 1 } },
      { label: "wrong-size", options: { sizeOffset: 1 } },
      { label: "wide-marker-0755", options: { markerKind: "dir-0755" } },
      { label: "file-marker", options: { markerKind: "file" } },
      { label: "symlink-marker", options: { markerKind: "symlink" } },
      { label: "wide-log-0644", options: { fileMode: 0o644 } },
    ];
    for (const item of negativeCases) {
      const place = freePlace();
      for (let index = 0; index < 10; index += 1)
        writeClosedFixtureLog(place.directory, `bad-${index}.jsonl`, {
          ageMilliseconds: 1_000,
          ...item.options,
        });
      const allocation = await allocate(
        place,
        `neg-${item.label}`,
        nodeIo,
        () => false,
        () => performance.now(),
      );
      if (typeof allocation === "object") closeSync(allocation.descriptor);
      expect({ case: item.label, allocation }).toEqual({
        case: item.label,
        allocation: "capacity",
      });
    }

    const linkedPlace = freePlace();
    for (let index = 0; index < 5; index += 1)
      writeClosedFixtureLog(linkedPlace.directory, `linked-${index}.jsonl`, {
        ageMilliseconds: 1_000,
        hardLinkName: `alias-${index}.jsonl`,
      });
    const linkedAllocation = await allocate(
      linkedPlace,
      "neg-hard-link",
      nodeIo,
      () => false,
      () => performance.now(),
    );
    if (typeof linkedAllocation === "object")
      closeSync(linkedAllocation.descriptor);
    expect(linkedAllocation).toBe("capacity");
  });
});

function writeUnmatchedLogs(
  dir: string,
  count: number,
  ageMilliseconds: number,
): readonly string[] {
  const when = new Date(Date.now() - ageMilliseconds);
  const names: string[] = [];
  for (let index = 0; index < count; index += 1) {
    const name = `unmatched-${String(index).padStart(2, "0")}.jsonl`;
    const filePath = join(dir, name);
    writeFileSync(filePath, `${JSON.stringify({ event: "open", index })}\n`, {
      mode: 0o600,
    });
    chmodSync(filePath, 0o600);
    utimesSync(filePath, when, when);
    names.push(name);
  }
  return names;
}

describe("AC-02 unmatched logs older than pruneAgeMilliseconds", () => {
  test(
    "AC-02: an unmatched log older than the prune age stops blocking allocation while a younger unmatched log still counts",
    async () => {
      const oldTree = tree();
      privateParents(oldTree);
      mkdirSync(oldTree.dir, { mode: 0o700 });
      chmodSync(oldTree.dir, 0o700);
      const oldNames = writeUnmatchedLogs(oldTree.dir, 10, 8 * dayMilliseconds);
      const admitted = await run({ argv: read, tree: oldTree });
      expectSuccess(admitted);
      const admittedStatus = statusOf(admitted);
      expectAvailable(admittedStatus);
      expect(get(admittedStatus, "sinkFailure")).toBeNull();
      expect(typeof get(admittedStatus, "file")).toBe("string");
      const survivingOld = observe(oldTree.dir).files.map(
        (entry) => entry.name,
      );
      for (const name of oldNames) expect(survivingOld).toContain(name);

      const youngTree = tree();
      privateParents(youngTree);
      mkdirSync(youngTree.dir, { mode: 0o700 });
      chmodSync(youngTree.dir, 0o700);
      const youngNames = writeUnmatchedLogs(
        youngTree.dir,
        10,
        6 * dayMilliseconds,
      );
      const blocked = await run({ argv: read, tree: youngTree });
      expectSuccess(blocked);
      const blockedStatus = statusOf(blocked);
      expectAvailable(blockedStatus);
      expect(get(blockedStatus, "sinkFailure")).toBe("capacity");
      expect(get(blockedStatus, "file")).toBeNull();
      expect(
        observe(youngTree.dir)
          .files.map((entry) => entry.name)
          .sort(),
      ).toEqual([...youngNames].sort());
    },
    timeout,
  );

  test("AC-02.class: unmatched log charge flips strictly above pruneAgeMilliseconds", async () => {
    const pruneAgeOracle = 7 * dayMilliseconds;
    const cases: readonly {
      readonly label: string;
      readonly ageMilliseconds: number;
      readonly expected: "admitted" | "capacity";
    }[] = [
      { label: "fresh", ageMilliseconds: 0, expected: "capacity" },
      {
        label: "one-day",
        ageMilliseconds: dayMilliseconds,
        expected: "capacity",
      },
      {
        label: "just-under-prune-age",
        ageMilliseconds: pruneAgeOracle - 60_000,
        expected: "capacity",
      },
      {
        label: "just-over-prune-age",
        ageMilliseconds: pruneAgeOracle + 60_000,
        expected: "admitted",
      },
      {
        label: "fourteen-days",
        ageMilliseconds: 14 * dayMilliseconds,
        expected: "admitted",
      },
    ];
    for (const item of cases) {
      const place = freePlace();
      const planted = writeUnmatchedLogs(
        place.directory,
        10,
        item.ageMilliseconds,
      );
      const allocation = await allocate(
        place,
        `age-${item.label}`,
        nodeIo,
        () => false,
        () => performance.now(),
      );
      if (typeof allocation === "object") closeSync(allocation.descriptor);
      const actual = typeof allocation === "object" ? "admitted" : allocation;
      expect({ case: item.label, actual }).toEqual({
        case: item.label,
        actual: item.expected,
      });
      const kept = observe(place.directory).files.map((entry) => entry.name);
      for (const name of planted) expect(kept).toContain(name);
    }
  });

  test(
    "AC-02.file-cap: 50 unmatched logs older than the prune age are pruned oldest-first to admit a new run",
    async () => {
      const capTree = tree();
      privateParents(capTree);
      mkdirSync(capTree.dir, { mode: 0o700 });
      chmodSync(capTree.dir, 0o700);
      for (let index = 0; index < 50; index += 1) {
        const name = `unmatched-${String(index).padStart(2, "0")}.jsonl`;
        const filePath = join(capTree.dir, name);
        writeFileSync(
          filePath,
          `${JSON.stringify({ event: "old", index })}\n`,
          {
            mode: 0o600,
          },
        );
        chmodSync(filePath, 0o600);
        const when = new Date(
          Date.now() - (8 * dayMilliseconds + (50 - index) * 1_000),
        );
        utimesSync(filePath, when, when);
      }

      const admitted = await run({ argv: read, tree: capTree });
      expectSuccess(admitted);
      const status = statusOf(admitted);
      expectAvailable(status);
      expect(get(status, "sinkFailure")).toBeNull();
      expect(typeof get(status, "file")).toBe("string");

      const logNames = observe(capTree.dir)
        .files.filter((entry) => entry.name.endsWith(".jsonl"))
        .map((entry) => entry.name);
      expect(logNames).not.toContain("unmatched-00.jsonl");
      expect(logNames).toContain("unmatched-01.jsonl");
      expect(logNames).toContain("unmatched-49.jsonl");
      expect(logNames).toHaveLength(50);
    },
    timeout,
  );

  test("AC-02.prune-safety: stale unmatched pruning refuses non-0600, hard-linked, and under-prune-age logs at the 50-file cap", async () => {
    const oldWhen = new Date(Date.now() - 8 * dayMilliseconds);

    const widePlace = freePlace();
    for (let index = 0; index < 50; index += 1) {
      const filePath = join(
        widePlace.directory,
        `wide-${String(index).padStart(2, "0")}.jsonl`,
      );
      writeFileSync(filePath, "{}\n", { mode: 0o644 });
      chmodSync(filePath, 0o644);
      utimesSync(filePath, oldWhen, oldWhen);
    }
    const wideResult = await allocate(
      widePlace,
      "cap-wide",
      nodeIo,
      () => false,
      () => performance.now(),
    );
    if (typeof wideResult === "object") closeSync(wideResult.descriptor);
    expect(wideResult).toBe("capacity");
    expect(observe(widePlace.directory).files).toHaveLength(50);

    const linkedPlace = freePlace();
    for (let index = 0; index < 25; index += 1) {
      const filePath = join(
        linkedPlace.directory,
        `linked-${String(index).padStart(2, "0")}.jsonl`,
      );
      writeFileSync(filePath, "{}\n", { mode: 0o600 });
      chmodSync(filePath, 0o600);
      utimesSync(filePath, oldWhen, oldWhen);
      linkSync(
        filePath,
        join(
          linkedPlace.directory,
          `alias-${String(index).padStart(2, "0")}.jsonl`,
        ),
      );
    }
    const linkedResult = await allocate(
      linkedPlace,
      "cap-linked",
      nodeIo,
      () => false,
      () => performance.now(),
    );
    if (typeof linkedResult === "object") closeSync(linkedResult.descriptor);
    expect(linkedResult).toBe("capacity");
    expect(observe(linkedPlace.directory).files).toHaveLength(50);

    const youngPlace = freePlace();
    writeUnmatchedLogs(youngPlace.directory, 50, 6 * dayMilliseconds);
    const youngResult = await allocate(
      youngPlace,
      "cap-young",
      nodeIo,
      () => false,
      () => performance.now(),
    );
    if (typeof youngResult === "object") closeSync(youngResult.descriptor);
    expect(youngResult).toBe("capacity");
    expect(observe(youngPlace.directory).files).toHaveLength(50);
  });
});
