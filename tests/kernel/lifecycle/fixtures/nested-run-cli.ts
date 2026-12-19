import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { writeFile } from "node:fs/promises";
import {
  command,
  commonCauses,
  contractFor,
  emptyInput,
  runInProcess,
  runProcess,
  station,
  unchangedEffects,
} from "../../../../kernel/src/kernel/index.ts";
import type { CauseTable } from "../../../../kernel/src/kernel/index.ts";
import { programsAddon } from "../../../../kernel/src/addons/programs/index.ts";
import { processHost } from "../../../../kernel/src/kernel/process-host.ts";
import { path } from "../../../../kernel/src/kernel/validation/brands.ts";
import { deferred } from "../recording-host.ts";

const ledgerPath = process.env.FX_LEDGER ?? "";
const emergencyPath = process.env.NESTED_EMERGENCY ?? "";
const childMarker = process.env.NESTED_MARKER ?? "";

function logLine(line: string): void {
  if (ledgerPath !== "") appendFileSync(ledgerPath, `${line}\n`);
}

function waitAbort(signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const keepAlive = setInterval(() => undefined, 1_000);
    signal.addEventListener(
      "abort",
      () => {
        clearInterval(keepAlive);
        resolve();
      },
      { once: true },
    );
  });
}

function nextImmediate(): Promise<void> {
  return new Promise((resolve) => {
    setImmediate(resolve);
  });
}

const innerRead = command({
  identity: "inner.read",
  route: ["read"],
  summary: "Read inner value.",
  input: emptyInput,
  capabilities: {},
  run: (_input, context) =>
    context.result(
      { commandIdentity: "inner.read", causeCode: "SUCCESS_UNCHANGED" },
      { message: "Inner read.", data: null, effects: unchangedEffects },
    ),
});

const innerReadContract = contractFor({ cli: "inner", commands: [innerRead] });

function innerHoldContract(
  onEntered: () => void,
  mode: "stop-fast" | "hang-on-stop",
) {
  const hold = command({
    identity: "inner.hold",
    route: ["hold"],
    summary: "Hold inner run.",
    input: emptyInput,
    capabilities: {},
    run: async (_input, context) => {
      onEntered();
      if (mode === "stop-fast") {
        await waitAbort(context.signal);
      } else {
        await new Promise<void>(() => {
          setInterval(() => undefined, 1_000);
        });
      }
      return context.result(
        { commandIdentity: "inner.hold", causeCode: "SUCCESS_UNCHANGED" },
        { message: "Inner held.", data: null, effects: unchangedEffects },
      );
    },
  });
  return contractFor({ cli: "inner", commands: [hold] });
}

const outerCauses = {
  DOMAIN_OUTER_REFUSED: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
  },
} as const satisfies CauseTable;

const allOuterCauses = { ...commonCauses, ...outerCauses };
const payloadBytes = 524_288;

const epipeCommand = command({
  identity: "outer.epipe",
  route: ["epipe"],
  summary: "Settle an in-process run then write a large domain refusal.",
  input: emptyInput,
  capabilities: {},
  stations: [
    station(allOuterCauses, {
      commandIdentity: "outer.epipe",
      causeCode: "DOMAIN_OUTER_REFUSED",
      trigger: "Refused after nested in-process run.",
      guidance: { next: { kind: "instruction", text: "Inspect the refusal." } },
      repairAction: "Inspect the refusal.",
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "outer.epipe:refused",
    }),
  ],
  run: async (_input, context) => {
    const inner = await runInProcess(innerReadContract)(["read"]);
    if (inner.kind !== "envelope" || inner.exitCode !== 0)
      throw new Error("Expected inner run to succeed.");
    await new Promise<void>((resolve) => {
      process.stdout.write("x".repeat(payloadBytes), () => resolve());
    });
    for (let turn = 0; turn < 5; turn++) await nextImmediate();
    return context.result(
      { commandIdentity: "outer.epipe", causeCode: "DOMAIN_OUTER_REFUSED" },
      {
        message: `Refused: ${"x".repeat(payloadBytes)}`,
        data: null,
        effects: unchangedEffects,
      },
    );
  },
});

const sigintAfterSettleCommand = command({
  identity: "outer.sigint-after-settle",
  route: ["sigint-after-settle"],
  summary: "Settle an in-process run then wait for SIGINT.",
  input: emptyInput,
  capabilities: {},
  run: async (_input, context) => {
    const inner = await runInProcess(innerReadContract)(["read"]);
    if (inner.kind !== "envelope" || inner.exitCode !== 0)
      throw new Error("Expected inner run to succeed.");
    logLine("ready");
    await waitAbort(context.signal);
    logLine("outer-stopped");
    return context.result(
      {
        commandIdentity: "outer.sigint-after-settle",
        causeCode: "SUCCESS_UNCHANGED",
      },
      { message: "Stopped.", data: null, effects: unchangedEffects },
    );
  },
});

const sigintNestedCommand = command({
  identity: "outer.sigint-nested",
  route: ["sigint-nested"],
  summary: "Hold a nested in-process run while waiting for SIGINT.",
  input: emptyInput,
  capabilities: {},
  run: async (_input, context) => {
    const entered = deferred();
    const innerPromise = runInProcess(
      innerHoldContract(() => entered.resolve(), "stop-fast"),
    )(["hold"]);
    await entered.promise;
    logLine("ready");
    const innerResult = await innerPromise;
    for (let turn = 0; turn < 12; turn++) await nextImmediate();
    if (ledgerPath !== "")
      await writeFile(
        `${ledgerPath}.stopped`,
        `outer-stopped:${innerResult.kind}:${
          innerResult.kind === "stopped" ? innerResult.signal : "none"
        }\n`,
      );
    logLine(`outer-stopped:${innerResult.kind}`);
    return context.result(
      {
        commandIdentity: "outer.sigint-nested",
        causeCode: "SUCCESS_UNCHANGED",
      },
      { message: "Stopped.", data: null, effects: unchangedEffects },
    );
  },
});

const sigintNestedSecondCommand = command({
  identity: "outer.sigint-nested-second",
  route: ["sigint-nested-second"],
  summary: "Hold a nested in-process run that hangs until a second SIGINT.",
  input: emptyInput,
  capabilities: {},
  run: async (_input, context) => {
    const entered = deferred();
    void runInProcess(
      innerHoldContract(() => entered.resolve(), "hang-on-stop"),
    )(["hold"]);
    await entered.promise;
    context.signal.addEventListener(
      "abort",
      () => {
        logLine("first-sigint");
      },
      { once: true },
    );
    logLine("ready");
    await new Promise<void>(() => {
      setInterval(() => undefined, 1_000);
    });
    return context.result(
      {
        commandIdentity: "outer.sigint-nested-second",
        causeCode: "SUCCESS_UNCHANGED",
      },
      { message: "Never.", data: null, effects: unchangedEffects },
    );
  },
});

const crashAfterSettleCommand = command({
  identity: "outer.crash-after-settle",
  route: ["crash-after-settle"],
  summary:
    "Settle an in-process run, start a program, then throw an uncaught error.",
  input: emptyInput,
  capabilities: { programs: true },
  run: async (_input, context) => {
    const inner = await runInProcess(innerReadContract)(["read"]);
    if (inner.kind !== "envelope" || inner.exitCode !== 0)
      throw new Error("Expected inner run to succeed.");
    const programPromise = context.programs.inspect({
      executable: path("/bin/sh"),
      args: [
        "-c",
        `: ${childMarker}; echo "child-started $$" >> '${ledgerPath}'; /bin/sleep 30`,
      ],
      timeoutMilliseconds: 30_000,
      outputLimitBytes: 4096,
      shutdownMilliseconds: 2_000,
    });
    const childStartBoundMilliseconds = 5_000;
    const waitChild = new Promise<void>((resolve, reject) => {
      const bound = setTimeout(() => {
        clearInterval(poll);
        reject(
          new Error(
            `Child did not write child-started within ${String(childStartBoundMilliseconds)} ms.`,
          ),
        );
      }, childStartBoundMilliseconds);
      const poll = setInterval(() => {
        if (!existsSync(ledgerPath)) return;
        try {
          if (readFileSync(ledgerPath, "utf8").includes("child-started")) {
            clearTimeout(bound);
            clearInterval(poll);
            resolve();
          }
        } catch {
          return;
        }
      }, 5);
    });
    await waitChild;
    setTimeout(() => {
      throw new Error("Planted nested outer crash.");
    }, 0);
    await programPromise;
    return context.result(
      {
        commandIdentity: "outer.crash-after-settle",
        causeCode: "SUCCESS_UNCHANGED",
      },
      { message: "Unreachable.", data: null, effects: unchangedEffects },
    );
  },
});

const silentHostCommand = command({
  identity: "outer.silent-host",
  route: ["silent-host"],
  summary:
    "Subscribe a second host that never asks to exit, then wait for SIGINT.",
  input: emptyInput,
  capabilities: {},
  run: async (_input, context) => {
    const silent = processHost();
    silent.onSignal(() => undefined);
    silent.onCrash(() => undefined);
    logLine("ready");
    await waitAbort(context.signal);
    logLine("outer-stopped");
    return context.result(
      { commandIdentity: "outer.silent-host", causeCode: "SUCCESS_UNCHANGED" },
      { message: "Stopped.", data: null, effects: unchangedEffects },
    );
  },
});

const sharedOnCrashCommand = command({
  identity: "outer.shared-on-crash",
  route: ["shared-on-crash"],
  summary:
    "Run two overlapping in-process entries with one onCrash listener, then throw.",
  input: emptyInput,
  capabilities: {},
  run: async (_input, context) => {
    const firstEntered = deferred();
    const secondEntered = deferred();
    const onCrash = () => {
      logLine("shared-on-crash");
    };
    void runInProcess(
      innerHoldContract(() => firstEntered.resolve(), "hang-on-stop"),
      { onCrash },
    )(["hold"]);
    void runInProcess(
      innerHoldContract(() => secondEntered.resolve(), "hang-on-stop"),
      { onCrash },
    )(["hold"]);
    await Promise.all([firstEntered.promise, secondEntered.promise]);
    setTimeout(() => {
      throw new Error("Planted shared onCrash error.");
    }, 0);
    await new Promise<void>(() => {
      setInterval(() => undefined, 1_000);
    });
    return context.result(
      {
        commandIdentity: "outer.shared-on-crash",
        causeCode: "SUCCESS_UNCHANGED",
      },
      { message: "Unreachable.", data: null, effects: unchangedEffects },
    );
  },
});

const crashNestedCommand = command({
  identity: "outer.crash-nested",
  route: ["crash-nested"],
  summary:
    "Hold a nested in-process run with async onCrash, then throw an uncaught error.",
  input: emptyInput,
  capabilities: {},
  run: async (_input, context) => {
    const entered = deferred();
    const outerContinued = deferred();
    const innerPromise = runInProcess(
      innerHoldContract(() => entered.resolve(), "stop-fast"),
      {
        onCrash: async () => {
          logLine("oncrash-start");
          await outerContinued.promise;
          for (let turn = 0; turn < 12; turn++) await nextImmediate();
          logLine("oncrash-end");
        },
      },
    )(["hold"]);
    await entered.promise;
    setTimeout(() => {
      throw new Error("Planted nested crash.");
    }, 0);
    const innerResult = await innerPromise;
    logLine(`outer-continues:${innerResult.kind}`);
    outerContinued.resolve();
    return context.result(
      {
        commandIdentity: "outer.crash-nested",
        causeCode: "SUCCESS_UNCHANGED",
      },
      { message: "Outer finished.", data: null, effects: unchangedEffects },
    );
  },
});

const outerContract = contractFor({
  cli: "outer",
  commands: [
    epipeCommand,
    sigintAfterSettleCommand,
    sigintNestedCommand,
    sigintNestedSecondCommand,
    crashAfterSettleCommand,
    crashNestedCommand,
    silentHostCommand,
    sharedOnCrashCommand,
  ],
  causes: outerCauses,
  installedAddons: ["programs"],
});

void runProcess(outerContract, {
  addons: { programs: programsAddon() },
  emergencyRecord: (facts) => {
    if (emergencyPath !== "")
      writeFileSync(emergencyPath, JSON.stringify(facts));
  },
})(process.argv.slice(2));
