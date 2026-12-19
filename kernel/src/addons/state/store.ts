import { createHash } from "node:crypto";
import type { StateIssuer } from "../../kernel/index.ts";
import {
  encodeRecord,
  parseRecords,
  plainObject,
  recordStartsMidLine,
} from "./framing.ts";
import type { ParsedRecord } from "./framing.ts";
import { createRootedStore } from "./rooted-store.ts";
import type {
  RootedStore,
  StorePath,
  StoreReadResult,
  StoreRefusal,
  StoreRefusalReason,
} from "./rooted-store.ts";
import type { CanonicalScope } from "./scope.ts";

export const operationPattern = /^op-[0-9a-f]{32}$/;

export const storePaths = {
  root: "",
  format: "format",
  coordination: "coordination",
  admission: "coordination/admission.lock",
  operations: "operations",
  settled: "settled",
  staging: "staging",
  operation: (id: string): StorePath => `operations/${id}`,
  operationFile: (id: string, name: string): StorePath =>
    `operations/${id}/${name}`,
  settledCase: (id: string): StorePath => `settled/${id}`,
  settledFile: (id: string, name: string): StorePath => `settled/${id}/${name}`,
  keyLock: (key: string): StorePath =>
    `coordination/k-${createHash("sha256").update(key).digest("hex").slice(0, 32)}.lock`,
  stagedOperation: (id: string): StorePath => `staging/${id}`,
  stagedFile: (name: string): StorePath => `staging/${name}`,
} as const;

function refusalError(refusal: StoreRefusal): Error {
  return new Error(refusal.message);
}

function flushFolder(store: RootedStore, path: StorePath): void {
  const result = store.syncFolder(path);
  if (result.kind === "refused") throw refusalError(result);
  if (result.kind === "missing")
    throw new Error(`Journal folder ${path || "."} is missing.`);
}

function writeDurable(
  store: RootedStore,
  path: StorePath,
  bytes: Uint8Array,
): void {
  const opened = store.openWrite(path, { mode: "create-exclusive" });
  if (opened.kind === "refused") throw refusalError(opened);
  if (opened.kind !== "opened")
    throw new Error(`Cannot create journal file ${path}: ${opened.kind}.`);
  try {
    opened.handle.writeAll(bytes);
    opened.handle.sync();
  } finally {
    opened.handle.close();
  }
}

const journals = { one: "contract3.state", two: "contract3.state.2" } as const;
type Journal = (typeof journals)[keyof typeof journals];

const maxFormatReadRetries = 2;

function readFormat(store: RootedStore): StoreReadResult {
  for (let attempt = 0; ; attempt += 1) {
    const format = store.openRead(storePaths.format);
    if (
      format.kind !== "refused" ||
      format.reason !== "changed-after-open" ||
      attempt >= maxFormatReadRetries
    )
      return format;
  }
}

function parseJournalFormat(bytes: Uint8Array): Journal | undefined {
  const parsed = parseRecords(bytes);
  const record = parsed.ok && !parsed.tornTail ? parsed.records : [];
  const journal = record[0]?.payload.journal;
  return record.length === 1 && record[0]?.kind === "format"
    ? Object.values(journals).find((known) => known === journal)
    : undefined;
}

export type EnsureStoreResult =
  | { readonly kind: "ready"; readonly store: RootedStore }
  | {
      readonly kind: "unavailable";
      readonly reason: StoreRefusalReason | "corrupt" | "unreadable";
      readonly detail?: string;
    };

type EnsureStoreUnavailable = Extract<
  EnsureStoreResult,
  { readonly kind: "unavailable" }
>;

function refusalUnavailable(refusal: StoreRefusal): EnsureStoreUnavailable {
  return {
    kind: "unavailable",
    reason: refusal.reason,
    detail: refusal.message,
  };
}

function bootstrapVersionTwoFormat(
  store: RootedStore,
): EnsureStoreUnavailable | undefined {
  const settled = store.makeFolder(storePaths.settled);
  if (settled.kind === "refused") return refusalUnavailable(settled);
  flushFolder(store, storePaths.root);
  const staged = storePaths.stagedFile(`format-${crypto.randomUUID()}`);
  let linked: ReturnType<RootedStore["link"]>;
  try {
    writeDurable(
      store,
      staged,
      encodeRecord("format", { journal: journals.two }),
    );
    linked = store.link(staged, storePaths.format);
  } finally {
    discardStagedFile(store, staged);
  }
  if (linked.kind === "refused") return refusalUnavailable(linked);
  if (linked.kind === "missing")
    return {
      kind: "unavailable",
      reason: "unreadable",
      detail: "Staged format file vanished before link.",
    };
  flushFolder(store, storePaths.root);
  return undefined;
}

export function ensureStore(root: string): EnsureStoreResult {
  try {
    const opened = createRootedStore(root);
    if (opened.kind === "missing")
      return {
        kind: "unavailable",
        reason: "unreadable",
        detail: "State root could not be opened.",
      };
    if (opened.kind === "refused") return refusalUnavailable(opened);
    const { store } = opened;
    for (const directory of [
      storePaths.coordination,
      storePaths.operations,
      storePaths.staging,
    ]) {
      const made = store.makeFolder(directory);
      if (made.kind === "refused") return refusalUnavailable(made);
    }
    const format = readFormat(store);
    if (format.kind === "refused") return refusalUnavailable(format);
    if (format.kind === "missing") {
      const failure = bootstrapVersionTwoFormat(store);
      if (failure !== undefined) return failure;
    }
    const problem = storeProblem(store);
    return problem === undefined
      ? { kind: "ready", store }
      : { kind: "unavailable", reason: problem };
  } catch (error) {
    return {
      kind: "unavailable",
      reason: "unreadable",
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

export type UpgradePhase = "upgrade-staged" | "upgraded";

export type UpgradeProblem = "store-upgrade" | "store-upgrade-unconfirmed";

const writeReceipt = Symbol("state.writeReceipt");
const writeReceipts = new WeakSet<object>();
export type WriteReceipt<T> = {
  readonly [writeReceipt]: true;
  readonly value: T;
};
function finishWrite<V>(value: V): WriteReceipt<V> {
  const receipt = Object.freeze({ [writeReceipt]: true as const, value });
  writeReceipts.add(receipt);
  return receipt;
}
function unwrapWrite<T>(receipt: WriteReceipt<T>): T {
  if (!writeReceipts.has(receipt))
    throw new Error("A store write must return a synchronous write receipt.");
  writeReceipts.delete(receipt);
  return receipt.value;
}
export type WriteGate = <T>(
  write: (done: <V>(value: V) => WriteReceipt<V>) => WriteReceipt<T>,
) => T;

export function openRunWriteGate(
  ifOpen: StateIssuer["ifOpen"],
  runId: string,
): WriteGate {
  return (write) =>
    ifOpen(runId, (done) => done(unwrapWrite(write(finishWrite))));
}

export function unflaggedWriteGate(): WriteGate {
  return (write) => unwrapWrite(write(finishWrite));
}

export type StagedUpgrade =
  | { readonly kind: "current" }
  | { readonly kind: "failed" }
  | { readonly kind: "staged"; readonly staged: StorePath };

export function stageStoreUpgrade(
  gate: WriteGate,
  store: RootedStore,
): StagedUpgrade {
  const staged = storePaths.stagedFile(`format-${crypto.randomUUID()}`);
  try {
    const format = store.openRead(storePaths.format);
    if (format.kind !== "read") return { kind: "failed" };
    const journal = parseJournalFormat(format.bytes);
    if (journal === journals.two) return { kind: "current" };
    if (journal !== journals.one) return { kind: "failed" };
    const prepared = gate((done) => {
      if (store.makeFolder(storePaths.settled).kind === "refused")
        return done(false);
      flushFolder(store, storePaths.root);
      writeDurable(
        store,
        staged,
        encodeRecord("format", { journal: journals.two }),
      );
      return done(true);
    });
    return prepared ? { kind: "staged", staged } : { kind: "failed" };
  } catch {
    discardStagedFile(store, staged);
    return { kind: "failed" };
  }
}

export function publishStoreUpgrade(
  gate: WriteGate,
  store: RootedStore,
  staged: StorePath,
): UpgradeProblem | undefined {
  let replaced = false;
  try {
    gate((done) => {
      const moved = store.rename(staged, storePaths.format, {
        overwrite: true,
      });
      if (moved.kind === "refused") throw refusalError(moved);
      if (moved.kind !== "ok")
        throw new Error(`Cannot publish store upgrade: ${moved.kind}.`);
      replaced = true;
      flushFolder(store, storePaths.root);
      return done(undefined);
    });
    return undefined;
  } catch {
    if (replaced) return "store-upgrade-unconfirmed";
    discardStagedFile(store, staged);
    return "store-upgrade";
  }
}

export function discardStagedFile(store: RootedStore, staged: StorePath): void {
  try {
    store.remove(staged);
  } catch {
    return;
  }
}

export function discardStagedOperation(
  store: RootedStore,
  staged: StorePath,
): void {
  try {
    store.remove(staged, { recursive: true });
  } catch {
    return;
  }
}

export function settledIsPrivate(store: RootedStore): boolean {
  try {
    return store.inspectFolder(storePaths.settled).kind === "directory";
  } catch {
    return false;
  }
}

export type Intent = {
  readonly operationId: string;
  readonly commandIdentity: string;
  readonly runId: string;
  readonly effects: readonly string[];
  readonly scope: CanonicalScope;
  readonly revisions: Readonly<Record<string, string>>;
  readonly facts: unknown;
  readonly approval: {
    readonly kind: "preview";
    readonly reference: string;
  } | null;
  readonly closes: string | null;
  readonly owner: {
    readonly lease: "owner.lease";
    readonly pid: number;
    readonly startedAt: number;
  };
  readonly coordination: readonly string[];
};

const recordKinds = { intent: "intent", closure: "closure" } as const;
const startingEventKinds = [
  "effect-started",
  "delegate-admitted",
  "effect-not-needed",
] as const;
const settlingEventKinds = [
  "delegate-not-started",
  "effect-confirmed",
  "effect-unconfirmed",
  "completion",
  "not-applied",
  "outcome",
  "emergency",
] as const;
const eventKinds = [...startingEventKinds, ...settlingEventKinds] as const;
export type StartingEventKind = (typeof startingEventKinds)[number];
export type SettlingEventKind = (typeof settlingEventKinds)[number];
export type EventKind = (typeof eventKinds)[number];
const effectEvents: readonly EventKind[] = [
  "effect-started",
  "delegate-admitted",
  "delegate-not-started",
  "effect-confirmed",
  "effect-unconfirmed",
  "effect-not-needed",
];
export const notNeededReasonLimit = 256;
export function parseNotNeededReason(value: unknown): string | undefined {
  if (typeof value !== "string" || /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(value))
    return undefined;
  const trimmed = value.trim();
  return trimmed.length > 0 && trimmed.length <= notNeededReasonLimit
    ? trimmed
    : undefined;
}
export type JournalEvent =
  | {
      readonly kind: "effect-not-needed";
      readonly effect: string;
      readonly reason: string;
      readonly payload: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: "delegate-not-started";
      readonly effect: string;
      readonly program: string;
      readonly code: string;
      readonly payload: Readonly<Record<string, unknown>>;
    }
  | {
      readonly kind: Exclude<
        EventKind,
        "effect-not-needed" | "delegate-not-started"
      >;
      readonly effect?: string;
      readonly payload: Readonly<Record<string, unknown>>;
    };

export function appendDelegateStart(
  gate: WriteGate,
  store: RootedStore,
  eventsPath: StorePath,
  effect: string,
  boot: string | undefined,
): void {
  appendStartedEvent(
    gate,
    store,
    eventsPath,
    "delegate-admitted",
    boot === undefined ? { effect } : { effect, boot },
  );
}

export function delegateBoot(event: JournalEvent): string | undefined {
  const boot = event.payload.boot;
  return event.kind === "delegate-admitted" &&
    typeof boot === "string" &&
    boot !== ""
    ? boot
    : undefined;
}

const dispositions = ["completed", "not-applied", "outcome-unknown"] as const;
export type Disposition = (typeof dispositions)[number];
export type Closure = {
  readonly operationId: string;
  readonly closureId: string;
  readonly disposition: Disposition;
  readonly reason: string;
  readonly evidence: readonly {
    readonly effect: string;
    readonly observation: string;
  }[];
  readonly authority: unknown;
  readonly journalRevision: string;
  readonly qualification: string;
  readonly recoveryRunId: string;
};

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.length > 0 ? value : undefined;
}
function texts(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const out: string[] = [];
  for (const entry of value) {
    const item = text(entry);
    if (item === undefined) return undefined;
    out.push(item);
  }
  return out;
}
function sortedUnique(value: readonly string[]): boolean {
  return value.every(
    (entry, index) => index === 0 || (value[index - 1] ?? "") < entry,
  );
}

function parseScopeResource(
  entry: unknown,
): CanonicalScope["resources"][number] | undefined {
  const item = plainObject(entry);
  const resource = text(item?.resource);
  const itemKeys = texts(item?.keys);
  if (!item || !resource || !itemKeys) return undefined;
  if (item.filesystemRoot !== undefined && item.filesystemRoot !== true)
    return undefined;
  const mark =
    item.filesystemRoot === true ? { filesystemRoot: true as const } : {};
  const path = text(item.path);
  const key = text(item.key);
  if (path !== undefined && key === undefined)
    return { resource, path, ...mark, keys: itemKeys };
  if (key !== undefined && path === undefined)
    return { resource, key, ...mark, keys: itemKeys };
  return undefined;
}

function parseScope(value: unknown): CanonicalScope | undefined {
  const scope = plainObject(value);
  if (!scope || typeof scope.unknown !== "boolean") return undefined;
  const keys = texts(scope.keys);
  const invariants = texts(scope.invariants);
  if (!keys || !invariants || !Array.isArray(scope.resources)) return undefined;
  const resources: CanonicalScope["resources"][number][] = [];
  for (const entry of scope.resources) {
    const parsed = parseScopeResource(entry);
    if (!parsed) return undefined;
    resources.push(parsed);
  }
  return { resources, invariants, unknown: scope.unknown, keys };
}

export function parseRevisions(
  value: unknown,
): Readonly<Record<string, string>> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    return undefined;
  const out: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    const revision = text(entry);
    if (revision === undefined) return undefined;
    Object.defineProperty(out, key, {
      value: revision,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(out);
}

export function parseApproval(value: unknown): Intent["approval"] | undefined {
  if (value === null) return null;
  const approval = plainObject(value);
  const reference = text(approval?.reference);
  return approval?.kind === "preview" && reference !== undefined
    ? { kind: "preview", reference }
    : undefined;
}

function parseOwner(value: unknown): Intent["owner"] | undefined {
  const owner = plainObject(value);
  return owner?.lease === "owner.lease" &&
    typeof owner.pid === "number" &&
    typeof owner.startedAt === "number"
    ? { lease: "owner.lease", pid: owner.pid, startedAt: owner.startedAt }
    : undefined;
}

function parseEffects(value: unknown): readonly string[] | undefined {
  const effects = texts(value);
  return effects && effects.length > 0 && sortedUnique(effects)
    ? effects
    : undefined;
}

function parseIntent(record: ParsedRecord, id: string): Intent | undefined {
  const value = record.payload;
  const commandIdentity = text(value.commandIdentity);
  const runId = text(value.runId);
  const effects = parseEffects(value.effects);
  const scope = parseScope(value.scope);
  const revisions = parseRevisions(value.revisions);
  const owner = parseOwner(value.owner);
  const coordination = texts(value.coordination);
  const approval = parseApproval(value.approval);
  const closes = value.closes === null ? null : text(value.closes);
  if (record.kind !== recordKinds.intent || value.operationId !== id)
    return undefined;
  if (!commandIdentity || !runId || !effects || !scope || !revisions)
    return undefined;
  if (!owner || !coordination || approval === undefined || closes === undefined)
    return undefined;
  return {
    operationId: id,
    commandIdentity,
    runId,
    effects,
    scope,
    revisions,
    facts: value.facts ?? null,
    approval,
    closes,
    owner,
    coordination,
  };
}

function parseEvent(
  record: ParsedRecord,
  effects: readonly string[],
): JournalEvent | undefined {
  const kind = eventKinds.find((entry) => entry === record.kind);
  if (!kind) return undefined;
  const effect = text(record.payload.effect);
  if (
    effectEvents.includes(kind) &&
    (effect === undefined || !effects.includes(effect))
  )
    return undefined;
  if (kind === "effect-not-needed") {
    const reason = parseNotNeededReason(record.payload.reason);
    if (effect === undefined || reason === undefined) return undefined;
    return { kind, effect, reason, payload: record.payload };
  }
  if (kind === "delegate-not-started") {
    const program = text(record.payload.program);
    const code = text(record.payload.code);
    if (effect === undefined || program === undefined || code === undefined)
      return undefined;
    return { kind, effect, program, code, payload: record.payload };
  }
  return effect === undefined
    ? { kind, payload: record.payload }
    : { kind, effect, payload: record.payload };
}

function parseClosure(record: ParsedRecord, id: string): Closure | undefined {
  const value = record.payload;
  const disposition = dispositions.find((entry) => entry === value.disposition);
  const closureId = text(value.closureId);
  const reason = text(value.reason);
  const journalRevision = text(value.journalRevision);
  const qualification = text(value.qualification);
  const recoveryRunId = text(value.recoveryRunId);
  if (
    record.kind !== recordKinds.closure ||
    value.operationId !== id ||
    !disposition ||
    !closureId ||
    !reason ||
    !journalRevision ||
    !qualification ||
    !recoveryRunId ||
    !Array.isArray(value.evidence)
  )
    return undefined;
  const evidence: { effect: string; observation: string }[] = [];
  for (const entry of value.evidence) {
    const item = plainObject(entry);
    const effect = text(item?.effect);
    const observation = text(item?.observation);
    if (!effect || !observation) return undefined;
    evidence.push({ effect, observation });
  }
  return {
    operationId: id,
    closureId,
    disposition,
    reason,
    evidence,
    authority: value.authority ?? null,
    journalRevision,
    qualification,
    recoveryRunId,
  };
}

export type Operation = {
  readonly intent: Intent;
  readonly intentBytes: Uint8Array;
  readonly eventBytes: Uint8Array;
  readonly events: readonly JournalEvent[];
  readonly tornTail: boolean;
  readonly recordHiddenInTornTail: boolean;
  readonly closure: Closure | undefined;
  readonly closureDamaged: boolean;
  readonly status: "closed" | "completed" | "not-applied" | "unresolved";
  readonly revision: string;
};

export type ReadResult =
  | { readonly ok: true; readonly operations: readonly Operation[] }
  | {
      readonly ok: false;
      readonly reason: "missing" | "unreadable" | "corrupt";
      readonly detail?: string;
    };

function revisionOf(intentBytes: Uint8Array, eventBytes: Uint8Array): string {
  return `r-${createHash("sha256").update(intentBytes).update("\n").update(eventBytes).digest("hex")}`;
}

function folderRefusalProblem(refusal: StoreRefusal): "corrupt" | "unreadable" {
  switch (refusal.reason) {
    case "outside-root":
    case "root-changed":
    case "changed-after-open":
      return "unreadable";
    case "parent-step":
    case "symbolic-link":
    case "linked-folder":
    case "not-regular":
    case "not-private":
      return "corrupt";
    default: {
      const unhandled: never = refusal.reason;
      return unhandled;
    }
  }
}

function caseFolderMoved(
  store: RootedStore,
  directory: StorePath,
  id: string,
): boolean {
  if (directory !== storePaths.operation(id)) return false;
  try {
    return (
      store.inspectFolder(directory).kind === "missing" &&
      store.inspectFolder(storePaths.settledCase(id)).kind === "directory"
    );
  } catch {
    return false;
  }
}

type LeafRead =
  | { readonly kind: "read"; readonly bytes: Uint8Array }
  | { readonly kind: "missing" }
  | { readonly kind: "moved" }
  | { readonly kind: "unreadable" };

function classifyCaseLeafRefusal(
  store: RootedStore,
  directory: StorePath,
  id: string,
  reason: StoreRefusalReason,
): LeafRead {
  switch (reason) {
    case "changed-after-open":
      return caseFolderMoved(store, directory, id)
        ? { kind: "moved" }
        : { kind: "unreadable" };
    case "parent-step":
    case "outside-root":
    case "symbolic-link":
    case "linked-folder":
    case "not-regular":
    case "not-private":
    case "root-changed":
      return { kind: "unreadable" };
    default: {
      const unhandled: never = reason;
      return unhandled;
    }
  }
}

function readCaseLeaf(
  store: RootedStore,
  directory: StorePath,
  id: string,
  name: string,
): LeafRead {
  try {
    const result = store.openRead(`${directory}/${name}`);
    if (result.kind === "read") return { kind: "read", bytes: result.bytes };
    if (result.kind === "missing") {
      if (caseFolderMoved(store, directory, id)) return { kind: "moved" };
      return store.inspectFolder(directory).kind === "directory"
        ? { kind: "missing" }
        : { kind: "unreadable" };
    }
    return classifyCaseLeafRefusal(store, directory, id, result.reason);
  } catch {
    return { kind: "unreadable" };
  }
}

function parseIntentBytes(bytes: Uint8Array, id: string) {
  const file = parseRecords(bytes);
  const record =
    file.ok && !file.tornTail && file.records.length === 1
      ? file.records[0]
      : undefined;
  const intent = record && parseIntent(record, id);
  return intent ? { intent, bytes } : undefined;
}

function parseEventsBytes(bytes: Uint8Array, effects: readonly string[]) {
  const file = parseRecords(bytes);
  if (!file.ok) return undefined;
  const events = file.records.map((record) => parseEvent(record, effects));
  const valid = events.flatMap((event) => (event ? [event] : []));
  return valid.length === events.length
    ? { events: valid, bytes, tornTail: file.tornTail }
    : undefined;
}

function parseClosureBytes(bytes: Uint8Array, id: string) {
  const parsed = parseRecords(bytes);
  const record =
    parsed.ok && !parsed.tornTail && parsed.records.length === 1
      ? parsed.records[0]
      : undefined;
  const closure = record ? parseClosure(record, id) : undefined;
  return { closure, closureDamaged: closure === undefined };
}

function statusOf(
  closure: Closure | undefined,
  events: readonly JournalEvent[],
): Operation["status"] {
  if (closure) return "closed";
  const own = events.find(
    (event) => event.kind === "completion" || event.kind === "not-applied",
  );
  return own?.kind === "completion"
    ? "completed"
    : own?.kind === "not-applied"
      ? "not-applied"
      : "unresolved";
}

function inspectCaseFolder(
  store: RootedStore,
  directory: StorePath,
  id: string,
): "corrupt" | "unreadable" | "moved" | undefined {
  const folder = store.inspectFolder(directory);
  if (folder.kind === "missing")
    return caseFolderMoved(store, directory, id) ? "moved" : "unreadable";
  if (folder.kind === "refused") return folderRefusalProblem(folder);
  return undefined;
}

function readCaseIn(
  store: RootedStore,
  directory: StorePath,
  id: string,
): Operation | "corrupt" | "unreadable" | "moved" {
  const folderProblem = inspectCaseFolder(store, directory, id);
  if (folderProblem !== undefined) return folderProblem;
  const intentLeaf = readCaseLeaf(store, directory, id, "intent");
  if (intentLeaf.kind === "moved") return "moved";
  if (intentLeaf.kind === "unreadable") return "unreadable";
  const intent =
    intentLeaf.kind === "read"
      ? parseIntentBytes(intentLeaf.bytes, id)
      : undefined;
  if (!intent) return "corrupt";
  const eventsLeaf = readCaseLeaf(store, directory, id, "events");
  if (eventsLeaf.kind === "moved") return "moved";
  if (eventsLeaf.kind === "unreadable") return "unreadable";
  const events =
    eventsLeaf.kind === "read"
      ? parseEventsBytes(eventsLeaf.bytes, intent.intent.effects)
      : undefined;
  if (!events) return "corrupt";
  const closureLeaf = readCaseLeaf(store, directory, id, "closure");
  if (closureLeaf.kind === "moved") return "moved";
  if (closureLeaf.kind === "unreadable") return "unreadable";
  const { closure, closureDamaged } =
    closureLeaf.kind === "read"
      ? parseClosureBytes(closureLeaf.bytes, id)
      : { closure: undefined, closureDamaged: false };
  return {
    intent: intent.intent,
    intentBytes: intent.bytes,
    eventBytes: events.bytes,
    events: events.events,
    tornTail: events.tornTail,
    recordHiddenInTornTail:
      events.tornTail && recordStartsMidLine(events.bytes),
    closure,
    closureDamaged,
    status: statusOf(closure, events.events),
    revision: revisionOf(intent.bytes, events.bytes),
  };
}

function fromCaseFolders<T>(
  store: RootedStore,
  id: string,
  read: (directory: StorePath) => T | "moved",
  onRefusal: (refusal: StoreRefusal) => T,
): T | "not-found" {
  for (const directory of [
    storePaths.operation(id),
    storePaths.settledCase(id),
  ]) {
    const inspected = store.inspectFolder(directory);
    if (inspected.kind === "refused") return onRefusal(inspected);
    if (inspected.kind === "missing") continue;
    const value = read(directory);
    if (value !== "moved") return value;
  }
  return "not-found";
}

export type CaseRead = Operation | "not-found" | "corrupt" | "unreadable";

export function readCase(store: RootedStore, id: string): CaseRead {
  try {
    return fromCaseFolders(
      store,
      id,
      (directory) => readCaseIn(store, directory, id),
      folderRefusalProblem,
    );
  } catch {
    return "unreadable";
  }
}

export function storeProblem(
  store: RootedStore,
): "unreadable" | "corrupt" | undefined {
  try {
    if (store.inspectFolder(storePaths.root).kind !== "directory")
      return "corrupt";
    const format = readFormat(store);
    if (format.kind === "refused") return "unreadable";
    if (format.kind === "missing") return "corrupt";
    const journal = parseJournalFormat(format.bytes);
    if (journal === undefined) return "corrupt";
    if (store.inspectFolder(storePaths.operations).kind !== "directory")
      return "corrupt";
    const settled = store.inspectFolder(storePaths.settled);
    if (journal === journals.two)
      return settled.kind === "directory" ? undefined : "corrupt";
    return settled.kind === "refused" && settled.reason !== "not-private"
      ? "corrupt"
      : undefined;
  } catch {
    return "unreadable";
  }
}

export function readStore(store: RootedStore): ReadResult {
  const problem = storeProblem(store);
  if (problem) return { ok: false, reason: problem };
  try {
    const listed = store.list(storePaths.operations);
    if (listed.kind === "missing") return { ok: false, reason: "corrupt" };
    if (listed.kind === "refused")
      return { ok: false, reason: folderRefusalProblem(listed) };
    const operations: Operation[] = [];
    for (const entry of listed.entries) {
      if (!operationPattern.test(entry.name)) {
        if (entry.kind === "directory")
          return {
            ok: false,
            reason: "corrupt",
            detail: `unexpected folder in journal: ${entry.name}`,
          };
        continue;
      }
      const read = readCaseIn(
        store,
        storePaths.operation(entry.name),
        entry.name,
      );
      if (read === "moved") continue;
      if (read === "corrupt" || read === "unreadable")
        return { ok: false, reason: read };
      operations.push(read);
    }
    return { ok: true, operations };
  } catch {
    return { ok: false, reason: "unreadable" };
  }
}

export function moveSettledCase(
  gate: WriteGate,
  store: RootedStore,
  id: string,
): "moved" | "occupied" {
  const destination = storePaths.settledCase(id);
  const existing = store.inspectFolder(destination);
  if (existing.kind === "refused") throw refusalError(existing);
  if (existing.kind === "directory") return "occupied";
  return gate((done) => {
    const moved = store.rename(storePaths.operation(id), destination);
    if (moved.kind === "refused") throw refusalError(moved);
    if (moved.kind === "exists") return done("occupied");
    if (moved.kind === "missing")
      throw new Error(`Case ${id} vanished before move.`);
    return done("moved");
  });
}

export function flushMoves(store: RootedStore): void {
  flushFolder(store, storePaths.operations);
  flushFolder(store, storePaths.settled);
}

export type StagedOperation =
  | {
      readonly ok: true;
      readonly staged: StorePath;
      readonly releaseLease: () => void;
    }
  | { readonly ok: false };

export function stageOperation(
  gate: WriteGate,
  store: RootedStore,
  intent: Intent,
  lockLease: (path: StorePath) => (() => void) | undefined,
  removeOnFailure: boolean,
): StagedOperation {
  const staged = storePaths.stagedOperation(intent.operationId);
  return gate<StagedOperation>((done) => {
    const made = store.makeFolder(staged);
    if (made.kind === "refused") throw refusalError(made);
    if (made.kind === "exists")
      throw new Error(`Staged case ${intent.operationId} already exists.`);
    const releaseLease = lockLease(`${staged}/owner.lease`);
    if (!releaseLease) return done<StagedOperation>({ ok: false });
    try {
      writeDurable(
        store,
        `${staged}/intent`,
        encodeRecord(recordKinds.intent, intent),
      );
      writeDurable(store, `${staged}/events`, new Uint8Array(0));
      flushFolder(store, staged);
    } catch (error) {
      releaseLease();
      if (removeOnFailure) discardStagedOperation(store, staged);
      throw error;
    }
    return done<StagedOperation>({ ok: true, staged, releaseLease });
  });
}

export function commitOperation(
  gate: WriteGate,
  store: RootedStore,
  operationId: string,
  staged: StorePath,
): StorePath {
  const destination = storePaths.operation(operationId);
  gate((done) => {
    const moved = store.rename(staged, destination);
    if (moved.kind === "refused") throw refusalError(moved);
    if (moved.kind !== "ok")
      throw new Error(`Cannot commit case ${operationId}: ${moved.kind}.`);
    flushFolder(store, storePaths.operations);
    return done(undefined);
  });
  return storePaths.operationFile(operationId, "events");
}

const settlingEvents: readonly EventKind[] = ["completion", "not-applied"];

function endsOnWholeRecord(bytes: Uint8Array): boolean {
  const parsed = parseRecords(bytes);
  return parsed.ok && !parsed.tornTail;
}

const failedAppends = new WeakMap<RootedStore, Set<StorePath>>();

function markAppendFailed(store: RootedStore, eventsPath: StorePath): void {
  let paths = failedAppends.get(store);
  if (paths === undefined) {
    paths = new Set<StorePath>();
    failedAppends.set(store, paths);
  }
  paths.add(eventsPath);
}

function appendHasFailed(store: RootedStore, eventsPath: StorePath): boolean {
  return failedAppends.get(store)?.has(eventsPath) === true;
}

// Accepted decision (Nathan, 19 November 2026, 16:29 AEDT): nothing is
// appended after torn bytes, so a failed partial write ends the case's
// journal and a later delegate start refuses before its program starts.
// Interface: each append reads the whole events file once, so one append
// costs time linear in the records already written and a case's appends
// cost time quadratic in its records: three per declared effect, one per
// delegate start, and the final and emergency events.
function writeEventRecord(
  store: RootedStore,
  eventsPath: StorePath,
  kind: EventKind,
  payload: Readonly<Record<string, unknown>>,
): void {
  if (appendHasFailed(store, eventsPath))
    throw new Error(
      "An earlier journal append write or flush failed, so nothing more is appended to this case.",
    );
  const opened = store.openWrite(eventsPath, { mode: "append" });
  if (opened.kind === "refused") throw refusalError(opened);
  if (opened.kind !== "opened")
    throw new Error(`Cannot open ${eventsPath} for append: ${opened.kind}.`);
  try {
    if (!endsOnWholeRecord(opened.handle.readAll()))
      throw new Error(
        "The events file does not end on a whole record, so nothing more is appended to this case.",
      );
    const bytes = encodeRecord(
      kind,
      settlingEvents.includes(kind)
        ? { ...payload, settledAt: Date.now() }
        : payload,
    );
    try {
      opened.handle.writeAll(bytes);
      opened.handle.sync();
    } catch (error) {
      markAppendFailed(store, eventsPath);
      throw error;
    }
  } finally {
    opened.handle.close();
  }
}

export function appendStartedEvent(
  gate: WriteGate,
  store: RootedStore,
  eventsPath: StorePath,
  kind: StartingEventKind,
  payload: Readonly<Record<string, unknown>>,
): void {
  gate((done) => {
    writeEventRecord(store, eventsPath, kind, payload);
    return done(undefined);
  });
}

export function appendSettlingEvent(
  store: RootedStore,
  eventsPath: StorePath,
  kind: SettlingEventKind,
  payload: Readonly<Record<string, unknown>>,
): void {
  writeEventRecord(store, eventsPath, kind, payload);
}

export function stageClosure(
  gate: WriteGate,
  store: RootedStore,
  closure: Closure,
): StorePath {
  const staged = storePaths.stagedFile(`closure-${crypto.randomUUID()}`);
  return gate((done) => {
    writeDurable(
      store,
      staged,
      encodeRecord(recordKinds.closure, { ...closure, settledAt: Date.now() }),
    );
    return done(staged);
  });
}

export function commitClosure(
  gate: WriteGate,
  store: RootedStore,
  operationId: string,
  staged: StorePath,
  commitLink?: (link: () => boolean) => void,
): "published" | "exists" {
  const state: { outcome: "published" | "exists" } = { outcome: "exists" };
  const target = storePaths.operationFile(operationId, "closure");
  const link = () => {
    const linked = store.link(staged, target);
    if (linked.kind === "refused") throw refusalError(linked);
    if (linked.kind === "missing")
      throw new Error(`Cannot publish closure for ${operationId}: missing.`);
    if (linked.kind === "ok") {
      state.outcome = "published";
      return true;
    }
    return false;
  };
  let removeRefusal: StoreRefusal | undefined;
  try {
    gate((done) => {
      if (commitLink) commitLink(link);
      else link();
      return done(undefined);
    });
  } finally {
    const removed = store.remove(staged);
    if (removed.kind === "refused") removeRefusal = removed;
  }
  if (removeRefusal !== undefined) throw refusalError(removeRefusal);
  if (state.outcome === "published")
    flushFolder(store, storePaths.operation(operationId));
  return state.outcome;
}

export type ClosureRead = Closure | "damaged" | "unreadable" | undefined;

export function readClosure(store: RootedStore, id: string): ClosureRead {
  try {
    const found = fromCaseFolders<ClosureRead>(
      store,
      id,
      (directory) => closureIn(store, directory, id),
      () => "unreadable",
    );
    return found === "not-found" ? undefined : found;
  } catch {
    return "unreadable";
  }
}

function closureIn(
  store: RootedStore,
  directory: StorePath,
  id: string,
): ClosureRead | "moved" {
  const leaf = readCaseLeaf(store, directory, id, "closure");
  if (leaf.kind === "moved") return "moved";
  if (leaf.kind === "unreadable") return "unreadable";
  if (leaf.kind === "missing") return undefined;
  const { closure } = parseClosureBytes(leaf.bytes, id);
  return closure ?? "damaged";
}
