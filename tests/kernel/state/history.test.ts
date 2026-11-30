import { afterEach, expect, test } from "bun:test";
import { existsSync, mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  changing,
  command,
  commonCauses,
  contractFor,
  station,
} from "../../../kernel/src/kernel/index.ts";
import type {
  CauseTable,
  JsonValue,
} from "../../../kernel/src/kernel/index.ts";
import { stateAddon } from "../../../kernel/src/addons/state/index.ts";
import type { ScopeDeclaration } from "../../../kernel/src/addons/state/index.ts";
import { testFolder } from "../../support/test-folder.ts";

const causes = {
  DOMAIN_HIST_LOCK_HELD: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "handoff",
  },
  DOMAIN_HIST_UNRESOLVED: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "handoff",
  },
  DOMAIN_HIST_UNCONFIRMED: {
    outcome: "failed",
    transactionState: "unknown",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "handoff",
  },
} as const satisfies CauseTable;

const allCauses = { ...commonCauses, ...causes };
const words = {
  retryDelayPolicy: { kind: "none" },
  reachability: "required",
  unreachableRationale: null,
} as const;
const emptyEffects = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;
const none = {
  arguments: [],
  options: [],
  constraints: [],
  deadlineSupported: false,
  additionalArguments: false,
  additionalOptions: false,
} as const;
const pendingStep = {
  kind: "command",
  command: "hist.pending",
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

type RunCaseOptions = {
  readonly root: string;
  readonly scope: ScopeDeclaration;
  readonly facts?: unknown;
  readonly includeFacts?: boolean;
  readonly supersedeUnresolved?: boolean;
  readonly confirm?: boolean;
  readonly runId?: string;
};

async function runCase(options: RunCaseOptions): Promise<{
  readonly operationId: string;
  readonly state: ReturnType<typeof stateAddon>;
}> {
  const state = stateAddon({ root: options.root, report: "hist.pending" });
  let operationId: string | undefined;
  const pending = command({
    identity: "hist.pending",
    route: ["pending"],
    summary: "Report unfinished work.",
    input: none,
    capabilities: {},
    stations: [
      station(allCauses, {
        ...words,
        commandIdentity: "hist.pending",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Read.",
        repairAction: null,
        guidance: {
          next: { kind: "instruction", text: "Inspect listed cases." },
        },
        independentObservable: "hist.pending:read",
      }),
    ],
    run: (_input, context) =>
      context.result(
        { commandIdentity: "hist.pending", causeCode: "SUCCESS_UNCHANGED" },
        { message: "Read.", data: null, effects: emptyEffects },
      ),
  });
  const change = changing({
    identity: "hist.change",
    route: ["change"],
    summary: "Run one history test case.",
    input: none,
    capabilities: {},
    effectClass: "repository-local",
    effects: ["e.one"],
    ifNoResult: state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_HIST_LOCK_HELD",
    unresolvedCaseCause: "DOMAIN_HIST_UNRESOLVED",
    stations: [
      station(allCauses, {
        ...words,
        commandIdentity: "hist.change",
        causeCode: "SUCCESS_COMPLETED",
        trigger: "Completed.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "hist.change:done",
      }),
      station(allCauses, {
        ...words,
        commandIdentity: "hist.change",
        causeCode: "DOMAIN_HIST_UNCONFIRMED",
        trigger: "Unconfirmed.",
        repairAction: "Inspect.",
        guidance: { handoff },
        independentObservable: "hist.change:unknown",
      }),
      station(allCauses, {
        ...words,
        commandIdentity: "hist.change",
        causeCode: "DOMAIN_HIST_LOCK_HELD",
        trigger: "Held.",
        repairAction: "Inspect.",
        guidance: { handoff },
        independentObservable: "hist.change:held",
      }),
      station(allCauses, {
        ...words,
        commandIdentity: "hist.change",
        causeCode: "DOMAIN_HIST_UNRESOLVED",
        trigger: "Unresolved.",
        repairAction: "Inspect.",
        guidance: { handoff },
        independentObservable: "hist.change:unresolved",
      }),
    ],
    run: async (_input, context) => {
      const declaration = {
        command: "hist.change",
        scope: options.scope,
        ...(options.includeFacts === false ? {} : { facts: options.facts }),
        ...(options.supersedeUnresolved === undefined
          ? {}
          : { supersedeUnresolved: options.supersedeUnresolved }),
      };
      const outcome = await state.transaction(
        context.state,
        declaration,
        async (transaction, published) => {
          operationId = published.operationId;
          await transaction.record(
            "e.one",
            () => Promise.resolve(),
            () => Promise.resolve(options.confirm ?? true),
          );
        },
      );
      if (outcome.kind !== "ran")
        throw new Error(`Expected ran, got ${outcome.kind}.`);
      const causeCode =
        outcome.proof.transactionState === "completed"
          ? ("SUCCESS_COMPLETED" satisfies keyof typeof allCauses)
          : ("DOMAIN_HIST_UNCONFIRMED" satisfies keyof typeof allCauses);
      return context.result(
        { commandIdentity: "hist.change", causeCode },
        {
          message: "Done.",
          data: null,
          transaction: outcome.proof,
        },
      );
    },
  });
  const contract = contractFor({
    cli: "hist",
    commands: [pending, change],
    causes,
    state: state.descriptor,
    installedAddons: ["state"],
  });
  const ran = await contract.execute(
    "hist.change",
    [],
    options.runId ?? "run-1",
  );
  if (!ran.ok) throw new Error(`Execute failed: ${ran.reason}`);
  if (operationId === undefined) throw new Error("No operation published.");
  return { operationId, state };
}

test("history returns declared path, no key, and existing keys for a path resource", async () => {
  const base = temporaryRoot("c3-state-history-path-");
  const root = join(base, "state");
  const wiki = join(base, "wiki");
  mkdirSync(wiki, { recursive: true });
  const { operationId, state } = await runCase({
    root,
    scope: { resources: [{ resource: "wiki", path: wiki }] },
    includeFacts: false,
  });
  const found = await state.history(operationId);
  expect(found.ok).toBe(true);
  if (!found.ok) throw new Error(found.reason);
  expect(found.history.scope.resources).toHaveLength(1);
  const [item] = found.history.scope.resources;
  if (!item) throw new Error("Missing resource entry.");
  expect(item.resource).toBe("wiki");
  expect(item.path).toBe(wiki);
  expect(item.key).toBeUndefined();
  expect(Object.hasOwn(item, "key")).toBe(false);
  expect(item.keys.some((entry) => entry.startsWith("inode:"))).toBe(true);
  expect(
    item.keys.some(
      (entry) => entry.startsWith("name:") && entry.endsWith("/wiki"),
    ),
  ).toBe(true);
});

test("history returns declared key, no path, and existing keys for a key resource", async () => {
  const base = temporaryRoot("c3-state-history-key-");
  const root = join(base, "state");
  const { operationId, state } = await runCase({
    root,
    scope: { resources: [{ resource: "planet", key: "earth" }] },
    includeFacts: false,
  });
  const found = await state.history(operationId);
  expect(found.ok).toBe(true);
  if (!found.ok) throw new Error(found.reason);
  expect(found.history.scope.resources).toEqual([
    { resource: "planet", key: "earth", keys: ["key:earth"] },
  ]);
  const [item] = found.history.scope.resources;
  if (!item) throw new Error("Missing resource entry.");
  expect(item.path).toBeUndefined();
  expect(Object.hasOwn(item, "path")).toBe(false);
});

test("two unresolved cases on same-named folders in different parents return distinct paths", async () => {
  const base = temporaryRoot("c3-state-history-same-name-");
  const root = join(base, "state");
  const firstWiki = join(base, "first", "wiki");
  const secondWiki = join(base, "second", "wiki");
  mkdirSync(firstWiki, { recursive: true });
  mkdirSync(secondWiki, { recursive: true });
  const first = await runCase({
    root,
    scope: { resources: [{ resource: "wiki", path: firstWiki }] },
    confirm: false,
    runId: "run-first",
  });
  const second = await runCase({
    root,
    scope: { resources: [{ resource: "wiki", path: secondWiki }] },
    confirm: false,
    runId: "run-second",
  });
  const report = second.state.report();
  expect(report.ok).toBe(true);
  if (!report.ok) throw new Error(report.reason);
  expect(report.unfinished.map((entry) => entry.operationId).sort()).toEqual(
    [first.operationId, second.operationId].sort(),
  );
  const firstHistory = await second.state.history(first.operationId);
  const secondHistory = await second.state.history(second.operationId);
  expect(firstHistory.ok).toBe(true);
  expect(secondHistory.ok).toBe(true);
  if (!firstHistory.ok || !secondHistory.ok)
    throw new Error("History refused.");
  expect(firstHistory.history.scope.resources[0]?.path).toBe(firstWiki);
  expect(secondHistory.history.scope.resources[0]?.path).toBe(secondWiki);
  expect(firstHistory.history.scope.resources[0]?.path).not.toBe(
    secondHistory.history.scope.resources[0]?.path,
  );
});

test("history returns deep-equal facts with __proto__ as own data, and null when undeclared", async () => {
  const base = temporaryRoot("c3-state-history-facts-");
  const root = join(base, "state");
  const declaredFacts: Record<string, JsonValue> = {
    planet: "earth",
    count: 2,
    nested: ["a", true, null],
  };
  Object.defineProperty(declaredFacts, "__proto__", {
    value: { own: "yes" },
    enumerable: true,
    writable: true,
    configurable: true,
  });
  const withFacts = await runCase({
    root,
    scope: { resources: [{ resource: "planet", key: "earth" }] },
    facts: declaredFacts,
    runId: "run-with-facts",
  });
  const withoutFacts = await runCase({
    root,
    scope: { resources: [{ resource: "planet", key: "mars" }] },
    includeFacts: false,
    runId: "run-without-facts",
  });
  const foundWith = await withFacts.state.history(withFacts.operationId);
  expect(foundWith.ok).toBe(true);
  if (!foundWith.ok) throw new Error(foundWith.reason);
  expect(foundWith.history.facts).toEqual(declaredFacts);
  expect(typeof foundWith.history.facts).toBe("object");
  expect(foundWith.history.facts).not.toBeNull();
  if (
    typeof foundWith.history.facts !== "object" ||
    foundWith.history.facts === null ||
    Array.isArray(foundWith.history.facts)
  )
    throw new Error("Expected record facts.");
  expect(Object.hasOwn(foundWith.history.facts, "__proto__")).toBe(true);
  expect(
    Object.getOwnPropertyDescriptor(foundWith.history.facts, "__proto__")
      ?.value,
  ).toEqual({ own: "yes" });
  expect(Object.getPrototypeOf(foundWith.history.facts)).toBe(Object.prototype);

  const foundWithout = await withoutFacts.state.history(
    withoutFacts.operationId,
  );
  expect(foundWithout.ok).toBe(true);
  if (!foundWithout.ok) throw new Error(foundWithout.reason);
  expect(foundWithout.history.facts).toBeNull();
});

test("history returns the same path, key, and facts with supersedeUnresolved as without it", async () => {
  const base = temporaryRoot("c3-state-history-supersede-");
  const wiki = join(base, "wiki");
  mkdirSync(wiki, { recursive: true });
  const scope: ScopeDeclaration = {
    resources: [
      { resource: "wiki", path: wiki },
      { resource: "planet", key: "earth" },
    ],
  };
  const facts = { planet: "earth", revision: 3 };
  const plain = await runCase({
    root: join(base, "state-plain"),
    scope,
    facts,
    supersedeUnresolved: false,
    runId: "run-plain",
  });
  const flagged = await runCase({
    root: join(base, "state-flagged"),
    scope,
    facts,
    supersedeUnresolved: true,
    runId: "run-flagged",
  });
  const plainHistory = await plain.state.history(plain.operationId);
  const flaggedHistory = await flagged.state.history(flagged.operationId);
  expect(plainHistory.ok).toBe(true);
  expect(flaggedHistory.ok).toBe(true);
  if (!plainHistory.ok || !flaggedHistory.ok)
    throw new Error("History refused.");
  expect(flaggedHistory.history.scope.resources[0]?.path).toBe(wiki);
  expect(flaggedHistory.history.scope.resources[1]?.key).toBe("earth");
  expect(flaggedHistory.history.scope.resources).toEqual(
    plainHistory.history.scope.resources,
  );
  expect(flaggedHistory.history.facts).toEqual(facts);
  expect(flaggedHistory.history.facts).toEqual(plainHistory.history.facts);
});

test("history still returns path, key, and facts after admission moves a completed case to settled/", async () => {
  const base = temporaryRoot("c3-state-history-settled-");
  const root = join(base, "state");
  const wiki = join(base, "wiki");
  mkdirSync(wiki, { recursive: true });
  const first = await runCase({
    root,
    scope: {
      resources: [
        { resource: "wiki", path: wiki },
        { resource: "planet", key: "earth" },
      ],
    },
    facts: { planet: "earth", settled: true },
    confirm: true,
    runId: "run-first",
  });
  await runCase({
    root,
    scope: { resources: [{ resource: "planet", key: "mars" }] },
    confirm: true,
    runId: "run-second",
  });
  expect(existsSync(join(root, "settled", first.operationId))).toBe(true);
  expect(existsSync(join(root, "operations", first.operationId))).toBe(false);
  const found = await first.state.history(first.operationId);
  expect(found.ok).toBe(true);
  if (!found.ok) throw new Error(found.reason);
  expect(found.history.scope.resources[0]?.path).toBe(wiki);
  expect(found.history.scope.resources[1]?.key).toBe("earth");
  expect(found.history.facts).toEqual({ planet: "earth", settled: true });
});

test("history refuses a case whose facts exceed the copyJson nesting limit as corrupt while report still lists it", async () => {
  const base = temporaryRoot("c3-state-history-corrupt-facts-");
  const root = join(base, "state");
  let deep: unknown = "leaf";
  for (let level = 0; level < 66; level += 1) deep = [deep];
  const { operationId, state } = await runCase({
    root,
    scope: { resources: [{ resource: "planet", key: "earth" }] },
    facts: deep,
    confirm: false,
    runId: "run-deep",
  });
  const report = state.report();
  expect(report.ok).toBe(true);
  if (!report.ok) throw new Error(report.reason);
  expect(report.unfinished.map((entry) => entry.operationId)).toEqual([
    operationId,
  ]);
  expect(await state.history(operationId)).toEqual({
    ok: false,
    reason: "corrupt",
  });
});
