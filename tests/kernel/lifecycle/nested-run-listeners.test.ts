import { existsSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import {
  createProcessHostGroup,
  processHost,
  stopBoundMilliseconds,
} from "../../../kernel/src/kernel/process-host.ts";
import type {
  ProcessHost,
  StopSignal,
} from "../../../kernel/src/kernel/process-types.ts";
import { testFolder } from "../../support/test-folder.ts";
import { spawnBounded } from "../kernel-repair/swarm-process.ts";
import { exitWithin, launch, release, text } from "./harness.ts";
import { stopBound, tolerance } from "./oracle.ts";
import { killMarked, listenerCounts, markedPids } from "./recording-host.ts";

const nestedCli = fileURLToPath(
  new URL("fixtures/nested-run-cli.ts", import.meta.url),
);
const spawnTimeout = 15_000;
const closeAfterBytes = 100;

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function fakeHostGroup() {
  let installed = 0;
  let active:
    | {
        readonly onSignal: (signal: StopSignal) => void;
        readonly onCrash: (error: unknown) => void;
      }
    | undefined;
  const exits: number[] = [];
  const timers: (() => void)[] = [];
  const group = createProcessHostGroup({
    install(handlers) {
      installed += 1;
      active = handlers;
    },
    uninstall() {
      installed -= 1;
      active = undefined;
    },
    exit(code) {
      exits.push(code);
    },
    setTimer(fire) {
      timers.push(fire);
      return () => {
        const index = timers.indexOf(fire);
        if (index >= 0) timers.splice(index, 1);
      };
    },
    stopBoundMilliseconds,
  });
  return {
    group,
    exits,
    timers,
    installedCount: () => installed,
    sendSignal: (signal: StopSignal) => active?.onSignal(signal),
    sendCrash: (error: unknown) => active?.onCrash(error),
  };
}

function runSignalPropertyTrial(next: () => number): void {
  const harness = fakeHostGroup();
  const hostCount = 6;
  const hosts = Array.from({ length: hostCount }, () => harness.group.create());
  const subscribed = new Set<number>();
  const heard = new Map<number, StopSignal[]>();
  for (let step = 0; step < 30; step++) {
    const index = Math.floor(next() * hostCount);
    const host = hosts[index];
    if (!host) throw new Error("Missing host.");
    if (next() < 0.55) {
      const log: StopSignal[] = [];
      heard.set(index, log);
      host.onSignal((signal) => log.push(signal));
      host.onCrash(() => undefined);
      subscribed.add(index);
    } else {
      host.release();
      subscribed.delete(index);
      heard.delete(index);
    }
    expect(harness.installedCount()).toBe(subscribed.size > 0 ? 1 : 0);
  }
  if (subscribed.size > 0) {
    const signal: StopSignal = next() < 0.5 ? "SIGINT" : "SIGTERM";
    const expectedCode = signal === "SIGINT" ? 130 : 143;
    harness.sendSignal(signal);
    for (const id of subscribed) expect(heard.get(id)).toEqual([signal]);
    const ids = [...subscribed];
    const crashOne = next() < 0.4;
    for (let position = 0; position < ids.length; position++) {
      const id = ids[position];
      const host = id === undefined ? undefined : hosts[id];
      if (!host) throw new Error("Missing subscribed host.");
      expect(harness.exits).toEqual([]);
      if (crashOne && position === 0) host.requestExit({ kind: "crashed" });
      else host.requestExit({ kind: "stopped", code: expectedCode });
    }
    expect(harness.exits).toEqual([crashOne ? 1 : expectedCode]);
    expect(harness.timers).toEqual([]);
  }
  for (const host of hosts) host.release();
  expect(harness.installedCount()).toBe(0);
}

type DeliveryAction = "ack-and-release" | "release-only" | "ack-only" | "defer";

function pickDeliveryAction(roll: number): DeliveryAction {
  if (roll < 0.3) return "ack-and-release";
  if (roll < 0.5) return "release-only";
  if (roll < 0.75) return "ack-only";
  return "defer";
}

function wireDeliverySubscriber(
  host: ReturnType<ReturnType<typeof fakeHostGroup>["group"]["create"]>,
  mode:
    | { readonly kind: "stop"; readonly code: number }
    | { readonly kind: "crash" },
  action: DeliveryAction,
): void {
  const react = () => {
    if (action === "ack-and-release" || action === "ack-only") {
      host.requestExit(
        mode.kind === "crash"
          ? { kind: "crashed" }
          : { kind: "stopped", code: mode.code },
      );
    }
    if (action === "ack-and-release" || action === "release-only") {
      host.release();
    }
  };
  if (mode.kind === "crash") host.onCrash(react);
  else host.onSignal(react);
}

function runDeliveryReleaseTrial(next: () => number): void {
  const harness = fakeHostGroup();
  const isCrash = next() < 0.5;
  const signal: StopSignal = next() < 0.5 ? "SIGINT" : "SIGTERM";
  const expectedCode = isCrash ? 1 : signal === "SIGINT" ? 130 : 143;
  const mode = isCrash
    ? ({ kind: "crash" } as const)
    : ({ kind: "stop", code: expectedCode } as const);
  const count = 1 + Math.floor(next() * 5);
  const hosts = Array.from({ length: count }, () => harness.group.create());
  const actions = hosts.map(() => pickDeliveryAction(next()));
  hosts.forEach((host, index) => {
    const action = actions[index];
    if (action) wireDeliverySubscriber(host, mode, action);
  });
  if (isCrash) harness.sendCrash(new Error("boom"));
  else harness.sendSignal(signal);
  const anyAcked = actions.some(
    (action) => action === "ack-and-release" || action === "ack-only",
  );
  const deferredHosts = hosts.filter(
    (_host, index) => actions[index] === "defer",
  );
  if (deferredHosts.length === 0) {
    expect(harness.exits).toEqual(anyAcked ? [expectedCode] : []);
    expect(harness.timers).toEqual([]);
  } else {
    for (const host of deferredHosts) {
      expect(harness.exits).toEqual([]);
      expect(harness.timers).toHaveLength(1);
      host.requestExit(
        isCrash ? { kind: "crashed" } : { kind: "stopped", code: expectedCode },
      );
    }
    expect(harness.exits).toEqual([expectedCode]);
    expect(harness.timers).toEqual([]);
  }
  for (const host of hosts) host.release();
  expect(harness.installedCount()).toBe(0);
}

describe("nested in-process runs share process listeners with an outer runProcess run", () => {
  test(
    "after a nested in-process run settles, the outer run still ignores stdout EPIPE and keeps its own exit code",
    async () => {
      const ran = await spawnBounded(
        [process.execPath, nestedCli, "epipe", "--json"],
        { closeStdoutAfterBytes: closeAfterBytes },
      );
      expect(ran.signal).toBeUndefined();
      expect(ran.stdout.length).toBe(closeAfterBytes);
      expect(ran.exit).toBe(3);
      expect(ran.stderr).toBe("");
    },
    spawnTimeout,
  );

  test(
    "after a nested in-process run settles, SIGINT still stops the outer run with 130 after its stopped work completes",
    async () => {
      const launched = await launch({
        script: nestedCli,
        argv: ["sigint-after-settle", "--json"],
      });
      try {
        await launched.barrier("ready");
        launched.signal("SIGINT");
        const observed = await exitWithin(launched);
        expect(observed.signal).toBeNull();
        expect(observed.code).toBe(130);
        expect(observed.ledger).toContain("outer-stopped");
      } finally {
        await release(launched);
      }
    },
    spawnTimeout,
  );

  test(
    "when SIGINT arrives while both runs are in flight, the outer run writes its stopped result before the process exits",
    async () => {
      const launched = await launch({
        script: nestedCli,
        argv: ["sigint-nested", "--json"],
      });
      try {
        await launched.barrier("ready");
        launched.signal("SIGINT");
        const observed = await exitWithin(launched);
        const stoppedFile = `${launched.ledgerPath}.stopped`;
        expect(observed.signal).toBeNull();
        expect(observed.code).toBe(130);
        expect(observed.ledger).toContain("outer-stopped:stopped");
        expect(existsSync(stoppedFile)).toBe(true);
        expect(readFileSync(stoppedFile, "utf8")).toBe(
          "outer-stopped:stopped:SIGINT\n",
        );
      } finally {
        await release(launched);
      }
    },
    spawnTimeout,
  );

  test(
    "in the nested case, a second SIGINT exits at once without waiting for the stop bound",
    async () => {
      const launched = await launch({
        script: nestedCli,
        argv: ["sigint-nested-second", "--json"],
      });
      try {
        await launched.barrier("ready");
        launched.signal("SIGINT");
        await launched.barrier("first-sigint");
        const secondSentAt = launched.signal("SIGINT");
        const observed = await exitWithin(launched);
        expect(observed.signal).toBeNull();
        expect(observed.code).toBe(130);
        expect(observed.exitedAt - secondSentAt).toBeLessThan(tolerance);
      } finally {
        await release(launched);
      }
    },
    spawnTimeout,
  );

  test(
    "with a silent host subscribed, a second SIGINT exits at once without waiting for the stop bound",
    async () => {
      const launched = await launch({
        script: nestedCli,
        argv: ["silent-host", "--json"],
      });
      try {
        await launched.barrier("ready");
        launched.signal("SIGINT");
        await launched.barrier("outer-stopped");
        const secondSentAt = launched.signal("SIGINT");
        const observed = await exitWithin(launched);
        expect(observed.signal).toBeNull();
        expect(observed.code).toBe(130);
        expect(observed.exitedAt - secondSentAt).toBeLessThan(tolerance);
      } finally {
        await release(launched);
      }
    },
    spawnTimeout,
  );

  test(
    "when a nested crash happens while an in-process onCrash is running, the process waits for onCrash, writes no success envelope, and exits 1",
    async () => {
      const launched = await launch({
        script: nestedCli,
        argv: ["crash-nested", "--json"],
      });
      try {
        const observed = await exitWithin(launched);
        expect(observed.signal).toBeNull();
        expect(observed.code).toBe(1);
        expect(observed.ledger).toContain("oncrash-start");
        expect(observed.ledger).toContain("oncrash-end");
        expect(text(observed.stdout)).toBe("");
      } finally {
        await release(launched);
      }
    },
    spawnTimeout,
  );

  test(
    "after a nested in-process run settles, an uncaught error still kills the outer run's program and writes its emergency record",
    async () => {
      const tempDir = testFolder("kernel-nested-crash-");
      const emergencyPath = join(tempDir, "emergency.json");
      const marker = `FX-NESTED-CRASH-${crypto.randomUUID()}`;
      const launched = await launch({
        script: nestedCli,
        argv: ["crash-after-settle", "--json"],
        env: {
          NESTED_EMERGENCY: emergencyPath,
          NESTED_MARKER: marker,
        },
      });
      try {
        const observed = await exitWithin(launched);
        expect(observed.signal).toBeNull();
        expect(observed.code).toBe(1);
        expect(existsSync(emergencyPath)).toBe(true);
        expect(JSON.parse(readFileSync(emergencyPath, "utf8"))).toMatchObject({
          commandIdentity: "outer.crash-after-settle",
          phase: "handler-entered",
        });
        expect(markedPids(marker)).toEqual([]);
      } finally {
        await release(launched);
        killMarked(marker);
        await rm(tempDir, { recursive: true, force: true });
      }
    },
    spawnTimeout,
  );

  test(
    "a subscribed host that never asks to exit does not hold the process past the stop bound",
    async () => {
      const launched = await launch({
        script: nestedCli,
        argv: ["silent-host", "--json"],
      });
      try {
        await launched.barrier("ready");
        const sentAt = launched.signal("SIGINT");
        const observed = await exitWithin(
          launched,
          stopBound + tolerance + 1_000,
        );
        expect(observed.signal).toBeNull();
        expect(observed.code).toBe(130);
        expect(observed.ledger).toContain("outer-stopped");
        expect(observed.exitedAt - sentAt).toBeLessThanOrEqual(
          stopBound + tolerance,
        );
      } finally {
        await release(launched);
      }
    },
    spawnTimeout,
  );

  test(
    "two overlapping in-process entries sharing one onCrash listener call it once on crash",
    async () => {
      const launched = await launch({
        script: nestedCli,
        argv: ["shared-on-crash", "--json"],
      });
      try {
        const observed = await exitWithin(launched);
        expect(observed.signal).toBeNull();
        expect(observed.code).toBe(1);
        expect(
          observed.ledger.filter((line) => line === "shared-on-crash"),
        ).toEqual(["shared-on-crash"]);
      } finally {
        await release(launched);
      }
    },
    spawnTimeout,
  );

  test("property: random subscribes and releases across hosts keep real process listeners installed exactly while some host is subscribed", () => {
    const before = listenerCounts();
    const next = mulberry32(0x3310c0de);
    const hostCount = 6;
    const hosts: ProcessHost[] = Array.from({ length: hostCount }, () =>
      processHost(),
    );
    const subscribed = new Set<number>();
    try {
      for (let step = 0; step < 80; step++) {
        const index = Math.floor(next() * hostCount);
        const host = hosts[index];
        if (!host) throw new Error("Missing host.");
        if (next() < 0.5) {
          host.onSignal(() => undefined);
          host.onCrash(() => undefined);
          subscribed.add(index);
        } else {
          host.release?.();
          subscribed.delete(index);
        }
        const delta = subscribed.size > 0 ? 1 : 0;
        expect(listenerCounts()).toEqual({
          uncaughtException: before.uncaughtException + delta,
          unhandledRejection: before.unhandledRejection + delta,
          SIGINT: before.SIGINT + delta,
          SIGTERM: before.SIGTERM + delta,
          stdoutError: before.stdoutError + delta,
          stderrError: before.stderrError + delta,
        });
      }
    } finally {
      for (const host of hosts) host.release?.();
    }
    expect(listenerCounts()).toEqual(before);
  });

  test("property: random subscribes, releases, and signals deliver every signal to every subscribed host and exit once", () => {
    const next = mulberry32(0x3310beef);
    for (let trial = 0; trial < 20; trial++) runSignalPropertyTrial(next);
  });

  test("when the only subscriber acknowledges a stop and releases during delivery, the group still exits once", () => {
    const harness = fakeHostGroup();
    const host = harness.group.create();
    host.onSignal(() => {
      host.requestExit({ kind: "stopped", code: 130 });
      host.release();
    });
    harness.sendSignal("SIGINT");
    expect(harness.exits).toEqual([130]);
    expect(harness.timers).toEqual([]);
    expect(harness.installedCount()).toBe(0);
  });

  test("when the only subscriber acknowledges a crash and releases during delivery, the group still exits 1", () => {
    const harness = fakeHostGroup();
    const host = harness.group.create();
    host.onCrash(() => {
      host.requestExit({ kind: "crashed" });
      host.release();
    });
    harness.sendCrash(new Error("boom"));
    expect(harness.exits).toEqual([1]);
    expect(harness.timers).toEqual([]);
    expect(harness.installedCount()).toBe(0);
  });

  test("a released subscriber's acknowledgement does not exit early while another subscriber is still subscribed and not ready", () => {
    const harness = fakeHostGroup();
    const first = harness.group.create();
    const second = harness.group.create();
    const secondSignals: StopSignal[] = [];
    first.onSignal(() => {
      first.requestExit({ kind: "stopped", code: 130 });
      first.release();
    });
    second.onSignal((signal) => {
      secondSignals.push(signal);
    });
    harness.sendSignal("SIGINT");
    expect(secondSignals).toEqual(["SIGINT"]);
    expect(harness.exits).toEqual([]);
    expect(harness.timers).toHaveLength(1);
    expect(harness.installedCount()).toBe(1);
    second.requestExit({ kind: "stopped", code: 130 });
    expect(harness.exits).toEqual([130]);
    expect(harness.timers).toEqual([]);
    second.release();
    expect(harness.installedCount()).toBe(0);
  });

  test("a released subscriber's crash acknowledgement does not exit early while another subscriber is still subscribed and not ready", () => {
    const harness = fakeHostGroup();
    const first = harness.group.create();
    const second = harness.group.create();
    const secondCrashes: unknown[] = [];
    first.onCrash(() => {
      first.requestExit({ kind: "crashed" });
      first.release();
    });
    second.onCrash((error) => {
      secondCrashes.push(error);
    });
    const failure = new Error("boom");
    harness.sendCrash(failure);
    expect(secondCrashes).toEqual([failure]);
    expect(harness.exits).toEqual([]);
    expect(harness.timers).toHaveLength(1);
    expect(harness.installedCount()).toBe(1);
    second.requestExit({ kind: "crashed" });
    expect(harness.exits).toEqual([1]);
    expect(harness.timers).toEqual([]);
    second.release();
    expect(harness.installedCount()).toBe(0);
  });

  test("property: random in-delivery acknowledgements and releases exit once when all remaining subscribers are ready and never exit early", () => {
    const next = mulberry32(0x3310cafe);
    for (let trial = 0; trial < 40; trial++) runDeliveryReleaseTrial(next);
  });
});
