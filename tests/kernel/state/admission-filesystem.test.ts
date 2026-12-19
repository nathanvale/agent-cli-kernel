import { afterEach, expect, test } from "bun:test";
import { existsSync, rmSync, statfsSync } from "node:fs";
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
import {
  admissionFilesystemReason,
  unsupportedFilesystemRepairAction,
} from "../../../kernel/src/addons/state/index.ts";
import type {
  CloseResult,
  ScopeDeclaration,
  TransactionResult,
} from "../../../kernel/src/addons/state/index.ts";
import { stateAddonWithTestSeams } from "../../../kernel/src/addons/state/fixture.ts";
import type {
  CapabilityQualificationRow,
  FactOverrides,
  Phase,
} from "../../../kernel/src/addons/state/fixture.ts";
import { resolveCoordination } from "../../../kernel/src/addons/state/coordination.ts";
import {
  emptyInput,
  refusedHandoff,
  stationWords,
  unchanged,
} from "../kernel-repair/shapes.ts";
import { testFolder } from "../../support/test-folder.ts";
import { supportingTest } from "./harness.ts";

const causes = {
  DOMAIN_AF_LOCK_HELD: refusedHandoff,
  DOMAIN_AF_UNRESOLVED: refusedHandoff,
  DOMAIN_AF_UNAVAILABLE: refusedHandoff,
} as const satisfies CauseTable;
const allCauses = { ...commonCauses, ...causes };
const handoff = {
  handoff: {
    owner: "operator",
    reason: "Manual check required.",
    inspect: [{ kind: "command", command: "af.pending", args: [] }],
  },
} as const;

type Effects = "note.write";
const defaultEffects: readonly [Effects, ...Effects[]] = ["note.write"];

const expectedRepairAction =
  "Move the state folder to a local disk on this machine by setting XDG_STATE_HOME to a local folder (for example ~/.local/state on the Mac, or a folder under the guest's own home), run the command again, and never share one state folder between the Mac and a guest.";

const folders: string[] = [];
afterEach(() => {
  for (const folder of folders.splice(0))
    rmSync(folder, { recursive: true, force: true });
});

function stateRoot(): string {
  const folder = testFolder("c3-af-");
  folders.push(folder);
  return join(folder, "state");
}

function keyScope(key: string): ScopeDeclaration {
  return { resources: [{ resource: "note", key }] };
}

function candidateRow(os: "linux" | "darwin"): CapabilityQualificationRow {
  const route = resolveCoordination();
  const base = {
    id: os === "linux" ? "test-local-btrfs" : "test-local-apfs",
    majorRelease: "7",
    observedRelease: "7.0.0",
    primitive: route.available ? route.route : "unavailable",
    processIdentity: "open-file-description-lock",
    bootIdentitySource:
      os === "linux"
        ? "/proc/sys/kernel/random/boot_id"
        : "sysctl kern.bootsessionuuid",
    namespace: "host",
    delegatedWriters: "boot-identity",
    failureCases: [
      "A state root moved to another machine: no machine identity is recorded (journal version 2 closure design, decision P).",
    ] as const,
    evidence: {
      record: "tests/kernel/state/capability-qualification/linux-7-btrfs.json",
      review: {
        session: "reviewer-session",
        date: "2026-11-29",
        record:
          "tests/kernel/state/capability-qualification/linux-7-btrfs.review.json",
      },
    },
  };
  return os === "linux"
    ? { ...base, os: "linux", filesystem: { name: "btrfs", type: 0x9123683e } }
    : { ...base, os: "darwin", filesystem: { name: "apfs" } };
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
      causeCode: "DOMAIN_AF_LOCK_HELD",
      trigger: "Held.",
      repairAction: "Wait.",
      guidance: handoff,
      independentObservable: `${identity}:held`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_AF_UNRESOLVED",
      trigger: "Unresolved.",
      repairAction: "Inspect.",
      guidance: handoff,
      independentObservable: `${identity}:unresolved`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_AF_UNAVAILABLE",
      trigger: "Unavailable.",
      repairAction: "Inspect.",
      guidance: handoff,
      independentObservable: `${identity}:unavailable`,
    }),
  ];
}

async function runAdmission(options: {
  readonly root: string;
  readonly factOverrides: FactOverrides;
  readonly os?: "linux" | "darwin";
  readonly phase?: (name: Phase) => Promise<void>;
  readonly leaveUnresolved?: boolean;
}) {
  const phases: Phase[] = [];
  const state = stateAddonWithTestSeams(
    {
      root: options.root,
      report: "af.pending",
      observers: {
        "note.write": () => Promise.resolve("present"),
      },
    },
    {
      fixtureLabel: "af-test",
      candidateRow: candidateRow(
        options.os ?? (process.platform === "darwin" ? "darwin" : "linux"),
      ),
      factOverrides: options.factOverrides,
      phase: async (name) => {
        phases.push(name);
        await options.phase?.(name);
      },
    },
  );
  let outcome: TransactionResult<Effects> | undefined;
  const applyCommand = changing({
    identity: "af.apply",
    route: ["apply"],
    summary: "Apply a test note.",
    input: emptyInput,
    capabilities: {},
    effectClass: "repository-local",
    effects: defaultEffects,
    ifNoResult: state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_AF_LOCK_HELD",
    unresolvedCaseCause: "DOMAIN_AF_UNRESOLVED",
    stations: buildStations("af.apply"),
    run: async (_input, context) => {
      outcome = await state.transaction(
        context.state,
        { command: "af.apply", scope: keyScope("a") },
        async (transaction: EffectTransaction<Effects>) => {
          await transaction.record(
            "note.write",
            () => Promise.resolve("ok"),
            () => Promise.resolve(options.leaveUnresolved !== true),
          );
        },
      );
      if (outcome.kind !== "ran") {
        const causeCode =
          outcome.kind === "held-lock"
            ? "DOMAIN_AF_LOCK_HELD"
            : outcome.kind === "unresolved-case"
              ? "DOMAIN_AF_UNRESOLVED"
              : "DOMAIN_AF_UNAVAILABLE";
        return context.result(
          { commandIdentity: "af.apply", causeCode },
          { message: "Refused.", data: null, effects: unchanged },
        );
      }
      if (outcome.proof.transactionState === "completed")
        return context.result(
          { commandIdentity: "af.apply", causeCode: "SUCCESS_COMPLETED" },
          {
            message: "Done.",
            data: { operationId: outcome.operationId },
            transaction: outcome.proof,
          },
        );
      return context.result(
        { commandIdentity: "af.apply", causeCode: "DOMAIN_AF_UNAVAILABLE" },
        { message: "Unconfirmed.", data: null, effects: unchanged },
      );
    },
  });
  const pendingCommand = command({
    identity: "af.pending",
    route: ["pending"],
    summary: "List pending cases.",
    input: emptyInput,
    capabilities: {},
    stations: [
      station(allCauses, {
        ...stationWords,
        commandIdentity: "af.pending",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Listed.",
        repairAction: null,
        guidance: {
          next: { kind: "instruction", text: "Inspect each case." },
        },
        independentObservable: "af.pending:done",
      }),
    ],
    run: (_input, context) =>
      context.result(
        { commandIdentity: "af.pending", causeCode: "SUCCESS_UNCHANGED" },
        { message: "Listed.", data: null, effects: unchanged },
      ),
  });
  const contract = contractFor({
    cli: "af",
    installedAddons: ["state"],
    state: state.descriptor,
    causes: allCauses,
    commands: [applyCommand, pendingCommand],
  });
  await runInProcess(contract, {
    emergencyRecord: state.emergencyRecord,
  })(["apply", "--json"]);
  if (outcome === undefined) throw new Error("Expected a transaction outcome.");
  return { outcome, phases, state };
}

async function runClose(options: {
  readonly root: string;
  readonly operationId: string;
  readonly revision: string;
  readonly factOverrides: FactOverrides;
  readonly os?: "linux" | "darwin";
}): Promise<CloseResult<Effects>> {
  const state = stateAddonWithTestSeams(
    {
      root: options.root,
      report: "af.pending",
      observers: {
        "note.write": () => Promise.resolve("present"),
      },
    },
    {
      fixtureLabel: "af-close",
      candidateRow: candidateRow(
        options.os ?? (process.platform === "darwin" ? "darwin" : "linux"),
      ),
      factOverrides: options.factOverrides,
    },
  );
  let outcome: CloseResult<Effects> | undefined;
  const closeCommand = changing({
    identity: "af.close",
    route: ["close"],
    summary: "Close a test case.",
    input: emptyInput,
    capabilities: {},
    effectClass: "repository-local",
    effects: defaultEffects,
    ifNoResult: state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_AF_LOCK_HELD",
    unresolvedCaseCause: "DOMAIN_AF_UNRESOLVED",
    stations: buildStations("af.close"),
    run: async (_input, context) => {
      outcome = await state.close(context.state, {
        command: "af.close",
        effect: "note.write",
        operationId: options.operationId,
        closureId: "c1",
        disposition: "completed",
        revision: options.revision,
        reason: "independent evidence reviewed",
      });
      if (outcome.kind === "closed")
        return context.result(
          { commandIdentity: "af.close", causeCode: "SUCCESS_COMPLETED" },
          {
            message: "Closed.",
            data: { closureId: outcome.closure.closureId },
            transaction: outcome.proof,
          },
        );
      return context.result(
        { commandIdentity: "af.close", causeCode: "DOMAIN_AF_UNAVAILABLE" },
        { message: "Close refused.", data: null, effects: unchanged },
      );
    },
  });
  const pendingCommand = command({
    identity: "af.pending",
    route: ["pending"],
    summary: "List pending cases.",
    input: emptyInput,
    capabilities: {},
    stations: [
      station(allCauses, {
        ...stationWords,
        commandIdentity: "af.pending",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Listed.",
        repairAction: null,
        guidance: {
          next: { kind: "instruction", text: "Inspect each case." },
        },
        independentObservable: "af.pending:done",
      }),
    ],
    run: (_input, context) =>
      context.result(
        { commandIdentity: "af.pending", causeCode: "SUCCESS_UNCHANGED" },
        { message: "Listed.", data: null, effects: unchanged },
      ),
  });
  const contract = contractFor({
    cli: "af",
    installedAddons: ["state"],
    state: state.descriptor,
    causes: allCauses,
    commands: [closeCommand, pendingCommand],
  });
  await runInProcess(contract, {
    emergencyRecord: state.emergencyRecord,
  })(["close", "--json"]);
  if (outcome === undefined) throw new Error("Expected a close outcome.");
  return outcome;
}

supportingTest(
  "AF01.local-filesystem-allowed-at-admission: local Linux filesystems pass ordinary admission",
  async () => {
    for (const type of [0x9123683e, 0xef53, 0x58465342, 0x01021994]) {
      const root = stateRoot();
      const { outcome, phases } = await runAdmission({
        root,
        os: "linux",
        factOverrides: { os: "linux", filesystem: type },
      });
      expect(outcome.kind).toBe("ran");
      expect(outcome.proof.transactionState).toBe("completed");
      expect(phases).toContain("admission-wait");
    }
  },
);

if (process.platform === "darwin") {
  supportingTest(
    "AF01b.darwin-local-and-orbstack-nfs: local Darwin APFS passes ordinary admission and OrbStack NFS refuses before lock",
    async () => {
      const localRoot = stateRoot();
      const localType = statfsSync("/").type;
      const allowed = await runAdmission({
        root: localRoot,
        os: "darwin",
        factOverrides: { os: "darwin", filesystem: localType },
      });
      expect(allowed.outcome.kind).toBe("ran");
      expect(allowed.outcome.proof.transactionState).toBe("completed");
      expect(allowed.phases).toContain("admission-wait");

      const nfsRoot = stateRoot();
      const nfsType = localType + 1;
      const refused = await runAdmission({
        root: nfsRoot,
        os: "darwin",
        factOverrides: { os: "darwin", filesystem: nfsType },
      });
      expect(refused.outcome).toMatchObject({
        kind: "unavailable",
        reason: admissionFilesystemReason,
        repairAction: expectedRepairAction,
      });
      if (refused.outcome.kind !== "unavailable")
        throw new Error("Expected unavailable for darwin-orbstack-nfs.");
      expect(refused.outcome.detail).toContain("os darwin");
      expect(refused.outcome.detail).toContain(
        `0x${nfsType.toString(16).toUpperCase()}`,
      );
      expect(refused.phases).not.toContain("admission-wait");
      expect(existsSync(nfsRoot)).toBe(false);
    },
  );
} else {
  test(`AF01b.darwin-local-and-orbstack-nfs UNPROVED on ${process.platform}: requires macOS APFS root volume`, () => {
    expect(process.platform).not.toBe("darwin");
  });
}

supportingTest(
  "AF02.network-shared-and-unknown-filesystems-refused-before-lock: network, shared, Tart/unknown, and unreadable filesystems refuse before taking the admission lock with observed facts and the one-line repair action",
  async () => {
    expect(unsupportedFilesystemRepairAction).toBe(expectedRepairAction);
    const cases: readonly {
      readonly label: string;
      readonly os: "linux" | "darwin";
      readonly overrides: FactOverrides;
      readonly expectedFact: string;
    }[] = [
      {
        label: "linux-nfs",
        os: "linux",
        overrides: { os: "linux", filesystem: 0x6969 },
        expectedFact: "0x6969",
      },
      {
        label: "linux-smb",
        os: "linux",
        overrides: { os: "linux", filesystem: 0xff534d42 },
        expectedFact: "0xFF534D42",
      },
      {
        label: "linux-fuse-shared",
        os: "linux",
        overrides: { os: "linux", filesystem: 0x65735546 },
        expectedFact: "0x65735546",
      },
      {
        label: "linux-9p-shared",
        os: "linux",
        overrides: { os: "linux", filesystem: 0x01021997 },
        expectedFact: "0x1021997",
      },
      {
        label: "linux-tart-unknown",
        os: "linux",
        overrides: { os: "linux", filesystem: 0x12345678 },
        expectedFact: "0x12345678",
      },
      {
        label: "linux-unreadable",
        os: "linux",
        overrides: { os: "linux", filesystem: null },
        expectedFact: "unreadable",
      },
    ];
    for (const entry of cases) {
      const root = stateRoot();
      const { outcome, phases } = await runAdmission({
        root,
        os: entry.os,
        factOverrides: entry.overrides,
      });
      expect(outcome).toMatchObject({
        kind: "unavailable",
        reason: admissionFilesystemReason,
        repairAction: expectedRepairAction,
      });
      if (outcome.kind !== "unavailable")
        throw new Error(`Expected unavailable for ${entry.label}.`);
      expect(outcome.detail).toContain(`os ${entry.os}`);
      expect(outcome.detail).toContain(entry.expectedFact);
      expect(phases).not.toContain("admission-wait");
      expect(existsSync(root)).toBe(false);
    }
  },
);

supportingTest(
  "AF03.overlay-allowed-for-locking-refused-at-closure: Linux overlay passes ordinary admission locking and is still refused at closure",
  async () => {
    const root = stateRoot();
    const overlayFacts: FactOverrides = {
      os: "linux",
      release: "7.0.0",
      filesystem: 0x794c7630,
      bootIdentity: "boot-overlay",
    };
    const { outcome, phases, state } = await runAdmission({
      root,
      os: "linux",
      factOverrides: overlayFacts,
      leaveUnresolved: true,
    });
    expect(outcome.kind).toBe("ran");
    expect(phases).toContain("admission-wait");
    if (outcome.kind !== "ran") throw new Error("Expected ran on overlay.");
    const history = await state.history(outcome.operationId);
    if (!history.ok) throw new Error("Expected history.");
    const closed = await runClose({
      root,
      operationId: outcome.operationId,
      revision: history.history.journal.revision,
      os: "linux",
      factOverrides: overlayFacts,
    });
    expect(closed).toMatchObject({
      kind: "unavailable",
      reason: "stopped-owner-proof-unqualified",
    });
    if (closed.kind !== "unavailable")
      throw new Error("Expected closure refusal on overlay.");
    expect(closed.detail).toContain("filesystem 0x794C7630");
    expect(closed.detail).toContain("differs in filesystem");
  },
);

supportingTest(
  "AF04.folder-on-other-device-refused-at-admission: coordination/ on another device is declined at ordinary admission before the admission lock with observed facts and the repair action",
  async () => {
    const root = stateRoot();
    const { outcome, phases } = await runAdmission({
      root,
      os: "linux",
      factOverrides: {
        os: "linux",
        filesystem: 0x9123683e,
        devices: { root: 1, coordination: 2 },
      },
    });
    expect(outcome).toMatchObject({
      kind: "unavailable",
      reason: admissionFilesystemReason,
      repairAction: expectedRepairAction,
    });
    if (outcome.kind !== "unavailable")
      throw new Error(
        "Expected unavailable when coordination/ is on another device.",
      );
    expect(outcome.detail).toBe(
      "os linux, not on the state root's device: coordination/",
    );
    expect(phases).not.toContain("admission-wait");
    expect(existsSync(root)).toBe(false);
  },
);
