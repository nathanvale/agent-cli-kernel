import { rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, jest, test } from "bun:test";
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
import type {
  EmergencyFacts,
  ProgramsCapability,
  RunAddon,
  RunControl,
} from "../../../kernel/src/kernel/index.ts";
import {
  createRecordedHost,
  recordedStreamCapBytes,
} from "../../../kernel/src/kernel/recorded-host.ts";
import {
  recordRuntime,
  runtimeOf,
} from "../../../kernel/src/kernel/runtime.ts";
import { attachedRunCount } from "../../../kernel/src/kernel/state-seam.ts";
import { testFolder } from "../../support/test-folder.ts";
import { spawnBounded } from "../kernel-repair/swarm-process.ts";
import { cancellationWait } from "../lifecycle/oracle.ts";
import {
  advance,
  deferred,
  holdContract,
  shell,
  stateHoldContract,
  until,
} from "../lifecycle/recording-host.ts";
import { recordedParityContract } from "./fixtures/recorded-parity-cli.ts";

const parityCli = fileURLToPath(
  new URL("fixtures/recorded-parity-cli.ts", import.meta.url),
);
const selfExitCli = fileURLToPath(
  new URL("fixtures/recorded-self-exit-cli.ts", import.meta.url),
);
const childBound = 4_000;
const timeoutMargin = 10_000;
const spawnTimeout = childBound + timeoutMargin;
const propertyCaseCount = 16;
const propertyTimeout = propertyCaseCount * childBound + timeoutMargin;
const programTimeoutMilliseconds = 5_000;
const programShutdownMilliseconds = 2_000;
const programRunBound =
  programTimeoutMilliseconds + programShutdownMilliseconds;
const rawPassthroughShutdownMilliseconds = 200;
const rawPassthroughTimeout =
  programTimeoutMilliseconds +
  rawPassthroughShutdownMilliseconds +
  timeoutMargin;
const stateRepeatCount = 5;
const stateCleanupTimeout =
  (stateRepeatCount + 1) * programRunBound + timeoutMargin;
const rejectionTimeout = programRunBound + timeoutMargin;
const parityEnv = { COLUMNS: "80", NO_OSC_STATUS: "1" } as const;
const stateFolders: string[] = [];

afterEach(() => {
  jest.useRealTimers();
  for (const folder of stateFolders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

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

const parityLimits = ["1", "2", "3", "9"] as const;
const parityLabels = ["plain", "café ☕ 🚀", "row-1"] as const;
const parityIds = ["alpha", "beta", "missing", "unknown-42"] as const;
const parityBuilders = [
  (next: () => number): string[] => [
    "list",
    ...(next() < 0.6 ? ["--limit", pick(next, parityLimits)] : []),
    ...(next() < 0.6 ? ["--label", pick(next, parityLabels)] : []),
  ],
  (next: () => number): string[] => [
    "show",
    ...(next() < 0.85 ? ["--id", pick(next, parityIds)] : []),
  ],
  (next: () => number): string[] =>
    next() < 0.5 ? ["--help"] : [pick(next, ["list", "show"]), "--help"],
  (): string[] => ["--version"],
  (): string[] => ["no-such-command"],
  (): string[] => ["list", "--unknown-flag"],
] as const;

function generateParityArgv(count: number, seed: number): readonly string[][] {
  const next = seededRandom(seed);
  const cases: string[][] = [];
  for (let index = 0; index < count; index += 1) {
    const build = pick(next, parityBuilders);
    const argv = build(next);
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

  for (const [label, invalidOptions, expectedMessage] of [
    [
      "null options",
      null,
      "runProcessRecorded options must be a plain object, or be left undefined.",
    ],
    [
      "primitive options",
      42,
      "runProcessRecorded options must be a plain object, or be left undefined.",
    ],
    [
      "array options",
      [],
      "runProcessRecorded options must be a plain object, or be left undefined.",
    ],
    [
      "class instance options",
      new Date(),
      "runProcessRecorded options must be a plain object, or be left undefined.",
    ],
    [
      "unknown string key on options",
      { extra: true },
      "runProcessRecorded options has unknown key extra.",
    ],
    [
      "unknown symbol key on options",
      { [Symbol("extra")]: true },
      "runProcessRecorded options has unknown key Symbol(extra).",
    ],
    [
      "accessor property on options",
      Object.defineProperty({}, "env", {
        enumerable: true,
        get: () => ({ COLUMNS: "80" }),
      }),
      "runProcessRecorded options.env must be an own data property.",
    ],
    [
      "non-enumerable property on options",
      Object.defineProperty({}, "stderrIsTerminal", {
        enumerable: false,
        value: true,
      }),
      "runProcessRecorded options.stderrIsTerminal must be an own data property.",
    ],
    [
      "non-boolean stderrIsTerminal string",
      { stderrIsTerminal: "true" },
      "runProcessRecorded options.stderrIsTerminal must be a boolean, or be left undefined.",
    ],
    [
      "non-boolean stderrIsTerminal number",
      { stderrIsTerminal: 1 },
      "runProcessRecorded options.stderrIsTerminal must be a boolean, or be left undefined.",
    ],
    [
      "non-boolean stderrIsTerminal null",
      { stderrIsTerminal: null },
      "runProcessRecorded options.stderrIsTerminal must be a boolean, or be left undefined.",
    ],
    [
      "null env",
      { env: null },
      "runProcessRecorded options.env must be a plain object, or be left undefined.",
    ],
    [
      "primitive env",
      { env: "COLUMNS=80" },
      "runProcessRecorded options.env must be a plain object, or be left undefined.",
    ],
    [
      "array env",
      { env: [] },
      "runProcessRecorded options.env must be a plain object, or be left undefined.",
    ],
    [
      "unknown string key on env",
      { env: { PATH: "/bin" } },
      "runProcessRecorded options.env has unknown key PATH.",
    ],
    [
      "unknown symbol key on env",
      { env: { [Symbol("k")]: "v" } },
      "runProcessRecorded options.env has unknown key Symbol(k).",
    ],
    [
      "accessor property on env",
      {
        env: Object.defineProperty({}, "COLUMNS", {
          enumerable: true,
          get: () => "80",
        }),
      },
      "runProcessRecorded options.env.COLUMNS must be an own data property.",
    ],
    [
      "non-enumerable property on env",
      {
        env: Object.defineProperty({}, "NO_OSC_STATUS", {
          enumerable: false,
          value: "1",
        }),
      },
      "runProcessRecorded options.env.NO_OSC_STATUS must be an own data property.",
    ],
    [
      "numeric env.COLUMNS",
      { env: { COLUMNS: 80 } },
      "runProcessRecorded options.env.COLUMNS must be a string, or be left undefined.",
    ],
    [
      "null env.COLUMNS",
      { env: { COLUMNS: null } },
      "runProcessRecorded options.env.COLUMNS must be a string, or be left undefined.",
    ],
    [
      "numeric env.NO_OSC_STATUS",
      { env: { NO_OSC_STATUS: 1 } },
      "runProcessRecorded options.env.NO_OSC_STATUS must be a string, or be left undefined.",
    ],
    [
      "boolean env.NO_OSC_STATUS",
      { env: { NO_OSC_STATUS: true } },
      "runProcessRecorded options.env.NO_OSC_STATUS must be a string, or be left undefined.",
    ],
  ] as const)
    test(`rejects invalid options (${label}) with its option message`, async () => {
      const run = runProcessRecorded(recordedParityContract);
      const call: unknown = Reflect.apply(run, undefined, [
        ["list"],
        invalidOptions,
      ]);
      let caught: unknown;
      try {
        await call;
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeInstanceOf(Error);
      expect(caught instanceof Error ? caught.message : "").toBe(
        expectedMessage,
      );
    });

  test("accepts valid option shapes including absent fields and null-prototype objects, and freezes the parsed env", async () => {
    const nullProtoEnv: Record<string, unknown> = {};
    Object.setPrototypeOf(nullProtoEnv, null);
    nullProtoEnv.COLUMNS = "80";
    nullProtoEnv.NO_OSC_STATUS = "1";
    const nullProtoOptions: Record<string, unknown> = {};
    Object.setPrototypeOf(nullProtoOptions, null);
    nullProtoOptions.env = nullProtoEnv;
    nullProtoOptions.stderrIsTerminal = false;
    const run = runProcessRecorded(recordedParityContract);
    const baseline = await run(["list"]);
    expect(baseline.exitCode).toBe(0);
    expect(await run(["list"], {})).toEqual(baseline);
    const withUndefinedFields: unknown = await Reflect.apply(run, undefined, [
      ["list"],
      { env: undefined, stderrIsTerminal: undefined },
    ]);
    expect(withUndefinedFields).toEqual(baseline);
    expect(await run(["list"], { env: {} })).toEqual(baseline);
    expect(
      await run(["list"], {
        env: { COLUMNS: undefined, NO_OSC_STATUS: undefined },
      }),
    ).toEqual(baseline);
    expect(
      await run(["list"], {
        env: { COLUMNS: "", NO_OSC_STATUS: "" },
        stderrIsTerminal: false,
      }),
    ).toEqual(baseline);
    const withNullProto: unknown = await Reflect.apply(run, undefined, [
      ["list"],
      nullProtoOptions,
    ]);
    expect(withNullProto).toEqual(baseline);

    const mutableEnv = { COLUMNS: "80" };
    const recorded = createRecordedHost({ env: mutableEnv }, 64);
    mutableEnv.COLUMNS = "20";
    expect(recorded.host.env).toEqual({ COLUMNS: "80" });
    expect(Object.isFrozen(recorded.host.env)).toBe(true);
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
      const cases = generateParityArgv(propertyCaseCount, 0x5eed0308);
      expect(propertyTimeout).toBeGreaterThanOrEqual(cases.length * childBound);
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
    let heldResult: RecordedRun;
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
      heldResult = await heldPromise;
    }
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
    expect(await recorded.host.write("stderr", new Uint8Array(8))).toEqual({
      kind: "written",
    });
    expect(await recorded.host.write("stderr", new Uint8Array(1))).toEqual({
      kind: "failed",
      stream: "stderr",
      code: "EFBIG",
    });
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

  test(
    "withholds raw passthrough just like runInProcess",
    async () => {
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
              timeoutMilliseconds: programTimeoutMilliseconds,
              outputLimitBytes: 1024,
              shutdownMilliseconds: rawPassthroughShutdownMilliseconds,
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
                  reason:
                    error instanceof Error ? error.message : String(error),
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
    },
    rawPassthroughTimeout,
  );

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

  test(
    "forgets state run identity after recorded runs so attached run count returns to start",
    async () => {
      const folder = testFolder("c3-recorded-state-");
      stateFolders.push(folder);
      const entered = deferred();
      const release = deferred();
      let pauseNext = true;
      const { contract, descriptor } = stateHoldContract(
        join(folder, "state"),
        async (programs) => {
          await programs.inspect(
            shell("exit 0", {
              timeoutMilliseconds: programTimeoutMilliseconds,
              shutdownMilliseconds: programShutdownMilliseconds,
            }),
          );
          if (!pauseNext) return;
          pauseNext = false;
          entered.resolve();
          await release.promise;
        },
      );
      const run = runProcessRecorded(contract, {
        addons: { programs: programsAddon() },
      });

      expect(attachedRunCount(descriptor)).toBe(0);
      const pending = run(["change", "--json"]);
      let first: RecordedRun;
      try {
        await entered.promise;
        expect(attachedRunCount(descriptor)).toBe(1);
      } finally {
        release.resolve();
        first = await pending;
      }
      const firstReading = await readProcessResult(contract, first);
      expect(firstReading.kind).toBe("valid");
      if (firstReading.kind !== "valid")
        throw new Error("Expected valid reading.");
      expect(firstReading.envelope.result.causeCode).toBe("DOMAIN_RC_DECLINED");

      for (let index = 0; index < stateRepeatCount; index += 1) {
        const next = await run(["change", "--json"]);
        const reading = await readProcessResult(contract, next);
        expect(reading.kind).toBe("valid");
      }
      expect(attachedRunCount(descriptor)).toBe(0);
    },
    stateCleanupTimeout,
  );

  test("forgets state run identity when a recorded run attaches state and never enters its handler", async () => {
    const folder = testFolder("c3-recorded-state-");
    stateFolders.push(folder);
    let entered = 0;
    let attachedDuringPrepare = 0;
    const { contract: baseContract, descriptor } = stateHoldContract(
      join(folder, "state"),
      () => {
        entered += 1;
        return Promise.resolve();
      },
    );
    const runtime = runtimeOf(baseContract);
    if (!runtime) throw new Error("stateHoldContract built no runtime.");
    const expiringContract = { cli: "rc" };
    recordRuntime(expiringContract, {
      ...runtime,
      prepare: async (identity, args, runId, context) => {
        const outcome = await runtime.prepare(identity, args, runId, context);
        if (!outcome.ok) return outcome;
        return {
          ok: true,
          value: () => {
            const entry = outcome.value();
            if (entry.ok) {
              attachedDuringPrepare = attachedRunCount(descriptor);
              jest.advanceTimersByTime(60_001);
            }
            return entry;
          },
        };
      },
    });
    jest.useFakeTimers();
    try {
      expect(attachedRunCount(descriptor)).toBe(0);
      const ran = await runProcessRecorded(expiringContract, {
        addons: { programs: programsAddon() },
      })(["change", "--deadline-ms", "60000", "--json"]);
      const reading = await readProcessResult(baseContract, ran);
      expect(reading.kind).toBe("valid");
      if (reading.kind !== "valid") throw new Error("Expected valid reading.");
      expect(reading.envelope.result.causeCode).toBe(
        "DOMAIN_DEADLINE_BEFORE_START",
      );
      expect(entered).toBe(0);
      expect(attachedDuringPrepare).toBe(1);
      expect(attachedRunCount(descriptor)).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("keeps state run identity attached past deadline until a recorded handler returns", async () => {
    const folder = testFolder("c3-recorded-state-");
    stateFolders.push(folder);
    const entered = deferred();
    const release = deferred();
    const { contract, descriptor } = stateHoldContract(
      join(folder, "state"),
      async () => {
        entered.resolve();
        await release.promise;
      },
    );
    jest.useFakeTimers();
    let pending: Promise<RecordedRun> | undefined;
    try {
      expect(attachedRunCount(descriptor)).toBe(0);
      pending = runProcessRecorded(contract, {
        addons: { programs: programsAddon() },
      })(["change", "--deadline-ms", "1000", "--json"]);
      await entered.promise;
      expect(attachedRunCount(descriptor)).toBe(1);
      await advance(1000 + cancellationWait);
      const ran = await pending;
      const reading = await readProcessResult(contract, ran);
      expect(reading.kind).toBe("valid");
      if (reading.kind !== "valid") throw new Error("Expected valid reading.");
      expect(reading.envelope.result.causeCode).toBe(
        "DOMAIN_DEADLINE_UNCHANGED",
      );
      expect(attachedRunCount(descriptor)).toBe(1);
      release.resolve();
      expect(await until(() => attachedRunCount(descriptor) === 0, 1)).toBe(
        true,
      );
    } finally {
      jest.useRealTimers();
      release.resolve();
      await pending;
      await until(() => attachedRunCount(descriptor) === 0, 1);
    }
  });

  test(
    "stops owned programs and attempts emergency record when a recorded run rejects",
    async () => {
      const controls: RunControl[] = [];
      const kills: string[] = [];
      const facts: EmergencyFacts[] = [];
      const inner = programsAddon();
      const watchedPrograms: RunAddon<ProgramsCapability> = {
        attach(run) {
          controls.push(run);
          const attached = inner.attach(run);
          return {
            ...attached,
            killNow() {
              kills.push(run.runId);
              attached.killNow();
            },
          };
        },
      };
      const baseContract = holdContract(async (programs) => {
        await programs.inspect(
          shell("exit 0", {
            timeoutMilliseconds: programTimeoutMilliseconds,
            shutdownMilliseconds: programShutdownMilliseconds,
          }),
        );
      });
      const runtime = runtimeOf(baseContract);
      if (!runtime) throw new Error("holdContract built no runtime.");
      const failingContract = { cli: "rc" };
      recordRuntime(failingContract, {
        ...runtime,
        buildResult: () =>
          Promise.reject(new Error("The test result builder failed.")),
      });

      const failure = await runProcessRecorded(failingContract, {
        addons: { programs: watchedPrograms },
        emergencyRecord: (fact) => facts.push(fact),
      })(["hold", "--json"]).then(
        () => "returned",
        (error: unknown) =>
          error instanceof Error ? error.message : "not an Error",
      );

      expect(failure).toBe("The test result builder failed.");
      expect(controls).toHaveLength(1);
      const [control] = controls;
      if (!control) throw new Error("Expected one attached control.");
      expect(control.signal.aborted).toBe(true);
      expect(kills).toEqual([control.runId]);
      expect(facts).toEqual([
        {
          runId: control.runId,
          commandIdentity: "rc.hold",
          phase: "handler-entered",
        },
      ]);
    },
    rejectionTimeout,
  );
});
