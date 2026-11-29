import { afterEach, expect } from "bun:test";
import {
  existsSync,
  mkdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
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
  CloseResult,
  ScopeDeclaration,
  TransactionResult,
} from "../../../kernel/src/addons/state/index.ts";
import { probeLease } from "../../../kernel/src/addons/state/install.ts";
import { stateAddonWithTestSeams } from "../../../kernel/src/addons/state/fixture.ts";
import { resolveCoordination } from "../../../kernel/src/addons/state/coordination.ts";
import { openRootedStore } from "../../../kernel/src/addons/state/rooted-store.ts";
import { storePaths } from "../../../kernel/src/addons/state/store.ts";
import {
  emptyInput,
  refusedHandoff,
  stationWords,
  unchanged,
} from "../kernel-repair/shapes.ts";
import { testFolder } from "../../support/test-folder.ts";
import { supportingTest } from "./harness.ts";

const causes = {
  DOMAIN_LP_LOCK_HELD: refusedHandoff,
  DOMAIN_LP_UNRESOLVED: refusedHandoff,
  DOMAIN_LP_UNAVAILABLE: refusedHandoff,
} as const satisfies CauseTable;
const allCauses = { ...commonCauses, ...causes };
const handoff = {
  handoff: {
    owner: "operator",
    reason: "Manual check required.",
    inspect: [{ kind: "command", command: "lp.pending", args: [] }],
  },
} as const;

type Effects = "note.write";
const defaultEffects: readonly [Effects, ...Effects[]] = ["note.write"];

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function workFolder(): string {
  const folder = testFolder("c3-lp-");
  folders.push(folder);
  return folder;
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
      causeCode: "DOMAIN_LP_LOCK_HELD",
      trigger: "Held.",
      repairAction: "Wait.",
      guidance: handoff,
      independentObservable: `${identity}:held`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_LP_UNRESOLVED",
      trigger: "Unresolved.",
      repairAction: "Inspect.",
      guidance: handoff,
      independentObservable: `${identity}:unresolved`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_LP_UNAVAILABLE",
      trigger: "Unavailable.",
      repairAction: "Inspect.",
      guidance: handoff,
      independentObservable: `${identity}:unavailable`,
    }),
  ];
}

function pendingCommand() {
  return command({
    identity: "lp.pending",
    route: ["pending"],
    summary: "List pending cases.",
    input: emptyInput,
    capabilities: {},
    stations: [
      station(allCauses, {
        ...stationWords,
        commandIdentity: "lp.pending",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Listed.",
        repairAction: null,
        guidance: { next: { kind: "instruction", text: "Inspect each case." } },
        independentObservable: "lp.pending:done",
      }),
    ],
    run: (_input, context) =>
      context.result(
        { commandIdentity: "lp.pending", causeCode: "SUCCESS_UNCHANGED" },
        { message: "Listed.", data: null, effects: unchanged },
      ),
  });
}

async function runApply(
  root: string,
  scope: ScopeDeclaration,
  leaveUnresolved: boolean,
): Promise<TransactionResult<Effects>> {
  const state = stateAddonWithTestSeams(
    { root, report: "lp.pending" },
    { fixtureLabel: "lp-apply" },
  );
  let outcome: TransactionResult<Effects> | undefined;
  const applyCommand = changing({
    identity: "lp.apply",
    route: ["apply"],
    summary: "Apply a test note.",
    input: emptyInput,
    capabilities: {},
    effectClass: "repository-local",
    effects: defaultEffects,
    ifNoResult: state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_LP_LOCK_HELD",
    unresolvedCaseCause: "DOMAIN_LP_UNRESOLVED",
    stations: buildStations("lp.apply"),
    run: async (_input, context) => {
      outcome = await state.transaction(
        context.state,
        { command: "lp.apply", scope },
        async (transaction: EffectTransaction<Effects>) => {
          await transaction.record(
            "note.write",
            () => Promise.resolve("ok"),
            () => Promise.resolve(!leaveUnresolved),
          );
        },
      );
      if (
        outcome.kind === "ran" &&
        outcome.proof.transactionState === "completed"
      )
        return context.result(
          { commandIdentity: "lp.apply", causeCode: "SUCCESS_COMPLETED" },
          { message: "Done.", data: null, transaction: outcome.proof },
        );
      return context.result(
        { commandIdentity: "lp.apply", causeCode: "DOMAIN_LP_UNAVAILABLE" },
        { message: "Stopped.", data: null, effects: unchanged },
      );
    },
  });
  const contract = contractFor({
    cli: "lp",
    installedAddons: ["state"],
    state: state.descriptor,
    causes: allCauses,
    commands: [applyCommand, pendingCommand()],
  });
  await runInProcess(contract, {
    emergencyRecord: state.emergencyRecord,
  })(["apply", "--json"]);
  if (outcome === undefined) throw new Error("Expected a transaction outcome.");
  return outcome;
}

async function runClose(
  root: string,
  operationId: string,
  revision: string,
): Promise<CloseResult<Effects>> {
  const state = stateAddonWithTestSeams(
    {
      root,
      report: "lp.pending",
      observers: { "note.write": () => Promise.resolve("present") },
    },
    { fixtureLabel: "lp-close" },
  );
  let outcome: CloseResult<Effects> | undefined;
  const closeCommand = changing({
    identity: "lp.close",
    route: ["close"],
    summary: "Close a test case.",
    input: emptyInput,
    capabilities: {},
    effectClass: "repository-local",
    effects: defaultEffects,
    ifNoResult: state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_LP_LOCK_HELD",
    unresolvedCaseCause: "DOMAIN_LP_UNRESOLVED",
    stations: buildStations("lp.close"),
    run: async (_input, context) => {
      outcome = await state.close(context.state, {
        command: "lp.close",
        effect: "note.write",
        operationId,
        closureId: "c1",
        disposition: "completed",
        revision,
        reason: "independent evidence reviewed",
      });
      if (outcome.kind === "closed")
        return context.result(
          { commandIdentity: "lp.close", causeCode: "SUCCESS_COMPLETED" },
          { message: "Closed.", data: null, transaction: outcome.proof },
        );
      return context.result(
        { commandIdentity: "lp.close", causeCode: "DOMAIN_LP_UNAVAILABLE" },
        { message: "Refused.", data: null, effects: unchanged },
      );
    },
  });
  const contract = contractFor({
    cli: "lp",
    installedAddons: ["state"],
    state: state.descriptor,
    causes: allCauses,
    commands: [closeCommand, pendingCommand()],
  });
  await runInProcess(contract, {
    emergencyRecord: state.emergencyRecord,
  })(["close", "--json"]);
  if (outcome === undefined) throw new Error("Expected a close outcome.");
  return outcome;
}

supportingTest(
  "LP01.probe-lease-returns-live-free-or-unreadable: probeLease maps held to free (releasing it), busy to live, and any failure to unreadable",
  () => {
    let released = false;
    expect(
      probeLease(
        {
          tryLock: () => ({
            kind: "held",
            release: () => {
              released = true;
            },
          }),
        },
        `op-${"1".repeat(32)}`,
      ),
    ).toBe("free");
    expect(released).toBe(true);
    expect(
      probeLease({ tryLock: () => ({ kind: "busy" }) }, `op-${"1".repeat(32)}`),
    ).toBe("live");
    expect(
      probeLease(
        { tryLock: () => ({ kind: "failed", code: "ENOENT" }) },
        `op-${"1".repeat(32)}`,
      ),
    ).toBe("unreadable");
    expect(
      probeLease(
        { tryLock: () => ({ kind: "failed", code: "EACCES" }) },
        `op-${"1".repeat(32)}`,
      ),
    ).toBe("unreadable");
    return Promise.resolve();
  },
);

supportingTest(
  "LP02.closer-and-admission-refuse-unreadable-lease: a closer refuses lease-unreadable when a conflicting case's lease is unreadable, refuses held-lock when live, and closes when free",
  async () => {
    const base = workFolder();
    const root = join(base, "state");
    const dataDir = join(base, "data");
    mkdirSync(dataDir, { recursive: true });
    const targetPath = join(dataDir, "x.txt");
    const aliasPath = join(dataDir, "y.txt");

    const target = await runApply(
      root,
      { resources: [{ resource: "note", path: targetPath }] },
      true,
    );
    const other = await runApply(
      root,
      { resources: [{ resource: "note", path: aliasPath }] },
      true,
    );
    if (target.kind !== "ran" || other.kind !== "ran")
      throw new Error("Expected two unresolved cases.");

    writeFileSync(targetPath, "v1");
    symlinkSync(targetPath, aliasPath);

    const state = stateAddonWithTestSeams(
      { root, report: "lp.pending" },
      { fixtureLabel: "lp-history" },
    );
    const targetHistory = await state.history(target.operationId);
    if (!targetHistory.ok) throw new Error("Expected target history.");

    const otherLeasePath = join(
      root,
      "operations",
      other.operationId,
      "owner.lease",
    );
    rmSync(otherLeasePath);

    const unreadableAdmission = await runApply(
      root,
      { resources: [{ resource: "note", path: aliasPath }] },
      false,
    );
    expect(unreadableAdmission).toMatchObject({
      kind: "unavailable",
      reason: "lease-unreadable",
    });

    const unreadableClose = await runClose(
      root,
      target.operationId,
      targetHistory.history.journal.revision,
    );
    expect(unreadableClose).toMatchObject({
      kind: "unavailable",
      reason: "lease-unreadable",
    });
    expect(
      existsSync(join(root, "operations", target.operationId, "closure")),
    ).toBe(false);

    writeFileSync(otherLeasePath, "");
    const route = resolveCoordination();
    if (!route.available) throw new Error("Expected coordination route.");
    const opened = openRootedStore(root);
    if (opened.kind !== "opened") throw new Error("Expected rooted store.");
    const held = route.tryLock(
      opened.store,
      storePaths.operationFile(other.operationId, "owner.lease"),
      false,
    );
    if (held.kind !== "held") throw new Error("Expected to hold other lease.");
    try {
      const liveClose = await runClose(
        root,
        target.operationId,
        targetHistory.history.journal.revision,
      );
      expect(liveClose).toMatchObject({
        kind: "held-lock",
        operationId: other.operationId,
      });
    } finally {
      held.release();
    }

    const freeClose = await runClose(
      root,
      target.operationId,
      targetHistory.history.journal.revision,
    );
    expect(freeClose.kind).toBe("closed");
    expect(
      existsSync(join(root, "operations", target.operationId, "closure")),
    ).toBe(true);
  },
);
