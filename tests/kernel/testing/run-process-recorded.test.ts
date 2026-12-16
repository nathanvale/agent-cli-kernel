import { fileURLToPath } from "node:url";
import { describe, expect, test } from "bun:test";
import {
  command,
  contractFor,
  emptyInput,
  runInProcess,
  unchangedEffects,
} from "agent-cli-kernel";
import { programsAddon } from "agent-cli-kernel/addons/programs";
import {
  readProcessResult,
  runProcessRecorded,
  type RecordedRun,
} from "agent-cli-kernel/testing";
import {
  createRecordedHost,
  recordedStreamCapBytes,
} from "../../../kernel/src/kernel/recorded-host.ts";
import { spawnBounded } from "../kernel-repair/swarm-process.ts";
import { deferred } from "../lifecycle/recording-host.ts";
import { recordedParityContract } from "./fixtures/recorded-parity-cli.ts";

const parityCli = fileURLToPath(
  new URL("fixtures/recorded-parity-cli.ts", import.meta.url),
);
const selfExitCli = fileURLToPath(
  new URL("fixtures/recorded-self-exit-cli.ts", import.meta.url),
);
const childBound = 4_000;
const spawnTimeout = 15_000;
const propertyTimeout = 45_000;
const parityEnv = { COLUMNS: "80", NO_OSC_STATUS: "1" } as const;

function listenerCounts() {
  return {
    uncaughtException: process.listenerCount("uncaughtException"),
    unhandledRejection: process.listenerCount("unhandledRejection"),
    SIGINT: process.listenerCount("SIGINT"),
    SIGTERM: process.listenerCount("SIGTERM"),
    stdoutError: process.stdout.listenerCount("error"),
    stderrError: process.stderr.listenerCount("error"),
  };
}

function seededRandom(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let value = Math.imul(state ^ (state >>> 15), 1 | state);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function pick<T>(next: () => number, values: readonly [T, ...T[]]): T {
  const index = Math.floor(next() * values.length);
  return values[index] ?? values[0];
}

function generateParityArgv(count: number, seed: number): readonly string[][] {
  const next = seededRandom(seed);
  const limits = ["1", "2", "3", "9"] as const;
  const labels = ["plain", "café ☕ 🚀", "row-1"] as const;
  const ids = ["alpha", "beta", "missing", "unknown-42"] as const;
  const kinds = [
    "list",
    "show",
    "help",
    "version",
    "unknown",
    "bad-flag",
  ] as const;
  const cases: string[][] = [];
  for (let index = 0; index < count; index += 1) {
    const kind = pick(next, kinds);
    const argv: string[] = [];
    switch (kind) {
      case "list":
        argv.push("list");
        if (next() < 0.6) argv.push("--limit", pick(next, limits));
        if (next() < 0.6) argv.push("--label", pick(next, labels));
        break;
      case "show":
        argv.push("show");
        if (next() < 0.85) argv.push("--id", pick(next, ids));
        break;
      case "help":
        if (next() < 0.5) argv.push("--help");
        else argv.push(pick(next, ["list", "show"]), "--help");
        break;
      case "version":
        argv.push("--version");
        break;
      case "unknown":
        argv.push("no-such-command");
        break;
      case "bad-flag":
        argv.push("list", "--unknown-flag");
        break;
    }
    if (next() < 0.35) argv.push("--json");
    cases.push(argv);
  }
  return cases;
}

async function assertParityWithSpawned(
  argv: readonly string[],
  env: {
    readonly COLUMNS?: string;
    readonly NO_OSC_STATUS?: string;
  } = parityEnv,
): Promise<RecordedRun> {
  const recorded = await runProcessRecorded(recordedParityContract)(argv, {
    env,
  });
  const spawned = await spawnBounded([process.execPath, parityCli, ...argv], {
    env: { ...process.env, ...env },
    boundMilliseconds: childBound,
  });
  expect(recorded.exitCode).toBe(spawned.exit);
  expect(recorded.stderr).toBe(spawned.stderr);
  if (argv.includes("--json")) {
    const recordedReading = await readProcessResult(
      recordedParityContract,
      recorded,
    );
    const spawnedReading = await readProcessResult(recordedParityContract, {
      exitCode: spawned.exit,
      stdout: spawned.stdout,
      stderr: spawned.stderr,
    });
    expect(recordedReading.kind).toBe("valid");
    expect(spawnedReading.kind).toBe("valid");
    if (recordedReading.kind !== "valid" || spawnedReading.kind !== "valid")
      throw new Error("Expected valid readings.");
    expect(
      recorded.stdout.replace(recordedReading.envelope.result.runId, "<runId>"),
    ).toBe(
      spawned.stdout.replace(spawnedReading.envelope.result.runId, "<runId>"),
    );
  } else {
    expect(recorded.stdout).toBe(spawned.stdout);
  }
  return recorded;
}

describe("runProcessRecorded", () => {
  test("agent-cli-kernel/testing exports only readProcessResult and runProcessRecorded", async () => {
    const mod = await import("agent-cli-kernel/testing");
    expect(Object.keys(mod).sort()).toEqual([
      "readProcessResult",
      "runProcessRecorded",
    ]);
  });

  test("rejects a non-contract with the runProcessRecorded contract message", () => {
    expect(() => Reflect.apply(runProcessRecorded, undefined, [{}])).toThrow(
      "runProcessRecorded needs a contract built by contractFor.",
    );
  });

  for (const [label, argv] of [
    ["plain success with renderer", ["list"]],
    ["plain success with multibyte label", ["list", "--label", "café ☕ 🚀"]],
    ["refusal to stderr", ["show", "--id", "missing"]],
    ["root --help", ["--help"]],
    ["command --help", ["show", "--help"]],
    ["--json success", ["show", "--id", "alpha", "--json"]],
    ["--json refusal", ["show", "--id", "missing", "--json"]],
  ] as const)
    test(
      `matches spawned runProcess byte-for-byte for ${label}`,
      async () => {
        await assertParityWithSpawned(argv);
      },
      spawnTimeout,
    );

  test(
    "matches spawned runProcess across seeded random argv combinations",
    async () => {
      const cases = generateParityArgv(16, 0x5eed0308);
      for (const argv of cases) await assertParityWithSpawned(argv);
    },
    propertyTimeout,
  );

  test(
    "child fixture guards process globals, runs runProcessRecorded, and exits on its own with code 0",
    async () => {
      const ran = await spawnBounded([process.execPath, selfExitCli], {
        env: { ...process.env },
        boundMilliseconds: childBound,
      });
      expect(ran.exit).toBe(0);
      expect(ran.stderr).toBe("");
      expect(JSON.parse(ran.stdout)).toEqual({
        tripped: [],
        exitCodeUnchanged: true,
        exitCodeAfter: null,
        listenersUnchanged: true,
        okExit: 0,
        refusedExit: 3,
        statusHasOsc: true,
      });
    },
    spawnTimeout,
  );

  test("overlapping recorded runs share nothing and attach no process listeners", async () => {
    const before = listenerCounts();
    const gate = deferred();
    const hold = command({
      identity: "overlap.hold",
      route: ["hold"],
      summary: "Hold until released.",
      input: emptyInput,
      capabilities: {},
      run: async (_input, context) => {
        await gate.promise;
        return context.result(
          { commandIdentity: "overlap.hold", causeCode: "SUCCESS_UNCHANGED" },
          { message: "Held.", data: null, effects: unchangedEffects },
        );
      },
    });
    const quick = command({
      identity: "overlap.quick",
      route: ["quick"],
      summary: "Return immediately.",
      input: emptyInput,
      capabilities: {},
      run: (_input, context) =>
        context.result(
          { commandIdentity: "overlap.quick", causeCode: "SUCCESS_UNCHANGED" },
          { message: "Quick.", data: null, effects: unchangedEffects },
        ),
    });
    const contract = contractFor({ cli: "overlap", commands: [hold, quick] });
    const run = runProcessRecorded(contract);
    const heldPromise = run(["hold"]);
    try {
      expect(listenerCounts()).toEqual(before);
      const quickResult = await run(["quick"]);
      expect(quickResult).toEqual({
        exitCode: 0,
        stdout: "Quick.\n",
        stderr: "",
      });
      expect(listenerCounts()).toEqual(before);
    } finally {
      gate.resolve();
    }
    const heldResult = await heldPromise;
    expect(heldResult).toEqual({
      exitCode: 0,
      stdout: "Held.\n",
      stderr: "",
    });
    expect(listenerCounts()).toEqual(before);
  });

  test("decodes multibyte UTF-8 characters split across two writes on stdout and stderr", async () => {
    const recorded = createRecordedHost({}, 64);
    await recorded.host.write("stdout", new Uint8Array([0xf0, 0x9f]));
    await recorded.host.write("stdout", new Uint8Array([0x98, 0x80]));
    await recorded.host.write("stderr", new Uint8Array([0xe2]));
    await recorded.host.write("stderr", new Uint8Array([0x82, 0xac, 0xff]));
    recorded.host.exit(0);
    expect(recorded.finish(0)).toEqual({
      exitCode: 0,
      stdout: "😀",
      stderr: "€\uFFFD",
    });
  });

  test("accepts stdout right at the per-stream byte cap and rejects one byte past it naming cap and stream", async () => {
    const makeContract = (size: number) => {
      const emit = command({
        identity: "cap.emit",
        route: ["emit"],
        summary: "Emit a fixed number of bytes.",
        input: emptyInput,
        capabilities: {},
        run: (_input, context) =>
          context.result(
            { commandIdentity: "cap.emit", causeCode: "SUCCESS_UNCHANGED" },
            {
              message: "ok",
              data: "a".repeat(size),
              effects: unchangedEffects,
            },
          ),
      });
      return contractFor({ cli: "cap", commands: [emit] });
    };

    const baseline = await runProcessRecorded(makeContract(0))([
      "emit",
      "--json",
    ]);
    const payloadBudget =
      recordedStreamCapBytes - Buffer.byteLength(baseline.stdout, "utf8");

    const atCap = await runProcessRecorded(makeContract(payloadBudget))([
      "emit",
      "--json",
    ]);
    expect(atCap.exitCode).toBe(0);
    expect(Buffer.byteLength(atCap.stdout, "utf8")).toBe(
      recordedStreamCapBytes,
    );

    let overflowError: unknown;
    try {
      await runProcessRecorded(makeContract(payloadBudget + 1))([
        "emit",
        "--json",
      ]);
    } catch (error) {
      overflowError = error;
    }
    expect(overflowError).toBeInstanceOf(Error);
    expect(overflowError instanceof Error ? overflowError.message : "").toBe(
      `Recorded stdout exceeded the ${String(recordedStreamCapBytes)}-byte cap.`,
    );
  });

  test("rejects stderr one byte past the per-stream byte cap naming cap and stream", async () => {
    const recorded = createRecordedHost({}, 8);
    expect(await recorded.host.write("stderr", new Uint8Array(8))).toBe(true);
    expect(await recorded.host.write("stderr", new Uint8Array(1))).toBe(false);
    recorded.host.exit(0);
    expect(() => recorded.finish(0)).toThrow(
      "Recorded stderr exceeded the 8-byte cap.",
    );
  });

  test("rejects when returned exit code and host-recorded exit code disagree, naming both", () => {
    const disagreed = createRecordedHost({}, 64);
    disagreed.host.exit(2);
    expect(() => disagreed.finish(0)).toThrow(
      "Recorded run exit code mismatch: run returned 0, host recorded 2.",
    );

    const drained = createRecordedHost({}, 64);
    drained.host.exitWhenDrained(3);
    expect(() => drained.finish(0)).toThrow(
      "Recorded run exit code mismatch: run returned 0, host recorded 3.",
    );

    const missing = createRecordedHost({}, 64);
    expect(() => missing.finish(0)).toThrow(
      "Recorded run exit code mismatch: run returned 0, host recorded none.",
    );
  });

  test("withholds raw passthrough just like runInProcess", async () => {
    const raw = command({
      identity: "rp.pass",
      route: ["pass"],
      summary: "Attempt inherited stdio.",
      stdio: "raw-passthrough",
      input: emptyInput,
      capabilities: { programs: true },
      run: async (_input, context) => {
        try {
          await context.programs.inspect({
            executable: contract.boundary.path("/bin/sh"),
            args: ["-c", "printf raw-bypass"],
            stdio: "inherit",
            timeoutMilliseconds: 5_000,
            outputLimitBytes: 1024,
            shutdownMilliseconds: 200,
          });
          return context.result(
            { commandIdentity: "rp.pass", causeCode: "SUCCESS_UNCHANGED" },
            {
              message: "Inherited.",
              data: { inherited: true },
              effects: unchangedEffects,
            },
          );
        } catch (error) {
          return context.result(
            { commandIdentity: "rp.pass", causeCode: "SUCCESS_UNCHANGED" },
            {
              message: "Withheld.",
              data: {
                inherited: false,
                reason: error instanceof Error ? error.message : String(error),
              },
              effects: unchangedEffects,
            },
          );
        }
      },
    });
    const contract = contractFor({
      cli: "rp",
      commands: [raw],
      installedAddons: ["programs"],
    });
    const setup = { addons: { programs: programsAddon() } };

    const inProcess = await runInProcess(contract, setup)(["pass"]);
    expect(inProcess.kind).toBe("envelope");
    if (inProcess.kind !== "envelope") throw new Error("Expected envelope.");

    const recorded = await runProcessRecorded(
      contract,
      setup,
    )(["pass", "--json"]);
    const reading = await readProcessResult(contract, recorded);
    expect(reading.kind).toBe("valid");
    if (reading.kind !== "valid") throw new Error("Expected valid reading.");

    expect(reading.envelope.result.data).toEqual(
      inProcess.envelope.result.data,
    );
    expect(reading.envelope.result.data).toEqual({
      inherited: false,
      reason:
        'Only a raw passthrough command run as a process starts a program with inherited stdio; declare stdio: "raw-passthrough" on the command or use buffered stdio.',
    });
  });

  test("emits terminal status on stderr only when stderrIsTerminal is true and NO_OSC_STATUS is unset", async () => {
    const withStatus = await runProcessRecorded(recordedParityContract)(
      ["list"],
      { env: { COLUMNS: "80" }, stderrIsTerminal: true },
    );
    expect(withStatus.stderr).toContain("\u001b]7501;");

    const optedOut = await runProcessRecorded(recordedParityContract)(
      ["list"],
      { env: { COLUMNS: "80", NO_OSC_STATUS: "1" }, stderrIsTerminal: true },
    );
    expect(optedOut.stderr).toBe("");

    const nonTerminal = await runProcessRecorded(recordedParityContract)(
      ["list"],
      { env: { COLUMNS: "80" } },
    );
    expect(nonTerminal.stderr).toBe("");
  });
});
