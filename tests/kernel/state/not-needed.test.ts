import { afterEach, expect, test } from "bun:test";
import { rmSync } from "node:fs";
import { join } from "node:path";
import {
  changing,
  command,
  commonCauses,
  contractFor,
  runInProcess,
  station,
} from "../../../kernel/src/kernel/index.ts";
import type {
  CauseTable,
  EffectTransaction,
} from "../../../kernel/src/kernel/index.ts";
import { stateAddon } from "../../../kernel/src/addons/state/index.ts";
import type {
  CloseResult,
  Observer,
} from "../../../kernel/src/addons/state/index.ts";
import { stateAddonWithTestSeams } from "../../../kernel/src/addons/state/fixture.ts";
import type { RootedStore } from "../../../kernel/src/addons/state/rooted-store.ts";
import { readCase } from "../../../kernel/src/addons/state/store.ts";
import { inspectStateRoot } from "../../../skills/verify-cli/forensics.ts";
import { testFolder } from "../../support/test-folder.ts";
import { readsUnchanged } from "../kernel-repair/handlers.ts";
import {
  emptyInput,
  refusedHandoff,
  stationWords,
} from "../kernel-repair/shapes.ts";
import { openTestStore } from "./harness.ts";

const causes = {
  DOMAIN_NN_LOCK_HELD: refusedHandoff,
  DOMAIN_NN_UNRESOLVED: refusedHandoff,
  DOMAIN_NN_UNCONFIRMED: {
    ...refusedHandoff,
    outcome: "failed",
    transactionState: "unknown",
  },
  DOMAIN_NN_PARTIAL: {
    ...refusedHandoff,
    outcome: "failed",
    transactionState: "partially-completed",
  },
  DOMAIN_NN_FAILED: {
    outcome: "failed",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
  },
} as const satisfies CauseTable;

const allCauses = { ...commonCauses, ...causes };
const pendingStep = {
  kind: "command",
  command: "nn.pending",
  args: [],
} as const;
const handoff = {
  owner: "operator",
  reason: "Inspect the unfinished report.",
  inspect: [pendingStep],
} as const;

const temporaryRoots: string[] = [];
afterEach(() => {
  for (const root of temporaryRoots.splice(0))
    rmSync(root, { recursive: true, force: true });
});

function temporaryRoot(prefix: string): string {
  const root = testFolder(prefix);
  temporaryRoots.push(root);
  return root;
}

function errorMessage(value: unknown): string {
  return value instanceof Error ? value.message : String(value);
}

type RunNotNeededOptions<Effect extends string> = {
  readonly root: string;
  readonly effects: readonly [Effect, ...Effect[]];
  readonly work: (transaction: EffectTransaction<Effect>) => Promise<void>;
  readonly successCause?: "SUCCESS_UNCHANGED" | "SUCCESS_COMPLETED";
  readonly wrapStore?: (store: RootedStore) => RootedStore;
};

type ChangeCauseCode =
  | "SUCCESS_COMPLETED"
  | "DOMAIN_NN_PARTIAL"
  | "DOMAIN_NN_UNCONFIRMED"
  | "DOMAIN_NN_FAILED"
  | "SUCCESS_UNCHANGED";

function selectCauseCode(
  proofState: "unchanged" | "completed" | "partially-completed" | "unknown",
  workFailed: boolean,
  successCause?: "SUCCESS_UNCHANGED" | "SUCCESS_COMPLETED",
): ChangeCauseCode {
  if (proofState === "completed") return "SUCCESS_COMPLETED";
  if (proofState === "partially-completed") return "DOMAIN_NN_PARTIAL";
  if (proofState === "unknown") return "DOMAIN_NN_UNCONFIRMED";
  if (successCause !== undefined) return successCause;
  return workFailed ? "DOMAIN_NN_FAILED" : "SUCCESS_UNCHANGED";
}

async function runCommand<Effect extends string>(
  options: RunNotNeededOptions<Effect>,
) {
  const state =
    options.wrapStore === undefined
      ? stateAddon({ root: options.root, report: "nn.pending" })
      : stateAddonWithTestSeams(
          { root: options.root, report: "nn.pending" },
          { fixtureLabel: "nn-run", wrapStore: options.wrapStore },
        );
  let operationId: string | undefined;
  let caught: unknown;
  let workFailed = false;
  const pending = command({
    identity: "nn.pending",
    route: ["pending"],
    summary: "Report unfinished work.",
    input: emptyInput,
    capabilities: {},
    stations: [
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.pending",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Read.",
        repairAction: null,
        guidance: {
          next: { kind: "instruction", text: "Inspect listed cases." },
        },
        independentObservable: "nn.pending:read",
      }),
    ],
    run: readsUnchanged("nn.pending"),
  });
  const change = changing({
    identity: "nn.change",
    route: ["change"],
    summary: "Run one not-needed test case.",
    input: emptyInput,
    capabilities: {},
    effectClass: "repository-local",
    effects: options.effects,
    ifNoResult: state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_NN_LOCK_HELD",
    unresolvedCaseCause: "DOMAIN_NN_UNRESOLVED",
    stations: [
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.change",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Not needed.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "nn.change:unchanged",
      }),
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.change",
        causeCode: "SUCCESS_COMPLETED",
        trigger: "Completed.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "nn.change:completed",
      }),
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.change",
        causeCode: "DOMAIN_NN_UNCONFIRMED",
        trigger: "Unconfirmed.",
        repairAction: "Inspect.",
        guidance: { handoff },
        independentObservable: "nn.change:unknown",
      }),
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.change",
        causeCode: "DOMAIN_NN_PARTIAL",
        trigger: "Partial.",
        repairAction: "Inspect.",
        guidance: { handoff },
        independentObservable: "nn.change:partial",
      }),
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.change",
        causeCode: "DOMAIN_NN_FAILED",
        trigger: "Failed.",
        repairAction: "Retry.",
        guidance: { next: { kind: "instruction", text: "Fix and retry." } },
        independentObservable: "nn.change:failed",
      }),
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.change",
        causeCode: "DOMAIN_NN_LOCK_HELD",
        trigger: "Held.",
        repairAction: "Inspect.",
        guidance: { handoff },
        independentObservable: "nn.change:held",
      }),
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.change",
        causeCode: "DOMAIN_NN_UNRESOLVED",
        trigger: "Unresolved.",
        repairAction: "Inspect.",
        guidance: { handoff },
        independentObservable: "nn.change:unresolved",
      }),
    ],
    run: async (_input, context) => {
      const outcome = await state.transaction(
        context.state,
        {
          command: "nn.change",
          scope: { resources: [{ resource: "record", key: "main" }] },
        },
        async (transaction, published) => {
          operationId = published.operationId;
          try {
            await options.work(transaction);
          } catch (error) {
            caught = error;
            throw error;
          }
        },
      );
      if (outcome.kind !== "ran")
        throw new Error(`Expected ran, got ${outcome.kind}.`);
      workFailed = outcome.workFailed;
      const causeCode = selectCauseCode(
        outcome.proof.transactionState,
        outcome.workFailed,
        options.successCause,
      );
      return context.result(
        { commandIdentity: "nn.change", causeCode },
        {
          message: "Done.",
          data: null,
          transaction: outcome.proof,
        },
      );
    },
  });
  const contract = contractFor({
    cli: "nn",
    commands: [pending, change],
    causes,
    state: state.descriptor,
    installedAddons: ["state"],
  });
  const run = runInProcess(contract, {
    emergencyRecord: state.emergencyRecord,
  });
  const result = await run(["change", "--json"]);
  return { result, state, operationId, caught, workFailed };
}

test("AC-01: marking the one declared effect not needed succeeds unchanged with exit 0 and a journal entry", async () => {
  const root = join(temporaryRoot("c3-not-needed-ac01-"), "state");
  const { result, operationId } = await runCommand({
    root,
    effects: ["report.write"],
    work: async (transaction) => {
      await transaction.notNeeded({
        effect: "report.write",
        reason: "  recording switched off  ",
      });
    },
  });
  expect(result.kind).toBe("envelope");
  if (result.kind !== "envelope") throw new Error("Expected envelope.");
  expect(result.exitCode).toBe(0);
  expect(result.envelope.result.outcome).toBe("success");
  expect(result.envelope.result.causeCode).toBe("SUCCESS_UNCHANGED");
  expect(result.envelope.result.transactionState).toBe("unchanged");
  expect(result.envelope.result.effects).toEqual({
    completed: [],
    remaining: [],
    uncertain: [],
    inventoryComplete: true,
  });
  if (operationId === undefined) throw new Error("Expected operationId.");
  const onDisk = readCase(openTestStore(root), operationId);
  expect(typeof onDisk).toBe("object");
  if (typeof onDisk === "string") throw new Error(`Case read: ${onDisk}`);
  expect(onDisk.status).toBe("not-applied");
  expect(onDisk.events.map((event) => event.kind)).toEqual([
    "effect-not-needed",
    "not-applied",
  ]);
  const [firstEvent] = onDisk.events;
  expect(firstEvent).toMatchObject({
    kind: "effect-not-needed",
    effect: "report.write",
    reason: "recording switched off",
  });
  const forensic = inspectStateRoot(root);
  expect(forensic.ok).toBe(true);
  if (!forensic.ok) throw new Error(forensic.reason);
  expect(forensic.report.cases).toHaveLength(1);
  expect(forensic.report.cases[0]?.status).toBe("not-applied");
  expect(forensic.report.cases[0]?.eventKinds).toEqual([
    "effect-not-needed",
    "not-applied",
  ]);
});

test("AC-02: leaving the declared effect unmarked still fails with INTERNAL_RESULT_UNCHANGED and exit 1", async () => {
  const root = join(temporaryRoot("c3-not-needed-ac02-"), "state");
  const { result } = await runCommand({
    root,
    effects: ["report.write"],
    successCause: "SUCCESS_UNCHANGED",
    work: () => Promise.resolve(),
  });
  expect(result.kind).toBe("envelope");
  if (result.kind !== "envelope") throw new Error("Expected envelope.");
  expect(result.exitCode).toBe(1);
  expect(result.envelope.result.outcome).toBe("failed");
  expect(result.envelope.result.causeCode).toBe("INTERNAL_RESULT_UNCHANGED");
  expect(result.envelope.result.transactionState).toBe("unchanged");
  expect(result.envelope.result.effects.remaining).toEqual(["report.write"]);
});

test("AC-03: marking an already-started effect not needed refuses inside the transaction", async () => {
  const root = join(temporaryRoot("c3-not-needed-ac03-"), "state");
  const { caught, workFailed } = await runCommand({
    root,
    effects: ["report.write"],
    work: async (transaction) => {
      await transaction.record(
        "report.write",
        () => Promise.resolve(),
        () => Promise.resolve(true),
      );
      await transaction.notNeeded({
        effect: "report.write",
        reason: "changed mind after start",
      });
    },
  });
  expect(workFailed).toBe(true);
  expect(caught).toBeInstanceOf(Error);
  expect(errorMessage(caught)).toMatch(/already started/i);
});

test("AC-04: history shows the not-needed mark, its reason, and classifies it as not-needed", async () => {
  const root = join(temporaryRoot("c3-not-needed-ac04-"), "state");
  const { state, operationId } = await runCommand({
    root,
    effects: ["report.write"],
    work: async (transaction) => {
      await transaction.notNeeded({
        effect: "report.write",
        reason: "recording switched off",
      });
    },
  });
  if (operationId === undefined) throw new Error("Expected operationId.");
  const found = await state.history(operationId);
  expect(found.ok).toBe(true);
  if (!found.ok) throw new Error(found.reason);
  expect(found.history.status).toBe("not-applied");
  expect(found.history.journal.events).toEqual([
    {
      kind: "effect-not-needed",
      effect: "report.write",
      reason: "recording switched off",
    },
    { kind: "not-applied", effect: null },
  ]);
  expect(found.history.observed).toEqual({ "report.write": "not-needed" });
});

test("duplicate notNeeded on the same effect refuses inside the transaction", async () => {
  const root = join(temporaryRoot("c3-not-needed-dup-"), "state");
  const { caught, workFailed } = await runCommand({
    root,
    effects: ["report.write"],
    work: async (transaction) => {
      await transaction.notNeeded({
        effect: "report.write",
        reason: "first reason",
      });
      await transaction.notNeeded({
        effect: "report.write",
        reason: "second reason",
      });
    },
  });
  expect(workFailed).toBe(true);
  expect(caught).toBeInstanceOf(Error);
  expect(errorMessage(caught)).toMatch(/already marked not needed/i);
});

test("recording an effect already marked not needed refuses inside the transaction", async () => {
  const root = join(temporaryRoot("c3-not-needed-then-record-"), "state");
  const { caught, workFailed } = await runCommand({
    root,
    effects: ["report.write"],
    work: async (transaction) => {
      await transaction.notNeeded({
        effect: "report.write",
        reason: "skipping",
      });
      await transaction.record(
        "report.write",
        () => Promise.resolve(),
        () => Promise.resolve(true),
      );
    },
  });
  expect(workFailed).toBe(true);
  expect(caught).toBeInstanceOf(Error);
  expect(errorMessage(caught)).toMatch(
    /already recorded|already marked not needed/i,
  );
});

test("marking an undeclared effect not needed refuses inside the transaction", async () => {
  const root = join(temporaryRoot("c3-not-needed-undeclared-"), "state");
  const { caught, workFailed } = await runCommand({
    root,
    effects: ["report.write"],
    work: async (transaction) => {
      const pending: unknown = Reflect.apply(
        transaction.notNeeded,
        transaction,
        [{ effect: "report.other", reason: "not declared" }],
      );
      await Promise.resolve(pending);
    },
  });
  expect(workFailed).toBe(true);
  expect(caught).toBeInstanceOf(Error);
  expect(errorMessage(caught)).toMatch(/undeclared/i);
});

test("invalid notNeeded reasons are refused across the entire invalid-reason class and valid boundary lengths pass", async () => {
  const invalidReasons: readonly {
    readonly label: string;
    readonly reason: string;
  }[] = [
    { label: "empty", reason: "" },
    { label: "spaces only", reason: "     " },
    { label: "over 256 chars", reason: "a".repeat(257) },
    { label: "newline control", reason: "line one\nline two" },
    { label: "carriage return control", reason: "line one\rline two" },
    { label: "tab control", reason: "before\tafter" },
    { label: "null control", reason: "before\u0000after" },
    { label: "zero-width format char", reason: "before\u200bafter" },
    { label: "bidi format char", reason: "before\u202eafter" },
    { label: "line separator", reason: "before\u2028after" },
    { label: "paragraph separator", reason: "before\u2029after" },
  ];

  for (const entry of invalidReasons) {
    const root = join(temporaryRoot("c3-not-needed-invalid-reason-"), "state");
    const { caught, workFailed, operationId } = await runCommand({
      root,
      effects: ["report.write"],
      work: async (transaction) => {
        await transaction.notNeeded({
          effect: "report.write",
          reason: entry.reason,
        });
      },
    });
    expect(workFailed, entry.label).toBe(true);
    expect(caught, entry.label).toBeInstanceOf(Error);
    expect(errorMessage(caught), entry.label).toMatch(
      /invalid not-needed reason.*Repair:/i,
    );
    if (operationId !== undefined) {
      const onDisk = readCase(openTestStore(root), operationId);
      if (typeof onDisk !== "string")
        expect(
          onDisk.events.some((event) => event.kind === "effect-not-needed"),
          entry.label,
        ).toBe(false);
    }
  }

  const maxRoot = join(temporaryRoot("c3-not-needed-max-reason-"), "state");
  const maxReason = "r".repeat(256);
  const { result, state, operationId } = await runCommand({
    root: maxRoot,
    effects: ["report.write"],
    work: async (transaction) => {
      await transaction.notNeeded({
        effect: "report.write",
        reason: maxReason,
      });
    },
  });
  expect(result.kind).toBe("envelope");
  if (result.kind !== "envelope") throw new Error("Expected envelope.");
  expect(result.exitCode).toBe(0);
  if (operationId === undefined) throw new Error("Expected operationId.");
  const found = await state.history(operationId);
  expect(found.ok).toBe(true);
  if (!found.ok) throw new Error(found.reason);
  expect(found.history.journal.events[0]).toEqual({
    kind: "effect-not-needed",
    effect: "report.write",
    reason: maxReason,
  });
});

test("unfinished report surfaces not-needed marks and omits not-needed effects from unfinished effects", async () => {
  const root = join(temporaryRoot("c3-not-needed-unfinished-"), "state");
  const { result, state, operationId } = await runCommand({
    root,
    effects: ["e.one", "e.two"],
    work: async (transaction) => {
      await transaction.notNeeded({
        effect: "e.two",
        reason: "already up to date",
      });
      await transaction.record(
        "e.one",
        () => Promise.resolve(),
        () => Promise.resolve(false),
      );
    },
  });
  expect(result.kind).toBe("envelope");
  if (result.kind !== "envelope") throw new Error("Expected envelope.");
  expect(result.envelope.result.transactionState).toBe("unknown");
  expect(result.envelope.result.effects).toEqual({
    completed: [],
    remaining: [],
    uncertain: ["e.one"],
    inventoryComplete: true,
  });
  const report = state.report();
  expect(report.ok).toBe(true);
  if (!report.ok) throw new Error(report.reason);
  expect(report.unfinished).toHaveLength(1);
  expect(report.unfinished[0]).toMatchObject({
    operationId,
    effects: ["e.one"],
    notNeeded: [{ effect: "e.two", reason: "already up to date" }],
  });
  if (operationId === undefined) throw new Error("Expected operationId.");
  const history = await state.history(operationId);
  expect(history.ok).toBe(true);
  if (!history.ok) throw new Error(history.reason);
  expect(history.history.observed["e.one"]).toBe("uncertain");
  expect(history.history.observed["e.two"]).toBe("not-needed");
});

test("calling notNeeded after the transaction ends refuses with ended-transaction guidance", async () => {
  const root = join(temporaryRoot("c3-not-needed-ended-"), "state");
  let leaked: EffectTransaction<"report.write"> | undefined;
  await runCommand({
    root,
    effects: ["report.write"],
    work: (transaction) => {
      leaked = transaction;
      return transaction.notNeeded({
        effect: "report.write",
        reason: "recording off",
      });
    },
  });
  if (leaked === undefined) throw new Error("Expected leaked transaction.");
  const lateError: unknown = await leaked
    .notNeeded({ effect: "report.write", reason: "late call" })
    .then(
      () => undefined,
      (error: unknown) => error,
    );
  expect(lateError).toBeInstanceOf(Error);
  expect(errorMessage(lateError)).toMatch(/transaction ended.*notNeeded/i);
});

type PropertyAction = "completed" | "not-needed" | "unconfirmed" | "untouched";

function expectedForActions(
  pair: readonly (readonly ["e.a" | "e.b", PropertyAction])[],
) {
  const completed = pair
    .filter(([, action]) => action === "completed")
    .map(([effect]) => effect);
  const uncertain = pair
    .filter(([, action]) => action === "unconfirmed")
    .map(([effect]) => effect);
  const remaining = pair
    .filter(([, action]) => action === "untouched")
    .map(([effect]) => effect);
  const transactionState:
    | "unchanged"
    | "completed"
    | "partially-completed"
    | "unknown" =
    uncertain.length > 0
      ? "unknown"
      : completed.length === 0
        ? "unchanged"
        : remaining.length === 0
          ? "completed"
          : "partially-completed";
  return { completed, uncertain, remaining, transactionState };
}

async function applyPropertyAction(
  transaction: EffectTransaction<"e.a" | "e.b">,
  effect: "e.a" | "e.b",
  action: PropertyAction,
): Promise<void> {
  if (action === "completed") {
    await transaction.record(
      effect,
      () => Promise.resolve(),
      () => Promise.resolve(true),
    );
    return;
  }
  if (action === "unconfirmed") {
    await transaction.record(
      effect,
      () => Promise.resolve(),
      () => Promise.resolve(false),
    );
    return;
  }
  if (action === "not-needed") {
    await transaction.notNeeded({
      effect,
      reason: `not needed for ${effect}`,
    });
  }
}

async function assertPropertyCase(
  first: PropertyAction,
  second: PropertyAction,
): Promise<void> {
  const declared = ["e.a", "e.b"] as const;
  const root = join(
    temporaryRoot(`c3-not-needed-prop-${first}-${second}-`),
    "state",
  );
  const pair = [
    ["e.a", first],
    ["e.b", second],
  ] as const;
  const expected = expectedForActions(pair);
  const { result } = await runCommand({
    root,
    effects: declared,
    work: async (transaction) => {
      for (const [effect, action] of pair)
        await applyPropertyAction(transaction, effect, action);
    },
  });
  const label = `${first}+${second}`;
  expect(result.kind, label).toBe("envelope");
  if (result.kind !== "envelope") throw new Error("Expected envelope.");
  expect(result.envelope.result.transactionState, label).toBe(
    expected.transactionState,
  );
  expect(result.envelope.result.effects, label).toEqual({
    completed: expected.completed,
    remaining: expected.remaining,
    uncertain: expected.uncertain,
    inventoryComplete: true,
  });
  if (expected.transactionState === "completed") {
    expect(result.exitCode, label).toBe(0);
    expect(result.envelope.result.causeCode, label).toBe("SUCCESS_COMPLETED");
  } else if (expected.transactionState === "unchanged") {
    const allAccounted = expected.remaining.length === 0;
    expect(result.exitCode, label).toBe(allAccounted ? 0 : 1);
    expect(result.envelope.result.causeCode, label).toBe(
      allAccounted ? "SUCCESS_UNCHANGED" : "INTERNAL_RESULT_UNCHANGED",
    );
  }
}

test("property: every combination of completed, not-needed, unconfirmed, and untouched effects settles cleanly", async () => {
  const actions: readonly PropertyAction[] = [
    "completed",
    "not-needed",
    "unconfirmed",
    "untouched",
  ];
  for (const first of actions) {
    for (const second of actions) await assertPropertyCase(first, second);
  }
});

function failAppendAt(store: RootedStore, failOnCall: number): RootedStore {
  let calls = 0;
  return {
    ...store,
    openWrite(path, options) {
      const opened = store.openWrite(path, options);
      if (opened.kind !== "opened" || options.mode !== "append") return opened;
      calls += 1;
      const shouldFail = calls === failOnCall;
      const handle = opened.handle;
      return {
        kind: "opened",
        handle: {
          ...handle,
          writeAll(bytes) {
            if (shouldFail) throw new Error("EIO: planted append failure");
            handle.writeAll(bytes);
          },
        },
      };
    },
  };
}

type RunCloseOptions<Effect extends string> = {
  readonly root: string;
  readonly effect: Effect;
  readonly operationId: string;
  readonly revision: string;
  readonly disposition: "completed" | "not-applied";
  readonly observers?: Readonly<Record<string, Observer>>;
};

async function runClose<Effect extends string>(
  options: RunCloseOptions<Effect>,
) {
  const state = stateAddonWithTestSeams(
    {
      root: options.root,
      report: "nn.pending",
      ...(options.observers === undefined
        ? {}
        : { observers: options.observers }),
    },
    { fixtureLabel: "nn-close" },
  );
  let closeResult: CloseResult<Effect> | undefined;
  const pending = command({
    identity: "nn.pending",
    route: ["pending"],
    summary: "Report unfinished work.",
    input: emptyInput,
    capabilities: {},
    stations: [
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.pending",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Read.",
        repairAction: null,
        guidance: {
          next: { kind: "instruction", text: "Inspect listed cases." },
        },
        independentObservable: "nn.pending:read",
      }),
    ],
    run: readsUnchanged("nn.pending"),
  });
  const closeCommand = changing({
    identity: "nn.close",
    route: ["close"],
    summary: "Close one not-needed test case.",
    input: emptyInput,
    capabilities: {},
    effectClass: "repository-local",
    effects: [options.effect],
    ifNoResult: state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_NN_LOCK_HELD",
    unresolvedCaseCause: "DOMAIN_NN_UNRESOLVED",
    stations: [
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.close",
        causeCode: "SUCCESS_COMPLETED",
        trigger: "Closed.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "nn.close:completed",
      }),
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.close",
        causeCode: "DOMAIN_NN_FAILED",
        trigger: "Refused.",
        repairAction: "Inspect.",
        guidance: { next: { kind: "instruction", text: "Inspect case." } },
        independentObservable: "nn.close:refused",
      }),
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.close",
        causeCode: "DOMAIN_NN_LOCK_HELD",
        trigger: "Held.",
        repairAction: "Inspect.",
        guidance: { handoff },
        independentObservable: "nn.close:held",
      }),
      station(allCauses, {
        ...stationWords,
        commandIdentity: "nn.close",
        causeCode: "DOMAIN_NN_UNRESOLVED",
        trigger: "Unresolved.",
        repairAction: "Inspect.",
        guidance: { handoff },
        independentObservable: "nn.close:unresolved",
      }),
    ],
    run: async (_input, context) => {
      closeResult = await state.close(context.state, {
        command: "nn.close",
        effect: options.effect,
        operationId: options.operationId,
        closureId: "c1",
        disposition: options.disposition,
        revision: options.revision,
        reason: "independent evidence reviewed",
      });
      if (closeResult.kind === "closed")
        return context.result(
          { commandIdentity: "nn.close", causeCode: "SUCCESS_COMPLETED" },
          { message: "Closed.", data: null, transaction: closeResult.proof },
        );
      return context.result(
        { commandIdentity: "nn.close", causeCode: "DOMAIN_NN_FAILED" },
        { message: "Refused.", data: null, transaction: closeResult.proof },
      );
    },
  });
  const contract = contractFor({
    cli: "nn",
    commands: [pending, closeCommand],
    causes,
    state: state.descriptor,
    installedAddons: ["state"],
  });
  await runInProcess(contract, {
    emergencyRecord: state.emergencyRecord,
  })(["close", "--json"]);
  if (closeResult === undefined) throw new Error("Expected a close result.");
  return { closeResult, state };
}

test("closing a case with one completed effect and one not-needed effect as completed records not-needed evidence", async () => {
  const root = join(temporaryRoot("c3-not-needed-close-mixed-"), "state");
  const { operationId } = await runCommand({
    root,
    effects: ["e.one", "e.two"],
    work: async (transaction) => {
      await transaction.notNeeded({
        effect: "e.two",
        reason: "already up to date",
      });
      await transaction.record(
        "e.one",
        () => Promise.resolve(),
        () => Promise.resolve(false),
      );
    },
  });
  if (operationId === undefined) throw new Error("Expected operationId.");
  const onDisk = readCase(openTestStore(root), operationId);
  if (typeof onDisk === "string") throw new Error(`Case read: ${onDisk}`);
  const { closeResult, state } = await runClose({
    root,
    effect: "e.one",
    operationId,
    revision: onDisk.revision,
    disposition: "completed",
    observers: { "e.one": () => Promise.resolve("present") },
  });
  expect(closeResult.kind).toBe("closed");
  if (closeResult.kind !== "closed")
    throw new Error(`Expected closed, got ${closeResult.kind}.`);
  expect(closeResult.closure.disposition).toBe("completed");
  expect(closeResult.closure.evidence).toEqual([
    { effect: "e.one", observation: "present" },
    { effect: "e.two", observation: "not-needed" },
  ]);
  const history = await state.history(operationId);
  expect(history.ok).toBe(true);
  if (!history.ok) throw new Error(history.reason);
  expect(history.history.status).toBe("closed");
  expect(history.history.closure?.evidence).toEqual([
    { effect: "e.one", observation: "present" },
    { effect: "e.two", observation: "not-needed" },
  ]);
});

test("closing a case as completed when all effects are not-needed is refused as evidence-insufficient", async () => {
  const root = join(temporaryRoot("c3-not-needed-close-all-nn-"), "state");
  const { operationId } = await runCommand({
    root,
    effects: ["report.write"],
    wrapStore: (store) => failAppendAt(store, 2),
    work: async (transaction) => {
      await transaction.notNeeded({
        effect: "report.write",
        reason: "recording switched off",
      });
    },
  });
  if (operationId === undefined) throw new Error("Expected operationId.");
  const onDisk = readCase(openTestStore(root), operationId);
  if (typeof onDisk === "string") throw new Error(`Case read: ${onDisk}`);
  expect(onDisk.status).toBe("unresolved");
  const { closeResult } = await runClose({
    root,
    effect: "report.write",
    operationId,
    revision: onDisk.revision,
    disposition: "completed",
  });
  expect(closeResult.kind).toBe("evidence-insufficient");
  if (closeResult.kind !== "evidence-insufficient")
    throw new Error(`Expected evidence-insufficient, got ${closeResult.kind}.`);
  expect(closeResult.classes).toEqual({ "report.write": "not-needed" });
});

test("closing a case as not-applied when effects are not-needed succeeds and records not-needed evidence", async () => {
  const root = join(temporaryRoot("c3-not-needed-close-na-"), "state");
  const { operationId } = await runCommand({
    root,
    effects: ["report.write"],
    wrapStore: (store) => failAppendAt(store, 2),
    work: async (transaction) => {
      await transaction.notNeeded({
        effect: "report.write",
        reason: "recording switched off",
      });
    },
  });
  if (operationId === undefined) throw new Error("Expected operationId.");
  const onDisk = readCase(openTestStore(root), operationId);
  if (typeof onDisk === "string") throw new Error(`Case read: ${onDisk}`);
  expect(onDisk.status).toBe("unresolved");
  const { closeResult } = await runClose({
    root,
    effect: "report.write",
    operationId,
    revision: onDisk.revision,
    disposition: "not-applied",
  });
  expect(closeResult.kind).toBe("closed");
  if (closeResult.kind !== "closed")
    throw new Error(`Expected closed, got ${closeResult.kind}.`);
  expect(closeResult.closure.disposition).toBe("not-applied");
  expect(closeResult.closure.evidence).toEqual([
    { effect: "report.write", observation: "not-needed" },
  ]);
});
