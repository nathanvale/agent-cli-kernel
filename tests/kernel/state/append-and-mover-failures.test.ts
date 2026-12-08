import { afterEach, expect } from "bun:test";
import { existsSync, readFileSync, rmSync } from "node:fs";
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
import type {
  ScopeDeclaration,
  TransactionResult,
} from "../../../kernel/src/addons/state/index.ts";
import { stateAddonWithTestSeams } from "../../../kernel/src/addons/state/fixture.ts";
import type { RootedStore } from "../../../kernel/src/addons/state/rooted-store.ts";
import {
  appendSettlingEvent,
  appendStartedEvent,
  ensureStore,
  stageOperation,
  commitOperation,
  storePaths,
  unflaggedWriteGate,
} from "../../../kernel/src/addons/state/store.ts";
import { parseRecords } from "../../../kernel/src/addons/state/framing.ts";
import {
  emptyInput,
  refusedHandoff,
  stationWords,
  unchanged,
} from "../kernel-repair/shapes.ts";
import { testFolder } from "../../support/test-folder.ts";
import { supportingTest } from "./harness.ts";

const causes = {
  DOMAIN_AF2_LOCK_HELD: refusedHandoff,
  DOMAIN_AF2_UNRESOLVED: refusedHandoff,
  DOMAIN_AF2_UNAVAILABLE: refusedHandoff,
} as const satisfies CauseTable;
const allCauses = { ...commonCauses, ...causes };
const handoff = {
  handoff: {
    owner: "operator",
    reason: "Manual check required.",
    inspect: [{ kind: "command", command: "af2.pending", args: [] }],
  },
} as const;

type Effects = "note.write";
const defaultEffects: readonly [Effects, ...Effects[]] = ["note.write"];

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function stateRoot(): string {
  const folder = testFolder("c3-af2-");
  folders.push(folder);
  return join(folder, "state");
}

function keyScope(key: string): ScopeDeclaration {
  return { resources: [{ resource: "note", key }] };
}

function buildStations<Id extends string>(identity: Id) {
  return [
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "SUCCESS_COMPLETED",
      trigger: "Completed.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      independentObservable: `${identity}:done`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_AF2_LOCK_HELD",
      trigger: "Held.",
      repairAction: "Wait.",
      guidance: handoff,
      independentObservable: `${identity}:held`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_AF2_UNRESOLVED",
      trigger: "Unresolved.",
      repairAction: "Inspect.",
      guidance: handoff,
      independentObservable: `${identity}:unresolved`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_AF2_UNAVAILABLE",
      trigger: "Unavailable.",
      repairAction: "Inspect.",
      guidance: handoff,
      independentObservable: `${identity}:unavailable`,
    }),
  ];
}

function pendingCommand() {
  return command({
    identity: "af2.pending",
    route: ["pending"],
    summary: "List pending cases.",
    input: emptyInput,
    capabilities: {},
    stations: [
      station(allCauses, {
        ...stationWords,
        commandIdentity: "af2.pending",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Listed.",
        repairAction: null,
        guidance: { next: { kind: "instruction", text: "Inspect each case." } },
        independentObservable: "af2.pending:done",
      }),
    ],
    run: (_input, context) =>
      context.result(
        { commandIdentity: "af2.pending", causeCode: "SUCCESS_UNCHANGED" },
        { message: "Listed.", data: null, effects: unchanged },
      ),
  });
}

function wrapAppendFailure(
  store: RootedStore,
  mode: "write" | "flush",
  failOnCall: number,
): RootedStore {
  let calls = 0;
  return {
    ...store,
    openWrite(path, options) {
      const result = store.openWrite(path, options);
      if (result.kind !== "opened" || options.mode !== "append") return result;
      calls += 1;
      const shouldFail = calls === failOnCall;
      const handle = result.handle;
      return {
        kind: "opened",
        handle: {
          ...handle,
          writeAll(bytes) {
            if (shouldFail && mode === "write")
              throw new Error("EIO: planted append write failure");
            handle.writeAll(bytes);
          },
          sync() {
            if (shouldFail && mode === "flush")
              throw new Error("EIO: planted append flush failure");
            handle.sync();
          },
        },
      };
    },
  };
}

function wrapMoverFlushFailure(store: RootedStore): RootedStore {
  return {
    ...store,
    syncFolder(path) {
      if (path === storePaths.settled)
        throw new Error("EIO: planted mover folder flush failure");
      return store.syncFolder(path);
    },
  };
}

supportingTest(
  "AM01.failed-append-write-or-flush-stops-further-writes-to-that-case: after any failed append write or flush, store refuses every later append to that case and writes no further bytes",
  () => {
    for (const mode of ["write", "flush"] as const) {
      const root = stateRoot();
      const ensured = ensureStore(root);
      if (ensured.kind !== "ready") throw new Error("Expected store.");
      const raw = ensured.store;
      const gate = unflaggedWriteGate();
      const id = `op-${"a".repeat(32)}`;
      const staged = stageOperation(
        gate,
        raw,
        {
          operationId: id,
          commandIdentity: "af2.apply",
          runId: "run-1",
          effects: ["note.write"],
          scope: {
            resources: [{ resource: "note", key: "a", keys: ["key:a"] }],
            invariants: [],
            unknown: false,
            keys: ["key:a"],
          },
          revisions: {},
          facts: null,
          approval: null,
          closes: null,
          owner: { lease: "owner.lease", pid: 1, startedAt: 1 },
          coordination: [],
        },
        () => () => {},
        true,
      );
      if (!staged.ok) throw new Error("Expected staged operation.");
      const eventsPath = commitOperation(gate, raw, id, staged.staged);
      const wrapped = wrapAppendFailure(raw, mode, 1);

      expect(() => {
        appendStartedEvent(gate, wrapped, eventsPath, "effect-started", {
          effect: "note.write",
        });
      }).toThrow(`EIO: planted append ${mode} failure`);

      const bytesAfterFailure = readFileSync(
        join(root, "operations", id, "events"),
      );
      const stoppedMessage =
        "An earlier journal append write or flush failed, so nothing more is appended to this case.";
      expect(() => {
        appendSettlingEvent(wrapped, eventsPath, "effect-confirmed", {
          effect: "note.write",
        });
      }).toThrow(stoppedMessage);
      expect(() => {
        appendSettlingEvent(wrapped, eventsPath, "completion", {
          completed: ["note.write"],
        });
      }).toThrow(stoppedMessage);

      const bytesAfterRefusals = readFileSync(
        join(root, "operations", id, "events"),
      );
      expect(bytesAfterRefusals).toEqual(bytesAfterFailure);
      staged.releaseLease();
    }
    return Promise.resolve();
  },
);

supportingTest(
  "AM02.run-result-kept-and-storage-failure-reported-separately: when effect-confirmed flush fails or operation error collides with effect-unconfirmed write failure, the run keeps its result and reports storageFailure separately with no later append",
  async () => {
    const root1 = stateRoot();
    let capturedResult: string | undefined;
    let outcome1: TransactionResult<Effects> | undefined;
    const state1 = stateAddonWithTestSeams(
      { root: root1, report: "af2.pending" },
      {
        fixtureLabel: "am02-flush",
        wrapStore: (store) => wrapAppendFailure(store, "flush", 2),
      },
    );
    const apply1 = changing({
      identity: "af2.apply",
      route: ["apply"],
      summary: "Apply.",
      input: emptyInput,
      capabilities: {},
      effectClass: "repository-local",
      effects: defaultEffects,
      ifNoResult: state1.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_AF2_LOCK_HELD",
      unresolvedCaseCause: "DOMAIN_AF2_UNRESOLVED",
      stations: buildStations("af2.apply"),
      run: async (_input, context) => {
        outcome1 = await state1.transaction(
          context.state,
          { command: "af2.apply", scope: keyScope("a") },
          async (transaction: EffectTransaction<Effects>) => {
            capturedResult = await transaction.record(
              "note.write",
              () => Promise.resolve("kept-value"),
              () => Promise.resolve(true),
            );
          },
        );
        return context.result(
          { commandIdentity: "af2.apply", causeCode: "DOMAIN_AF2_UNAVAILABLE" },
          { message: "Done.", data: null, effects: unchanged },
        );
      },
    });
    const contract1 = contractFor({
      cli: "af2",
      installedAddons: ["state"],
      state: state1.descriptor,
      causes: allCauses,
      commands: [apply1, pendingCommand()],
    });
    await runInProcess(contract1, {
      emergencyRecord: state1.emergencyRecord,
    })(["apply", "--json"]);

    expect(capturedResult).toBe("kept-value");
    expect(outcome1?.kind).toBe("ran");
    if (outcome1?.kind !== "ran") throw new Error("Expected ran.");
    expect(outcome1.workFailed).toBe(false);
    expect(outcome1.storageFailure).toContain(
      "EIO: planted append flush failure",
    );
    expect(outcome1.proof.transactionState).toBe("unknown");
    expect(outcome1.proof.effects.inventoryComplete).toBe(false);
    const parsed1 = parseRecords(
      readFileSync(join(root1, "operations", outcome1.operationId, "events")),
    );
    expect(parsed1.ok).toBe(true);
    if (parsed1.ok)
      expect(parsed1.records.map((entry) => entry.kind)).not.toContain(
        "completion",
      );

    const root2 = stateRoot();
    let caughtError: string | undefined;
    let outcome2: TransactionResult<Effects> | undefined;
    const state2 = stateAddonWithTestSeams(
      { root: root2, report: "af2.pending" },
      {
        fixtureLabel: "am02-op-err",
        wrapStore: (store) => wrapAppendFailure(store, "write", 2),
      },
    );
    const apply2 = changing({
      identity: "af2.apply",
      route: ["apply"],
      summary: "Apply.",
      input: emptyInput,
      capabilities: {},
      effectClass: "repository-local",
      effects: defaultEffects,
      ifNoResult: state2.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_AF2_LOCK_HELD",
      unresolvedCaseCause: "DOMAIN_AF2_UNRESOLVED",
      stations: buildStations("af2.apply"),
      run: async (_input, context) => {
        outcome2 = await state2.transaction(
          context.state,
          { command: "af2.apply", scope: keyScope("b") },
          async (transaction: EffectTransaction<Effects>) => {
            try {
              await transaction.record(
                "note.write",
                () => Promise.reject(new Error("domain-operation-error")),
                () => Promise.resolve(false),
              );
            } catch (error) {
              caughtError =
                error instanceof Error ? error.message : String(error);
            }
          },
        );
        return context.result(
          { commandIdentity: "af2.apply", causeCode: "DOMAIN_AF2_UNAVAILABLE" },
          { message: "Done.", data: null, effects: unchanged },
        );
      },
    });
    const contract2 = contractFor({
      cli: "af2",
      installedAddons: ["state"],
      state: state2.descriptor,
      causes: allCauses,
      commands: [apply2, pendingCommand()],
    });
    await runInProcess(contract2, {
      emergencyRecord: state2.emergencyRecord,
    })(["apply", "--json"]);

    expect(caughtError).toBe("domain-operation-error");
    expect(outcome2?.kind).toBe("ran");
    if (outcome2?.kind !== "ran") throw new Error("Expected ran.");
    expect(outcome2.workFailed).toBe(false);
    expect(outcome2.storageFailure).toContain(
      "EIO: planted append write failure",
    );
    const parsed2 = parseRecords(
      readFileSync(join(root2, "operations", outcome2.operationId, "events")),
    );
    expect(parsed2.ok).toBe(true);
    if (parsed2.ok)
      expect(parsed2.records.map((entry) => entry.kind)).toEqual([
        "effect-started",
      ]);
  },
);

supportingTest(
  "AM03.mover-reports-moved-unconfirmed-on-failed-folder-flush: when flushMoves throws after moving a settled case, the transaction keeps its own result and reports the moved-but-unconfirmed case id",
  async () => {
    const root = stateRoot();
    let firstId: string | undefined;
    const seedState = stateAddonWithTestSeams(
      { root, report: "af2.pending" },
      { fixtureLabel: "am03-seed" },
    );
    const seedApply = changing({
      identity: "af2.apply",
      route: ["apply"],
      summary: "Apply.",
      input: emptyInput,
      capabilities: {},
      effectClass: "repository-local",
      effects: defaultEffects,
      ifNoResult: seedState.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_AF2_LOCK_HELD",
      unresolvedCaseCause: "DOMAIN_AF2_UNRESOLVED",
      stations: buildStations("af2.apply"),
      run: async (_input, context) => {
        const result = await seedState.transaction(
          context.state,
          { command: "af2.apply", scope: keyScope("a") },
          async (transaction: EffectTransaction<Effects>) => {
            await transaction.record(
              "note.write",
              () => Promise.resolve("ok"),
              () => Promise.resolve(true),
            );
          },
        );
        if (result.kind === "ran") firstId = result.operationId;
        return context.result(
          { commandIdentity: "af2.apply", causeCode: "SUCCESS_COMPLETED" },
          { message: "Done.", data: null, transaction: result.proof },
        );
      },
    });
    const seedContract = contractFor({
      cli: "af2",
      installedAddons: ["state"],
      state: seedState.descriptor,
      causes: allCauses,
      commands: [seedApply, pendingCommand()],
    });
    await runInProcess(seedContract, {
      emergencyRecord: seedState.emergencyRecord,
    })(["apply", "--json"]);
    if (firstId === undefined) throw new Error("Expected first operation id.");

    const reports: {
      readonly examined: number;
      readonly moved: number;
      readonly unconfirmed: readonly string[] | undefined;
    }[] = [];
    let secondOutcome: TransactionResult<Effects> | undefined;
    const moverState = stateAddonWithTestSeams(
      { root, report: "af2.pending" },
      {
        fixtureLabel: "am03-mover",
        wrapStore: wrapMoverFlushFailure,
        moverReport: (examined, moved, unconfirmed) => {
          reports.push({ examined, moved, unconfirmed });
        },
      },
    );
    const moverApply = changing({
      identity: "af2.apply",
      route: ["apply"],
      summary: "Apply.",
      input: emptyInput,
      capabilities: {},
      effectClass: "repository-local",
      effects: defaultEffects,
      ifNoResult: moverState.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_AF2_LOCK_HELD",
      unresolvedCaseCause: "DOMAIN_AF2_UNRESOLVED",
      stations: buildStations("af2.apply"),
      run: async (_input, context) => {
        secondOutcome = await moverState.transaction(
          context.state,
          { command: "af2.apply", scope: keyScope("b") },
          async (transaction: EffectTransaction<Effects>) => {
            await transaction.record(
              "note.write",
              () => Promise.resolve("ok"),
              () => Promise.resolve(true),
            );
          },
        );
        return context.result(
          { commandIdentity: "af2.apply", causeCode: "SUCCESS_COMPLETED" },
          { message: "Done.", data: null, transaction: secondOutcome.proof },
        );
      },
    });
    const moverContract = contractFor({
      cli: "af2",
      installedAddons: ["state"],
      state: moverState.descriptor,
      causes: allCauses,
      commands: [moverApply, pendingCommand()],
    });
    await runInProcess(moverContract, {
      emergencyRecord: moverState.emergencyRecord,
    })(["apply", "--json"]);

    expect(existsSync(join(root, "settled", firstId))).toBe(true);
    expect(secondOutcome?.kind).toBe("ran");
    if (secondOutcome?.kind !== "ran") throw new Error("Expected ran.");
    expect(secondOutcome.workFailed).toBe(false);
    expect(secondOutcome.proof.transactionState).toBe("completed");
    expect(secondOutcome.movedUnconfirmed).toEqual([firstId]);
    expect(reports).toEqual([
      { examined: 1, moved: 1, unconfirmed: [firstId] },
    ]);
  },
);
