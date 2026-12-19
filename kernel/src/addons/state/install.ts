import { randomUUID } from "node:crypto";
import { contractFor, copyJson } from "../../kernel/index.ts";
import type {
  ApprovalRequest,
  ApprovalRuntime,
  EffectTransaction,
  EmergencyFacts,
  ExclusiveScope,
  JsonValue,
  RecordedEffect,
  StateAddonDescriptor,
  StateCapability,
  StateIssuer,
  StateObservation,
  TransactionProof,
} from "../../kernel/index.ts";
import { waitLock } from "./coordination.ts";
import type { CoordinationRoute, LockAttempt } from "./coordination.ts";
import { unsupportedFilesystemRepairAction } from "./qualification.ts";
import type { CapabilityReport, Qualification } from "./qualification.ts";
import { inspectHostPath, openRootedStore } from "./rooted-store.ts";
import type { RootedStore, StorePath } from "./rooted-store.ts";
import {
  canonicalise,
  canonicalisePlain,
  conflicts,
  coversDeclaredResources,
  createOnceReader,
  currentKeys,
  filesystemRootTargets,
  readPlainScope,
  readPlainStrings,
  scopeDeclarationProblem,
} from "./scope.ts";
import type {
  CanonicalScope,
  OnceReader,
  ResourceDeclaration,
  ScopeDeclaration,
} from "./scope.ts";
import {
  appendDelegateStart,
  appendSettlingEvent,
  appendStartedEvent,
  commitClosure,
  commitOperation,
  delegateBoot,
  discardStagedFile,
  discardStagedOperation,
  ensureStore,
  flushMoves,
  moveSettledCase,
  notNeededReasonLimit,
  openRunWriteGate,
  operationPattern,
  parseApproval,
  parseNotNeededReason,
  parseRevisions,
  publishStoreUpgrade,
  readCase,
  readClosure,
  readStore,
  settledIsPrivate,
  stageClosure,
  stageOperation,
  stageStoreUpgrade,
  storePaths,
  storeProblem,
  unflaggedWriteGate,
} from "./store.ts";
import type {
  Closure,
  Disposition,
  EventKind,
  Intent,
  JournalEvent,
  Operation,
  ReadResult,
  UpgradePhase,
  UpgradeProblem,
  WriteGate,
} from "./store.ts";

export type { ResourceDeclaration, ScopeDeclaration } from "./scope.ts";
export type { Disposition } from "./store.ts";

// Interface: Independent resource evidence for recovery (DESIGN.md section 8). A host
// observer is read-only. `excluded` means host evidence rules out that the
// attempted effect ever happened; `absent` is current absence only.
export type Observation = "present" | "excluded" | "absent" | "unobservable";
export type Observer = (input: {
  readonly effect: string;
  readonly operationId: string;
  readonly facts: unknown;
  readonly revisions: Readonly<Record<string, string>>;
}) => Promise<Observation>;

export type Phase =
  | "admission-wait"
  | "staged"
  | "closure-staged"
  | "closure-read"
  | "closure-published"
  | UpgradePhase;

export type StateOptions = {
  readonly root: string;
  readonly report: string;
  readonly observers?: Readonly<Record<string, Observer>>;
  readonly admissionWaitMilliseconds?: number;
};

export const supersededQualification = "superseded-owner-lease-free";
export const scopeTargetMissingQualification = "scope-target-missing";
export const supersedeFilesystemReason = "supersede-filesystem-unsupported";
export const admissionFilesystemReason = "admission-filesystem-unsupported";
export { unsupportedFilesystemRepairAction };

export type Declaration = {
  readonly command: string;
  readonly scope: ScopeDeclaration;
  readonly revisions?: Readonly<Record<string, string>>;
  readonly facts?: unknown;
  // Interface: Opt-in declaration that this changing command is safe to run
  // again even alongside a leftover copy of the program an earlier run started.
  // An effect that creates something new is safe to repeat only if its name or
  // key comes from the inputs, not from the fresh operationId; a request the
  // earlier run already sent can still land after the new run's, so only the
  // remote side can deduplicate it with an input-derived key.
  readonly supersedeUnresolved?: boolean;
  readonly approval?: {
    readonly runtime: ApprovalRuntime;
    readonly request: ApprovalRequest;
  };
};

export type Refusal =
  | { readonly kind: "held-lock"; readonly operationId: string }
  | {
      readonly kind: "unresolved-case";
      readonly operationId: string;
      readonly notStarted?: readonly NotStartedProgram[];
      readonly repairAction?: string;
    }
  | { readonly kind: "busy" }
  | { readonly kind: "denied" }
  | { readonly kind: "approval-lost" }
  | { readonly kind: "approval-unavailable" }
  | {
      readonly kind: "unavailable";
      readonly reason: string;
      readonly detail?: string;
      readonly repairAction?: string;
    };

// Interface: What the work function learns about its published operation before any
// effect runs. `operationId` is the identity an Observer is later handed, so a
// host can label an outside object with it and find that label as evidence.
// `superseded`, when present, lists the earlier operation ids closed by this run.
export type PublishedOperation = {
  readonly operationId: string;
  readonly superseded?: readonly string[];
};

export type TransactionResult<Effect extends string> = {
  readonly proof: TransactionProof<Effect>;
  readonly superseded?: readonly string[];
} & (
  | {
      readonly kind: "ran";
      readonly operationId: string;
      readonly workFailed: boolean;
      readonly storageFailure?: string;
      readonly movedUnconfirmed?: readonly string[];
    }
  | Refusal
);

export type CloseRequest<Effect extends string> = {
  readonly command: string;
  readonly effect: Effect;
  readonly operationId: string;
  readonly closureId: string;
  readonly disposition: Disposition;
  readonly revision: string;
  readonly reason: string;
  readonly attestation?: boolean;
};

export type CloseResult<Effect extends string> = {
  readonly proof: TransactionProof<Effect>;
} & (
  | {
      readonly kind: "closed";
      readonly closure: Closure;
      readonly recoveryOperationId: string;
      readonly storageFailure?: string;
      readonly movedUnconfirmed?: readonly string[];
    }
  | { readonly kind: "already-closed"; readonly closure: Closure }
  | { readonly kind: "not-found" }
  | { readonly kind: "not-unresolved" }
  | { readonly kind: "conflict" }
  | { readonly kind: "owner-live" }
  | { readonly kind: "stale-revision" }
  | {
      readonly kind: "evidence-insufficient";
      readonly classes: Readonly<Record<string, RecoveryClass>>;
    }
  | {
      readonly kind: "recovery-failed";
      readonly recoveryOperationId: string;
      readonly storageFailure?: string;
      readonly movedUnconfirmed?: readonly string[];
    }
  | Refusal
);

export type RecoveryClass =
  | "completed"
  | "remaining"
  | "uncertain"
  | "not-needed";

export type NotNeededMark = {
  readonly effect: string;
  readonly reason: string;
};

export type NotStartedProgram = {
  readonly effect: string;
  readonly program: string;
  readonly code: string;
};

export type HistoryJournalEvent =
  | {
      readonly kind: "effect-not-needed";
      readonly effect: string;
      readonly reason: string;
    }
  | {
      readonly kind: "delegate-not-started";
      readonly effect: string;
      readonly program: string;
      readonly code: string;
    }
  | {
      readonly kind: Exclude<
        EventKind,
        "effect-not-needed" | "delegate-not-started"
      >;
      readonly effect: string | null;
    };

export type UnfinishedEntry = {
  readonly operationId: string;
  readonly commandIdentity: string;
  readonly runId: string;
  readonly effects: readonly string[];
  readonly notNeeded: readonly NotNeededMark[];
  readonly notStarted?: readonly NotStartedProgram[];
};
export type ReportResult =
  | { readonly ok: true; readonly unfinished: readonly UnfinishedEntry[] }
  | {
      readonly ok: false;
      readonly reason: "missing" | "unreadable" | "corrupt";
      readonly detail?: string;
    };
export type HistoryResult =
  | { readonly ok: true; readonly history: HistoryData }
  | {
      readonly ok: false;
      readonly reason: "not-found" | "missing" | "unreadable" | "corrupt";
    };
export type HistoryData = {
  readonly operationId: string;
  readonly commandIdentity: string;
  readonly runId: string;
  readonly effects: readonly string[];
  readonly status: Operation["status"];
  readonly scope: {
    readonly resources: readonly (ResourceDeclaration & {
      readonly keys: readonly string[];
    })[];
    readonly invariants: readonly string[];
    readonly unknown: boolean;
  };
  readonly revisions: Readonly<Record<string, string>>;
  readonly facts: JsonValue;
  readonly approvalReference: string | null;
  readonly closes: string | null;
  readonly journal: {
    readonly revision: string;
    readonly events: readonly HistoryJournalEvent[];
    readonly tornTail: boolean;
  };
  readonly observed: Readonly<Record<string, RecoveryClass>>;
  readonly closure: null | {
    readonly closureId: string;
    readonly disposition: Disposition;
    readonly reason: string;
    readonly journalRevision: string;
    readonly qualification: string;
    readonly evidence: readonly {
      readonly effect: string;
      readonly observation: string;
    }[];
  };
  readonly closureDamaged: boolean;
  readonly scopeTargetMissing: boolean;
};

type TransactionResultBody = (
  | Refusal
  | {
      readonly kind: "ran";
      readonly operationId: string;
      readonly workFailed: boolean;
      readonly storageFailure?: string;
      readonly movedUnconfirmed?: readonly string[];
    }
) & { readonly superseded?: readonly string[] };

type Slot =
  | {
      readonly kind: "transaction";
      readonly declaration: Declaration;
      operationId?: string;
      superseded?: readonly string[];
      outcome?: TransactionResultBody;
    }
  | {
      readonly kind: "close";
      readonly request: CloseRequest<string>;
      outcome?: CloseResultBody;
    };
type CloseResultBody =
  | {
      readonly kind: "closed";
      readonly closure: Closure;
      readonly recoveryOperationId: string;
      readonly storageFailure?: string;
      readonly movedUnconfirmed?: readonly string[];
    }
  | { readonly kind: "already-closed"; readonly closure: Closure }
  | {
      readonly kind:
        | "not-found"
        | "not-unresolved"
        | "conflict"
        | "owner-live"
        | "stale-revision";
    }
  | {
      readonly kind: "evidence-insufficient";
      readonly classes: Readonly<Record<string, RecoveryClass>>;
    }
  | {
      readonly kind: "recovery-failed";
      readonly recoveryOperationId: string;
      readonly storageFailure?: string;
      readonly movedUnconfirmed?: readonly string[];
    }
  | Refusal;

type ActiveRun = {
  readonly store: RootedStore;
  readonly events: StorePath;
  emergencyWritten: boolean;
};

type InFlight = { count: number; wake: () => void };

type RecordedEffectResult =
  | { readonly kind: "completed" }
  | { readonly kind: "not-needed"; readonly reason: string };

type Recording<Effect extends string> = {
  ended: boolean;
  readonly records: InFlight;
  readonly started: Effect[];
  readonly outcomes: Map<Effect, RecordedEffectResult>;
  storageFailure?: string;
};

type OpenRefusal<Effect extends string> = {
  readonly ok: false;
  readonly refusal: Refusal;
  readonly superseded?: readonly string[];
  readonly settled?: StateObservation<Effect>;
};

type TransactionHold = {
  readonly events: string;
  readonly releaseKeyLocks: () => void;
  readonly releaseLease: () => void;
};

function endedRefusal(call: "record" | "notNeeded" | "admitStart"): Error {
  return new Error(
    `The transaction ended when its work function returned or threw, so ${call} refuses. Await every record inside the work function.`,
  );
}

const closureIdPattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
const revisionPattern = /^r-[0-9a-f]{64}$/;

function unchangedObservation<Effect extends string>(
  remaining: readonly Effect[],
): StateObservation<Effect> {
  return {
    transactionState: "unchanged",
    effects: {
      completed: [],
      remaining,
      uncertain: [],
      inventoryComplete: true,
    },
  };
}

function observationOf<Effect extends string>(
  declared: readonly Effect[],
  started: readonly Effect[],
  outcomes: ReadonlyMap<Effect, RecordedEffectResult>,
): StateObservation<Effect> {
  const completed: Effect[] = [];
  const uncertain: Effect[] = [];
  const remaining: Effect[] = [];
  for (const effect of declared) {
    const outcome = outcomes.get(effect);
    if (outcome !== undefined) {
      switch (outcome.kind) {
        case "completed":
          completed.push(effect);
          break;
        case "not-needed":
          break;
        default: {
          const unhandled: never = outcome;
          throw new Error(`Unhandled effect outcome: ${String(unhandled)}`);
        }
      }
      continue;
    }
    if (started.includes(effect)) uncertain.push(effect);
    else remaining.push(effect);
  }
  const [firstUncertain, ...restUncertain] = uncertain;
  if (firstUncertain !== undefined)
    return {
      transactionState: "unknown",
      effects: {
        completed,
        remaining,
        uncertain: [firstUncertain, ...restUncertain],
        inventoryComplete: true,
      },
    };
  const [firstCompleted, ...restCompleted] = completed;
  if (firstCompleted === undefined) return unchangedObservation(remaining);
  const [firstRemaining, ...restRemaining] = remaining;
  if (firstRemaining === undefined)
    return {
      transactionState: "completed",
      effects: {
        completed: [firstCompleted, ...restCompleted],
        remaining: [],
        uncertain: [],
        inventoryComplete: true,
      },
    };
  return {
    transactionState: "partially-completed",
    effects: {
      completed: [firstCompleted, ...restCompleted],
      remaining: [firstRemaining, ...restRemaining],
      uncertain: [],
      inventoryComplete: true,
    },
  };
}

function historyEventOf(event: JournalEvent): HistoryJournalEvent {
  if (event.kind === "effect-not-needed")
    return {
      kind: event.kind,
      effect: event.effect,
      reason: event.reason,
    };
  if (event.kind === "delegate-not-started")
    return {
      kind: event.kind,
      effect: event.effect,
      program: event.program,
      code: event.code,
    };
  return {
    kind: event.kind,
    effect: event.effect ?? null,
  };
}

function notNeededMarksOf(
  events: readonly JournalEvent[],
): readonly NotNeededMark[] {
  const marks: NotNeededMark[] = [];
  for (const event of events) {
    if (event.kind === "effect-not-needed")
      marks.push({ effect: event.effect, reason: event.reason });
  }
  return marks;
}

function notStartedProgramsOf(
  events: readonly JournalEvent[],
): readonly NotStartedProgram[] {
  const failed: NotStartedProgram[] = [];
  for (const event of events) {
    if (event.kind === "delegate-not-started")
      failed.push({
        effect: event.effect,
        program: event.program,
        code: event.code,
      });
  }
  return failed;
}

function ownNonEmptyString(target: object, key: string): string | undefined {
  if (!Object.hasOwn(target, key)) return undefined;
  const value: unknown = Reflect.get(target, key);
  return typeof value === "string" && value.length > 0 ? value : undefined;
}

function parseNotStartedResult(
  value: unknown,
): { readonly program: string; readonly code: string } | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  if (ownNonEmptyString(value, "kind") !== "not-started") return undefined;
  const program = ownNonEmptyString(value, "program");
  const code = ownNonEmptyString(value, "code");
  return program !== undefined && code !== undefined
    ? { program, code }
    : undefined;
}

function unresolvedCaseRefusal(operation: Operation): Refusal {
  const operationId = operation.intent.operationId;
  const notStarted = notStartedProgramsOf(operation.events);
  const first = notStarted[0];
  const hasDelegate = operation.events.some(
    (event) => event.kind === "delegate-admitted",
  );
  const closeGuidance = hasDelegate
    ? "Closure refuses delegate-recorded until the machine restarts; close it with the recovery command's state.close after the machine restarts."
    : "Close it with the recovery command's state.close before retrying.";
  const repairAction =
    first === undefined
      ? `Inspect case ${operationId}. ${closeGuidance}`
      : `Program ${first.program} could not start (${first.code}); inspect case ${operationId}. ${closeGuidance}`;
  return notStarted.length === 0
    ? { kind: "unresolved-case", operationId, repairAction }
    : { kind: "unresolved-case", operationId, notStarted, repairAction };
}

function hex32(): string {
  return randomUUID().replaceAll("-", "");
}

async function observe(
  effect: string,
  operation: Operation,
  observers: Readonly<Record<string, Observer>>,
  store: RootedStore,
): Promise<Observation> {
  if (operation.intent.closes !== null)
    return closureObservation(store, operation);
  const observer = observers[effect];
  if (!observer) return "unobservable";
  try {
    return await observer({
      effect,
      operationId: operation.intent.operationId,
      facts: operation.intent.facts,
      revisions: operation.intent.revisions,
    });
  } catch {
    return "unobservable";
  }
}

function classOf(
  observed: Observation,
  started: boolean,
  tornTail: boolean,
): RecoveryClass {
  if (observed === "present") return "completed";
  if (observed === "excluded") return "remaining";
  return observed === "absent" && !started && !tornTail
    ? "remaining"
    : "uncertain";
}

async function classify(
  operation: Operation,
  observers: Readonly<Record<string, Observer>>,
  store: RootedStore,
): Promise<Record<string, RecoveryClass>> {
  const classes: Record<string, RecoveryClass> = {};
  for (const effect of operation.intent.effects) {
    const started = operation.events.some(
      (event) => event.kind === "effect-started" && event.effect === effect,
    );
    const notNeeded = operation.events.some(
      (event) => event.kind === "effect-not-needed" && event.effect === effect,
    );
    if (!started && notNeeded) {
      classes[effect] = "not-needed";
      continue;
    }
    classes[effect] = classOf(
      await observe(effect, operation, observers, store),
      started,
      operation.tornTail,
    );
  }
  return classes;
}

function closeRequestCopy<Effect extends string>(
  request: CloseRequest<Effect>,
): CloseRequest<Effect> {
  const {
    command,
    effect,
    operationId,
    closureId,
    disposition,
    revision,
    reason,
    attestation,
  } = request;
  return Object.freeze({
    command,
    effect,
    operationId,
    closureId,
    disposition,
    revision,
    reason,
    ...(attestation === undefined ? {} : { attestation }),
  });
}

function closeRequestProblem(
  request: CloseRequest<string>,
  effect: string | undefined,
): Refusal | undefined {
  if (
    !effect ||
    !operationPattern.test(request.operationId) ||
    !closureIdPattern.test(request.closureId) ||
    !revisionPattern.test(request.revision) ||
    request.reason.length === 0 ||
    request.command.length === 0
  )
    return { kind: "unavailable", reason: "declaration" };
  return request.attestation === true
    ? { kind: "unavailable", reason: "human-assisted-takeover-unqualified" }
    : undefined;
}

function settledCheck(
  operation: Operation,
  request: CloseRequest<string>,
): CloseResultBody | undefined {
  const closure = operation.closure;
  if (closure)
    return closure.closureId === request.closureId &&
      closure.disposition === request.disposition &&
      closure.reason === request.reason
      ? { kind: "already-closed", closure }
      : { kind: "conflict" };
  if (operation.closureDamaged) return { kind: "conflict" };
  return operation.status === "unresolved"
    ? undefined
    : { kind: "not-unresolved" };
}

function storeRefusal(
  store: Extract<ReadResult, { readonly ok: false }>,
): Refusal {
  return store.detail === undefined
    ? { kind: "unavailable", reason: `store-${store.reason}` }
    : {
        kind: "unavailable",
        reason: `store-${store.reason}`,
        detail: store.detail,
      };
}

function readProblem(
  read: "not-found" | "corrupt" | "unreadable",
): CloseResultBody {
  return read === "not-found"
    ? { kind: "not-found" }
    : { kind: "unavailable", reason: `store-${read}` };
}

// Accepted decisions (Nathan, 19 November 2026; journal version 2 design part
// 2 sections 4 and 5): a torn tail alone does not refuse, because a free lease
// means no append can follow (L, 13:46), unless a record hides inside it
// (16:29). A case whose run started a program closes only after the container
// machine restarts (K, 12:08): every delegate-admitted must name a boot other
// than the current one; no boot, or the same boot, refuses.
export function stoppedOwnerProblem(
  target: Operation,
  boot: string | undefined,
): string | undefined {
  if (target.recordHiddenInTornTail) return "journal-torn";
  const delegateMayRun = target.events.some((event) => {
    if (event.kind !== "delegate-admitted") return false;
    const started = delegateBoot(event);
    return started === undefined || boot === undefined || started === boot;
  });
  return delegateMayRun ? "delegate-recorded" : undefined;
}

function caseRead(
  access: Locked,
  request: CloseRequest<string>,
):
  | { readonly ok: false; readonly stop: CloseResultBody }
  | { readonly ok: true; readonly target: Operation } {
  const read = readCase(access.store, request.operationId);
  if (typeof read === "string") return { ok: false, stop: readProblem(read) };
  const stop: CloseResultBody | undefined =
    read.revision === request.revision
      ? settledCheck(read, request)
      : { kind: "stale-revision" };
  return stop ? { ok: false, stop } : { ok: true, target: read };
}

// Accepted decision (Nathan, 19 November 2026, 17:43 AEDT): the closer
// reads the case again once it holds the owner lease and decides only on
// that read, which no owner can append to, and refuses when it differs
// from the revision the request names.
async function acquireTargetLease(
  owner: LockOwner,
  access: Locked,
  operationId: string,
  beforeLease: () => Promise<void>,
): Promise<
  | { readonly ok: true; readonly release: () => void }
  | { readonly ok: false; readonly kind: "busy" | "failed" }
> {
  await beforeLease();
  const attempt = access.tryLock(
    storePaths.operationFile(operationId, "owner.lease"),
    false,
  );
  switch (attempt.kind) {
    case "held":
      return { ok: true, release: owner.holdTargetLease(attempt.release) };
    case "busy":
      return { ok: false, kind: "busy" };
    case "failed":
      return { ok: false, kind: "failed" };
  }
}

function closureMatches(
  store: RootedStore,
  closure: Closure,
  runId: string,
): boolean {
  const written = readClosure(store, closure.operationId);
  if (written === "unreadable") throw new Error("The closure cannot be read.");
  return (
    typeof written === "object" &&
    written.closureId === closure.closureId &&
    written.recoveryRunId === runId
  );
}

function closureObservation(
  store: RootedStore,
  operation: Operation,
): Observation {
  const target = operation.intent.closes;
  if (target === null) return "unobservable";
  const written = readClosure(store, target);
  if (typeof written === "string") return "unobservable";
  if (written === undefined) return "absent";
  return written.recoveryRunId === operation.intent.runId
    ? "present"
    : "excluded";
}

type Locked = {
  readonly store: RootedStore;
  readonly tryLock: (path: StorePath, create?: boolean) => LockAttempt;
};

type LockOwner = {
  readonly isActive: () => boolean;
  readonly holdAdmission: (release: () => void) => void;
  readonly releaseAdmission: () => void;
  readonly holdKeyLock: (release: () => void) => void;
  readonly releaseKeyLocks: () => void;
  readonly holdTargetLease: (release: () => void) => () => void;
  readonly holdRunLease: (release: () => void) => void;
  readonly transferToRun: () => {
    readonly releaseKeyLocks: () => void;
    readonly releaseLease: () => void;
  };
  readonly releaseAll: () => void;
};

function releaseEach(releases: readonly (() => void)[]): void {
  for (const release of releases) {
    try {
      release();
    } catch {
      continue;
    }
  }
}

function createLockOwner(): LockOwner {
  let active = true;
  let admission: (() => void) | undefined;
  let keyLocks: (() => void)[] = [];
  const targetLeases = new Set<() => void>();
  let runLease: (() => void) | undefined;

  const releaseAdmission = () => {
    const release = admission;
    admission = undefined;
    if (release) releaseEach([release]);
  };
  const releaseKeyLocks = () => {
    active = false;
    const held = keyLocks.splice(0).reverse();
    releaseEach(held);
  };
  const holdTargetLease = (release: () => void) => {
    targetLeases.add(release);
    return () => {
      if (!targetLeases.delete(release)) return;
      releaseEach([release]);
    };
  };
  const releaseAll = () => {
    active = false;
    const targets = [...targetLeases].reverse();
    targetLeases.clear();
    const lease = runLease;
    runLease = undefined;
    const keys = keyLocks.splice(0).reverse();
    const admit = admission;
    admission = undefined;
    releaseEach([
      ...targets,
      ...(lease ? [lease] : []),
      ...keys,
      ...(admit ? [admit] : []),
    ]);
  };
  const transferToRun = () => {
    const transferredKeys = keyLocks;
    keyLocks = [];
    const transferredTargets = [...targetLeases];
    targetLeases.clear();
    const transferredLease = runLease;
    runLease = undefined;
    return {
      releaseKeyLocks: () => {
        active = false;
        releaseEach([
          ...transferredTargets.reverse(),
          ...transferredKeys.reverse(),
        ]);
      },
      releaseLease: () => {
        if (transferredLease) releaseEach([transferredLease]);
      },
    };
  };
  return {
    isActive: () => active,
    holdAdmission: (release) => {
      admission = release;
    },
    releaseAdmission,
    holdKeyLock: (release) => {
      keyLocks.push(release);
    },
    releaseKeyLocks,
    holdTargetLease,
    holdRunLease: (release) => {
      runLease = release;
    },
    transferToRun,
    releaseAll,
  };
}

async function acquireInto(
  owner: LockOwner,
  access: Locked,
  keys: readonly string[],
  boundMilliseconds: number,
  beforeWait: () => Promise<void>,
): Promise<
  | { readonly ok: true; readonly order: readonly string[] }
  | { readonly ok: false; readonly refusal: Refusal }
> {
  await beforeWait();
  const admission = await waitLock(
    access.tryLock,
    storePaths.admission,
    boundMilliseconds,
  );
  if (admission.kind === "busy")
    return { ok: false, refusal: { kind: "busy" } };
  if (admission.kind === "failed")
    return {
      ok: false,
      refusal: {
        kind: "unavailable",
        reason: "coordination-failed",
        detail: `admission.lock: ${admission.code}`,
      },
    };
  owner.holdAdmission(admission.release);
  const files = [...new Set(keys.map(storePaths.keyLock))].sort();
  for (const file of files) {
    const attempt = access.tryLock(file);
    if (attempt.kind === "held") {
      owner.holdKeyLock(attempt.release);
      continue;
    }
    owner.releaseKeyLocks();
    const holder =
      attempt.kind === "busy" ? liveHolder(access, keys) : undefined;
    return {
      ok: false,
      refusal:
        attempt.kind === "failed"
          ? {
              kind: "unavailable",
              reason: "coordination-failed",
              detail: `${file.slice(file.lastIndexOf("/") + 1)}: ${attempt.code}`,
            }
          : holder === undefined
            ? { kind: "busy" }
            : { kind: "held-lock", operationId: holder },
    };
  }
  return {
    ok: true,
    order: files.map((file) => file.slice(file.lastIndexOf("/") + 1)),
  };
}

function liveHolder(
  access: Locked,
  keys: readonly string[],
): string | undefined {
  const store = readStore(access.store);
  if (!store.ok) return undefined;
  const closers = liveClosers(access, store.operations);
  for (const operation of store.operations) {
    const id = operation.intent.operationId;
    if (!conflicts(keys, currentKeys(operation.intent.scope))) continue;
    if (probeLease(access, id) === "live") return closers.get(id) ?? id;
  }
  return undefined;
}

function liveClosers(
  access: Locked,
  operations: readonly Operation[],
): ReadonlyMap<string, string> {
  const closers = new Map<string, string>();
  for (const operation of operations) {
    const target = operation.intent.closes;
    if (
      target !== null &&
      operation.status === "unresolved" &&
      probeLease(access, operation.intent.operationId) === "live"
    )
      closers.set(target, operation.intent.operationId);
  }
  return closers;
}

type LeasedTarget = {
  readonly target: Operation;
  readonly release: () => void;
};

export type LeaseProbeResult = "live" | "free" | "unreadable";

export function probeLease(
  access: {
    readonly tryLock: (path: StorePath, create?: boolean) => LockAttempt;
  },
  id: string,
): LeaseProbeResult {
  const attempt = access.tryLock(
    storePaths.operationFile(id, "owner.lease"),
    false,
  );
  if (attempt.kind === "held") {
    attempt.release();
    return "free";
  }
  return attempt.kind === "busy" ? "live" : "unreadable";
}

function blockingOperation(
  access: Locked,
  closers: ReadonlyMap<string, string>,
  id: string,
): Refusal | "unresolved" {
  const lease = probeLease(access, id);
  if (lease === "live")
    return { kind: "held-lock", operationId: closers.get(id) ?? id };
  if (lease === "unreadable")
    return { kind: "unavailable", reason: "lease-unreadable" };
  return "unresolved";
}

function blocking(
  access: Locked,
  operations: readonly Operation[],
  keys: readonly string[] | undefined,
  options: { readonly liveOnly: boolean; readonly except?: string },
): Refusal | undefined {
  const closers = liveClosers(access, operations);
  let unresolved: Operation | undefined;
  for (const operation of operations) {
    const id = operation.intent.operationId;
    if (operation.status !== "unresolved" || id === options.except) continue;
    if (!conflicts(keys, currentKeys(operation.intent.scope))) continue;
    const found = blockingOperation(access, closers, id);
    if (found !== "unresolved") return found;
    unresolved ??= operation;
  }
  return unresolved === undefined || options.liveOnly
    ? undefined
    : unresolvedCaseRefusal(unresolved);
}

function rejectionConsumed(error: unknown): boolean | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  try {
    const consumed: unknown = Reflect.get(error, "consumed");
    return typeof consumed === "boolean" ? consumed : undefined;
  } catch {
    return undefined;
  }
}

function rejectionConsumedOnce(
  error: unknown,
  consumedOf: (value: unknown) => unknown,
): boolean | undefined {
  try {
    const consumed = consumedOf(error);
    return typeof consumed === "boolean" ? consumed : undefined;
  } catch {
    return undefined;
  }
}

type SettledOnce =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly reason: unknown };

function settleOnce(
  value: unknown,
  thenOf: (target: object) => unknown,
): Promise<SettledOnce> {
  if (
    (typeof value !== "object" || value === null) &&
    typeof value !== "function"
  )
    return Promise.resolve({ ok: true, value });
  let then: unknown;
  try {
    then = thenOf(value);
  } catch (reason) {
    return Promise.resolve({ ok: false, reason });
  }
  if (typeof then !== "function") return Promise.resolve({ ok: true, value });
  return new Promise<SettledOnce>((resolve) => {
    let settled = false;
    const done = (outcome: SettledOnce) => {
      if (settled) return;
      settled = true;
      resolve(outcome);
    };
    try {
      Reflect.apply(then, value, [
        (resolved: unknown) => {
          void settleOnce(resolved, thenOf).then(done);
        },
        (reason: unknown) => done({ ok: false, reason }),
      ]);
    } catch (reason) {
      done({ ok: false, reason });
    }
  });
}

type ApprovalSnapshot = {
  readonly consume: (
    request: ApprovalRequest,
    coordination: ExclusiveScope,
  ) => unknown;
  readonly thenOf: (value: object) => unknown;
  readonly consumedOf: (value: unknown) => unknown;
  readonly request: ApprovalRequest;
  readonly resource: string;
  readonly preview: string | undefined;
};

type DeclarationSnapshot = {
  readonly command: string;
  readonly scope: CanonicalScope;
  readonly revisions: Readonly<Record<string, string>>;
  readonly facts: unknown;
  readonly approval: ApprovalSnapshot | undefined;
};

function ownProperty(source: object, key: string): unknown {
  return Object.hasOwn(source, key) ? Reflect.get(source, key) : undefined;
}

function isFlaggedDeclaration(declaration: Declaration): boolean {
  return (
    typeof declaration === "object" &&
    declaration !== null &&
    ownProperty(declaration, "supersedeUnresolved") === true
  );
}

const snapshotDepthLimit = 64;

type SnapshotState = {
  readonly reader: OnceReader;
  readonly visiting: Set<object>;
  readonly copies: Map<object, unknown>;
};

function snapshotArray(
  source: readonly unknown[],
  depth: number,
  state: SnapshotState,
): readonly unknown[] {
  const out: unknown[] = [];
  const length = state.reader.length(source);
  for (let index = 0; index < length; index += 1) {
    const copy = snapshotValue(
      state.reader.field(source, String(index)),
      depth + 1,
      state,
    );
    out.push(copy === undefined ? null : copy);
  }
  return Object.freeze(out);
}

function snapshotObject(
  source: object,
  depth: number,
  state: SnapshotState,
): Readonly<Record<string, unknown>> {
  const out: Record<string, unknown> = {};
  for (const key of state.reader.keys(source)) {
    const copy = snapshotValue(
      state.reader.field(source, key),
      depth + 1,
      state,
    );
    if (copy === undefined) continue;
    Object.defineProperty(out, key, {
      value: copy,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return Object.freeze(out);
}

function isPrimitiveJson(value: unknown): boolean {
  return (
    value === null ||
    typeof value === "boolean" ||
    typeof value === "number" ||
    typeof value === "string"
  );
}

function snapshotValue(
  value: unknown,
  depth: number,
  state: SnapshotState,
): unknown {
  if (isPrimitiveJson(value)) return value;
  if (
    typeof value !== "object" ||
    value === null ||
    depth > snapshotDepthLimit ||
    state.visiting.has(value)
  )
    return undefined;
  if (state.copies.has(value)) return state.copies.get(value);
  state.visiting.add(value);
  try {
    const copy = Array.isArray(value)
      ? snapshotArray(value, depth, state)
      : snapshotObject(value, depth, state);
    state.copies.set(value, copy);
    return copy;
  } finally {
    state.visiting.delete(value);
  }
}

function snapshotRevisions(
  raw: unknown,
  reader: OnceReader,
): Readonly<Record<string, string>> | undefined {
  if (raw === undefined) return Object.freeze({});
  if (typeof raw !== "object" || raw === null || Array.isArray(raw))
    return undefined;
  const out: Record<string, string> = {};
  for (const key of reader.keys(raw)) {
    Object.defineProperty(out, key, {
      value: reader.field(raw, key),
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return parseRevisions(out);
}

const approvalBoundary = contractFor({
  cli: "state-approval",
  commands: [],
}).boundary;

function snapshotPreview(rawPreview: unknown): string | null | undefined {
  if (rawPreview === undefined) return undefined;
  const parsed = parseApproval({ kind: "preview", reference: rawPreview });
  return parsed?.kind === "preview" ? parsed.reference : null;
}

function snapshotApprovalRequest(
  rawRequest: object,
  reader: OnceReader,
):
  | {
      readonly request: ApprovalRequest;
      readonly resource: string;
      readonly preview: string | undefined;
    }
  | undefined {
  const authorityText = reader.field(rawRequest, "authority");
  const resourceText = reader.field(rawRequest, "resource");
  const resourceRevision = reader.field(rawRequest, "resourceRevision");
  const effects = readPlainStrings(reader.field(rawRequest, "effects"), reader);
  const rawPreview = reader.field(rawRequest, "preview");
  if (
    typeof authorityText !== "string" ||
    typeof resourceText !== "string" ||
    typeof resourceRevision !== "string" ||
    effects === undefined
  )
    return undefined;
  let authority: ApprovalRequest["authority"];
  let resource: ApprovalRequest["resource"];
  try {
    authority = approvalBoundary.authority(authorityText);
    resource = approvalBoundary.resource(resourceText);
  } catch {
    return undefined;
  }
  const preview = snapshotPreview(rawPreview);
  if (preview === null) return undefined;
  const request: ApprovalRequest = Object.freeze({
    authority,
    resource,
    resourceRevision,
    effects,
    ...(preview === undefined ? {} : { preview }),
  });
  return { request, resource, preview };
}

function snapshotApproval(
  declaration: Declaration,
  reader: OnceReader,
): ApprovalSnapshot | undefined | "invalid" {
  const approval = reader.field(declaration, "approval");
  if (approval === undefined) return undefined;
  if (typeof approval !== "object" || approval === null) return "invalid";
  const runtime = reader.field(approval, "runtime");
  const rawRequest = reader.field(approval, "request");
  if (
    typeof runtime !== "object" ||
    runtime === null ||
    typeof rawRequest !== "object" ||
    rawRequest === null
  )
    return "invalid";
  const method = reader.anyOnce(runtime, "revalidateAndConsume");
  if (typeof method !== "function") return "invalid";
  const parsed = snapshotApprovalRequest(rawRequest, reader);
  if (parsed === undefined) return "invalid";
  const consume = (
    request: ApprovalRequest,
    coordination: ExclusiveScope,
  ): unknown => Reflect.apply(method, runtime, [request, coordination]);
  const thenOf = (value: object): unknown => reader.anyOnce(value, "then");
  const consumedOf = (value: unknown): unknown =>
    typeof value === "object" && value !== null
      ? reader.anyOnce(value, "consumed")
      : undefined;
  return Object.freeze({ consume, thenOf, consumedOf, ...parsed });
}

function readFlaggedDeclaration(
  declaration: Declaration,
  commandIdentity: string,
): DeclarationSnapshot | undefined {
  if (commandIdentity.length === 0) return undefined;
  const reader = createOnceReader();
  reader.recordOwn(declaration, "supersedeUnresolved", true, true);
  const declaredCommand = reader.field(declaration, "command");
  if (typeof declaredCommand !== "string" || declaredCommand.length === 0)
    return undefined;
  const scopeEntry = reader.own(declaration, "scope");
  if (!scopeEntry.present) return undefined;
  const approval = snapshotApproval(declaration, reader);
  if (approval === "invalid") return undefined;
  const plainScope = readPlainScope(scopeEntry.value, reader);
  if (plainScope.kind === "invalid-mark") return undefined;
  const scope = canonicalisePlain(plainScope);
  const revisions = snapshotRevisions(
    reader.field(declaration, "revisions"),
    reader,
  );
  if (revisions === undefined) return undefined;
  const rawFacts = reader.field(declaration, "facts");
  const facts =
    rawFacts === undefined
      ? null
      : (snapshotValue(rawFacts, 0, {
          reader,
          visiting: new Set<object>([declaration]),
          copies: new Map<object, unknown>(),
        }) ?? null);
  return Object.freeze({
    command: commandIdentity,
    scope,
    revisions,
    facts,
    approval,
  });
}

function intentOf(
  snapshot: DeclarationSnapshot,
  declared: readonly string[],
  approval: Intent["approval"],
  coordination: readonly string[],
): Omit<Intent, "operationId" | "runId" | "owner"> {
  return {
    commandIdentity: snapshot.command,
    effects: [...new Set<string>(declared)].sort(),
    scope: snapshot.scope,
    revisions: snapshot.revisions,
    facts: snapshot.facts,
    approval,
    closes: null,
    coordination,
  };
}

export type Seams = {
  readonly qualification: Qualification;
  readonly phase: (name: Phase) => Promise<void>;
  readonly coordination: CoordinationRoute;
  readonly moverStart?: (candidates: number) => number;
  readonly moverReport?: (
    examined: number,
    moved: number,
    unconfirmed?: readonly string[],
  ) => void;
  readonly wrapStore?: (store: RootedStore) => RootedStore;
};

// Accepted decision (Nathan, 19 November 2026, 12:08 AEDT; journal version 2
// design, decision F): at most 64 moves per hold of the admission lock. The
// design sets 128 examined cases per hold, so each cap is observable alone.
const moveBound = 64;
const examineBound = 128;

function randomStart(candidates: number): number {
  return Math.floor(Math.random() * candidates);
}

export function install(options: StateOptions, seams: Seams) {
  // Platform: Checked before anything else: Math.max and Math.min pass NaN through,
  // and a NaN bound never ends the wait for the admission lock.
  const wait: unknown = options.admissionWaitMilliseconds;
  if (wait !== undefined && (typeof wait !== "number" || Number.isNaN(wait)))
    throw new TypeError(
      "The state add-on factory option admissionWaitMilliseconds must be a number of milliseconds, or left unset for the default of 2000.",
    );
  const route = seams.coordination;
  const root = options.root;
  const accessOf = (store: RootedStore): Locked => ({
    store,
    tryLock: route.available
      ? (path, create) => route.tryLock(store, path, create)
      : () => {
          throw new Error("Coordination route unavailable.");
        },
  });
  const observers = options.observers ?? {};
  const rowMatch = () =>
    seams.qualification.match(root, route.available ? route.route : undefined);
  const phase = seams.phase;
  const bound = Math.min(Math.max(wait ?? 2_000, 1), 10_000);
  const slots = new WeakMap<object, Slot>();
  const active = new Map<string, ActiveRun>();

  const descriptor: StateAddonDescriptor = contractFor.stateAddon((issuer) => {
    return {
      ifNoResult: issuer.ifNoResult({
        kind: "command",
        command: options.report,
        args: [],
      }),
      attach<Effect extends string>(
        runId: string,
        effects: readonly Effect[],
        commandIdentity: string,
      ): StateCapability<Effect> {
        return {
          transaction: (work) =>
            run(issuer, runId, commandIdentity, effects, work),
        };
      },
    };
  });

  async function run<Effect extends string>(
    issuer: StateIssuer,
    runId: string,
    commandIdentity: string,
    declared: readonly Effect[],
    work: (transaction: EffectTransaction<Effect>) => Promise<void>,
  ): Promise<TransactionProof<Effect>> {
    const slot = slots.get(work);
    if (!slot)
      throw new Error(
        "Open state transactions through the state add-on's transaction() or close().",
      );
    slots.delete(work);
    const refuse = (
      refusal: Refusal,
      superseded?: readonly string[],
      settled: StateObservation<Effect> = unchangedObservation<Effect>([]),
    ): TransactionProof<Effect> => {
      slot.outcome =
        superseded === undefined ? refusal : { ...refusal, superseded };
      return issuer.transactionProof(runId, settled);
    };
    if (!route.available)
      return refuse({
        kind: "unavailable",
        reason: route.reason,
        detail: route.detail,
      });
    if (slot.kind === "transaction") {
      try {
        if (openRootedStore(root).kind === "refused")
          return refuse({ kind: "unavailable", reason: "store" });
      } catch {
        return refuse({ kind: "unavailable", reason: "store" });
      }
      const fsCheck = seams.qualification.localFilesystem(root, route.route, {
        allowOverlay: true,
        allowMissingRoot: true,
        readableFoldersOnly: true,
      });
      if (!fsCheck.allowed)
        return refuse({
          kind: "unavailable",
          reason: isFlaggedDeclaration(slot.declaration)
            ? supersedeFilesystemReason
            : admissionFilesystemReason,
          detail: fsCheck.detail,
          repairAction: fsCheck.repairAction,
        });
    }
    const ensured = ensureStore(root);
    if (ensured.kind !== "ready")
      return refuse({ kind: "unavailable", reason: "store" });
    const rawStore = ensured.store;
    const store = seams.wrapStore ? seams.wrapStore(rawStore) : rawStore;
    const access = accessOf(store);
    return slot.kind === "transaction"
      ? transact(
          access,
          issuer,
          runId,
          commandIdentity,
          declared,
          work,
          slot,
          refuse,
        )
      : closeCase(access, issuer, runId, declared, slot);
  }

  async function runStoreUpgrade(
    access: Locked,
    gate: WriteGate,
  ): Promise<UpgradeProblem | undefined> {
    const staged = stageStoreUpgrade(gate, access.store);
    if (staged.kind === "current") return undefined;
    if (staged.kind === "failed") return "store-upgrade";
    try {
      await phase("upgrade-staged");
    } catch {
      discardStagedFile(access.store, staged.staged);
      return "store-upgrade";
    }
    const problem = publishStoreUpgrade(gate, access.store, staged.staged);
    if (problem) return problem;
    try {
      await phase("upgraded");
    } catch {
      return "store-upgrade-unconfirmed";
    }
    return undefined;
  }

  async function begin(
    access: Locked,
    gate: WriteGate,
    runId: string,
    intent: Omit<Intent, "operationId" | "runId" | "owner">,
    removeOnFailure: boolean,
  ) {
    const operationId = `op-${hex32()}`;
    const full: Intent = {
      ...intent,
      operationId,
      runId,
      owner: { lease: "owner.lease", pid: process.pid, startedAt: Date.now() },
    };
    const staged = stageOperation(
      gate,
      access.store,
      full,
      (lease) => {
        const attempt = access.tryLock(lease);
        return attempt.kind === "held" ? attempt.release : undefined;
      },
      removeOnFailure,
    );
    if (!staged.ok) return undefined;
    let events: StorePath;
    try {
      await phase("staged");
      events = commitOperation(gate, access.store, operationId, staged.staged);
    } catch (error) {
      staged.releaseLease();
      if (removeOnFailure) discardStagedOperation(access.store, staged.staged);
      throw error;
    }
    const handle: ActiveRun = {
      store: access.store,
      events,
      emergencyWritten: false,
    };
    active.set(runId, handle);
    return {
      operationId,
      events,
      releaseLease: staged.releaseLease,
      handle,
    };
  }

  async function coordinate(
    access: Locked,
    gate: WriteGate,
    keys: readonly string[] | undefined,
    lockKeys: readonly string[],
    check: { readonly liveOnly: boolean; readonly except?: string },
  ): Promise<
    | { readonly ok: false; readonly refusal: Refusal }
    | {
        readonly ok: true;
        readonly order: readonly string[];
        readonly operations: readonly Operation[];
        readonly release: () => void;
        readonly releaseAdmission: () => void;
        readonly isActive: () => boolean;
      }
  > {
    const owner = createLockOwner();
    let kept = false;
    try {
      const held = await acquireInto(owner, access, lockKeys, bound, () =>
        phase("admission-wait"),
      );
      if (!held.ok) return held;
      const upgradeProblem = await runStoreUpgrade(access, gate);
      const store = readStore(access.store);
      const refusal: Refusal | undefined = upgradeProblem
        ? { kind: "unavailable", reason: upgradeProblem }
        : !store.ok
          ? storeRefusal(store)
          : blocking(access, store.operations, keys, check);
      if (refusal || !store.ok)
        return {
          ok: false,
          refusal: refusal ?? { kind: "unavailable", reason: "store" },
        };
      kept = true;
      return {
        ok: true,
        order: held.order,
        operations: store.operations,
        release: owner.releaseAll,
        releaseAdmission: owner.releaseAdmission,
        isActive: owner.isActive,
      };
    } finally {
      if (!kept) owner.releaseAll();
    }
  }

  async function consumeApprovalUnflagged(
    issuer: StateIssuer,
    runId: string,
    declaration: Declaration,
    scope: CanonicalScope,
    isActive: () => boolean,
  ): Promise<Refusal | Intent["approval"]> {
    if (!declaration.approval) return null;
    const { runtime, request } = declaration.approval;
    const resource = String(request.resource);
    if (
      typeof request.preview !== "string" ||
      !scope.resources.some((item) => item.resource === resource)
    )
      return { kind: "unavailable", reason: "approval-resource-undeclared" };
    const coordination = issuer.exclusiveScope(runId, resource, isActive);
    try {
      const { consumed } = await runtime.revalidateAndConsume(
        request,
        coordination,
      );
      return consumed
        ? { kind: "preview", reference: request.preview }
        : { kind: "denied" };
    } catch (error) {
      return rejectionConsumed(error) === true
        ? { kind: "approval-lost" }
        : { kind: "approval-unavailable" };
    }
  }

  async function consumeFlaggedApproval(
    issuer: StateIssuer,
    runId: string,
    snapshot: DeclarationSnapshot,
    isActive: () => boolean,
  ): Promise<Refusal | Intent["approval"]> {
    const approval = snapshot.approval;
    if (!approval) return null;
    if (
      approval.preview === undefined ||
      !snapshot.scope.resources.some(
        (item) => item.resource === approval.resource,
      )
    )
      return { kind: "unavailable", reason: "approval-resource-undeclared" };
    const heldAndOpen = (): boolean => {
      try {
        return issuer.ifOpen(runId, (done) => done(isActive()));
      } catch {
        return false;
      }
    };
    const coordination = issuer.exclusiveScope(
      runId,
      approval.resource,
      heldAndOpen,
    );
    let rawResult: unknown;
    try {
      rawResult = approval.consume(approval.request, coordination);
    } catch (error) {
      return rejectionConsumedOnce(error, approval.consumedOf) === true
        ? { kind: "approval-lost" }
        : { kind: "approval-unavailable" };
    }
    const settledResult = await settleOnce(rawResult, approval.thenOf);
    if (!settledResult.ok)
      return rejectionConsumedOnce(
        settledResult.reason,
        approval.consumedOf,
      ) === true
        ? { kind: "approval-lost" }
        : { kind: "approval-unavailable" };
    let consumed: unknown;
    try {
      consumed = approval.consumedOf(settledResult.value);
    } catch {
      return { kind: "approval-unavailable" };
    }
    return consumed
      ? { kind: "preview", reference: approval.preview }
      : { kind: "denied" };
  }

  async function open(
    access: Locked,
    gate: WriteGate,
    runId: string,
    intent: Omit<Intent, "operationId" | "runId" | "owner">,
    admitted: {
      readonly releaseAdmission: () => void;
      readonly operations: readonly Operation[];
    },
  ) {
    let opened: Awaited<ReturnType<typeof begin>>;
    try {
      opened = await begin(access, gate, runId, intent, false);
    } catch {
      opened = undefined;
    }
    const movedUnconfirmed = opened
      ? moveSettled(access, gate, admitted.operations)
      : undefined;
    admitted.releaseAdmission();
    if (!opened) return undefined;
    return {
      ...opened,
      ...(movedUnconfirmed === undefined ? {} : { movedUnconfirmed }),
    };
  }

  function moveSettled(
    access: Locked,
    gate: WriteGate,
    read: readonly Operation[],
  ): readonly string[] | undefined {
    const candidates = read.filter(
      (operation) => operation.status !== "unresolved",
    );
    const tally = { examined: 0, moved: 0 };
    const movedIds: string[] = [];
    const examinable = settledIsPrivate(access.store)
      ? Math.min(candidates.length, examineBound)
      : 0;
    try {
      const start =
        examinable === 0
          ? 0
          : (seams.moverStart ?? randomStart)(candidates.length) %
            candidates.length;
      while (tally.examined < examinable && tally.moved < moveBound) {
        const candidate =
          candidates[(start + tally.examined) % candidates.length];
        tally.examined += 1;
        if (
          candidate &&
          movable(access, candidate) &&
          moveSettledCase(gate, access.store, candidate.intent.operationId) ===
            "moved"
        ) {
          tally.moved += 1;
          movedIds.push(candidate.intent.operationId);
        }
      }
    } catch {
      return finishMoveSettled(access.store, tally, movedIds);
    }
    return finishMoveSettled(access.store, tally, movedIds);
  }

  function finishMoveSettled(
    store: RootedStore,
    tally: { readonly examined: number; readonly moved: number },
    movedIds: readonly string[],
  ): readonly string[] | undefined {
    const unconfirmed = flushMoved(store, movedIds);
    reportMoves(tally, unconfirmed);
    return unconfirmed;
  }

  function movable(access: Locked, candidate: Operation): boolean {
    const id = candidate.intent.operationId;
    return (
      !candidate.closureDamaged &&
      lockFree(access, storePaths.operationFile(id, "owner.lease"), false) &&
      lockFree(access, storePaths.keyLock(`case:${id}`), true)
    );
  }

  function lockFree(
    access: Locked,
    path: StorePath,
    absentIsFree: boolean,
  ): boolean {
    const attempt = access.tryLock(path, false);
    if (attempt.kind === "held") {
      attempt.release();
      return true;
    }
    return (
      absentIsFree && attempt.kind === "failed" && attempt.code === "ENOENT"
    );
  }

  function reportMoves(
    tally: {
      readonly examined: number;
      readonly moved: number;
    },
    unconfirmed: readonly string[] | undefined,
  ): void {
    try {
      seams.moverReport?.(tally.examined, tally.moved, unconfirmed);
    } catch {
      return;
    }
  }

  function flushMoved(
    store: RootedStore,
    movedIds: readonly string[],
  ): readonly string[] | undefined {
    if (movedIds.length === 0) return undefined;
    try {
      flushMoves(store);
      return undefined;
    } catch {
      return Object.freeze([...movedIds].sort());
    }
  }

  function recordStorageFailure(
    recording: { storageFailure?: string },
    error: unknown,
  ): void {
    recording.storageFailure ??=
      error instanceof Error ? error.message : String(error);
  }

  // Accepted decision (Nathan, 19 November 2026, 13:46 AEDT; journal version 2
  // design, open point X): a transaction waits for its started effects with no
  // time limit. A record that never settles keeps the lease until it settles or
  // the process ends; runProcess ends the process at a run's deadline.
  async function runRecorded<Effect extends string>(
    store: RootedStore,
    gate: WriteGate,
    issuer: StateIssuer,
    runId: string,
    declared: readonly Effect[],
    held: TransactionHold,
    work: (transaction: EffectTransaction<Effect>) => Promise<void>,
  ) {
    const recording: Recording<Effect> = {
      ended: false,
      records: { count: 0, wake: () => {} },
      started: [],
      outcomes: new Map<Effect, RecordedEffectResult>(),
    };
    let workFailed = false;
    try {
      try {
        await work(
          recorder(
            store,
            gate,
            issuer,
            runId,
            declared,
            held.events,
            recording,
          ),
        );
      } catch {
        workFailed = true;
      }
      recording.ended = true;
      await settled(recording.records);
      const observation = finish(
        store,
        held.events,
        observationOf(declared, recording.started, recording.outcomes),
        (error) => recordStorageFailure(recording, error),
      );
      return {
        observation,
        workFailed,
        storageFailure: recording.storageFailure,
      };
    } finally {
      active.delete(runId);
      held.releaseKeyLocks();
      held.releaseLease();
    }
  }

  async function scanFlaggedStore(
    access: Locked,
    gate: WriteGate,
    keys: readonly string[] | undefined,
  ): Promise<
    | { readonly ok: false; readonly refusal: Refusal }
    | {
        readonly ok: true;
        readonly operations: readonly Operation[];
        readonly conflicting: readonly Operation[];
      }
  > {
    const upgradeProblem = await runStoreUpgrade(access, gate);
    if (upgradeProblem)
      return {
        ok: false,
        refusal: { kind: "unavailable", reason: upgradeProblem },
      };
    const store = readStore(access.store);
    if (!store.ok) return { ok: false, refusal: storeRefusal(store) };
    const conflicting = store.operations.filter(
      (operation) =>
        operation.status === "unresolved" &&
        conflicts(keys, currentKeys(operation.intent.scope)),
    );
    return { ok: true, operations: store.operations, conflicting };
  }

  function verifyTargetUnderLease(
    store: RootedStore,
    candidate: Operation,
    snapshot: DeclarationSnapshot,
  ):
    | { readonly ok: false; readonly refusal: Refusal }
    | { readonly ok: true; readonly target: Operation } {
    const id = candidate.intent.operationId;
    const fresh = readCase(store, id);
    if (typeof fresh === "string")
      return {
        ok: false,
        refusal:
          fresh === "not-found"
            ? { kind: "unresolved-case", operationId: id }
            : { kind: "unavailable", reason: `store-${fresh}` },
      };
    const eligible =
      fresh.status === "unresolved" &&
      fresh.revision === candidate.revision &&
      !fresh.recordHiddenInTornTail &&
      !fresh.closureDamaged &&
      fresh.intent.commandIdentity === snapshot.command &&
      coversDeclaredResources(snapshot.scope, fresh.intent.scope);
    return eligible
      ? { ok: true, target: fresh }
      : { ok: false, refusal: { kind: "unresolved-case", operationId: id } };
  }

  async function leaseConflictingTargets(
    access: Locked,
    owner: LockOwner,
    conflicting: readonly Operation[],
    snapshot: DeclarationSnapshot,
  ): Promise<
    | { readonly ok: false; readonly refusal: Refusal }
    | { readonly ok: true; readonly targets: readonly LeasedTarget[] }
  > {
    if (conflicting.length === 0) return { ok: true, targets: [] };
    const fsCheck = seams.qualification.localFilesystem(
      root,
      route.available ? route.route : undefined,
    );
    if (!fsCheck.allowed)
      return {
        ok: false,
        refusal: {
          kind: "unavailable",
          reason: supersedeFilesystemReason,
          detail: fsCheck.detail,
          repairAction: fsCheck.repairAction,
        },
      };
    const targets: LeasedTarget[] = [];
    for (const candidate of conflicting) {
      const id = candidate.intent.operationId;
      const leased = await acquireTargetLease(owner, access, id, () =>
        phase("closure-read"),
      );
      if (!leased.ok)
        return {
          ok: false,
          refusal:
            leased.kind === "busy"
              ? { kind: "held-lock", operationId: id }
              : { kind: "unavailable", reason: "lease-unreadable" },
        };
      const verified = verifyTargetUnderLease(
        access.store,
        candidate,
        snapshot,
      );
      if (!verified.ok) return verified;
      targets.push({ target: verified.target, release: leased.release });
    }
    return { ok: true, targets };
  }

  function supersededClosureFor(target: Operation, runId: string): Closure {
    return {
      operationId: target.intent.operationId,
      closureId: `superseded-${hex32().slice(0, 16)}`,
      disposition: "outcome-unknown",
      reason: "superseded by later run of the same command",
      evidence: [],
      authority: null,
      journalRevision: target.revision,
      qualification: supersededQualification,
      recoveryRunId: runId,
    };
  }

  async function publishOneSupersedeClosure(
    store: RootedStore,
    gate: WriteGate,
    entry: LeasedTarget,
    runId: string,
    commitLink: (link: () => boolean) => void,
  ): Promise<Refusal | undefined> {
    const id = entry.target.intent.operationId;
    try {
      const staged = stageClosure(
        gate,
        store,
        supersededClosureFor(entry.target, runId),
      );
      try {
        await phase("closure-staged");
      } catch (error) {
        discardStagedFile(store, staged);
        throw error;
      }
      const published = commitClosure(gate, store, id, staged, commitLink);
      return published === "published"
        ? undefined
        : { kind: "unresolved-case", operationId: id };
    } catch {
      return { kind: "unavailable", reason: "closure-publication" };
    } finally {
      entry.release();
    }
  }

  function settleUnusedIntent<Effect extends string>(
    store: RootedStore,
    runId: string,
    events: StorePath,
    declared: readonly Effect[],
  ): StateObservation<Effect> {
    const settled = finish(store, events, unchangedObservation(declared));
    active.delete(runId);
    return settled.transactionState === "unchanged"
      ? unchangedObservation([])
      : settled;
  }

  function runOpenForSupersede(issuer: StateIssuer, runId: string): boolean {
    try {
      return issuer.ifOpen(runId, (done) => done(true));
    } catch {
      return false;
    }
  }

  function frozenSuperseded(
    ids: readonly string[],
  ): readonly string[] | undefined {
    return ids.length > 0 ? Object.freeze([...ids].sort()) : undefined;
  }

  async function publishSupersedeClosures(
    store: RootedStore,
    gate: WriteGate,
    issuer: StateIssuer,
    runId: string,
    targets: readonly LeasedTarget[],
  ): Promise<
    | {
        readonly ok: false;
        readonly refusal: Refusal;
        readonly superseded?: readonly string[];
      }
    | { readonly ok: true; readonly ids: readonly string[] }
  > {
    const ids: string[] = [];
    for (const entry of targets) {
      const id = entry.target.intent.operationId;
      const problem = await publishOneSupersedeClosure(
        store,
        gate,
        entry,
        runId,
        (link) => {
          issuer.superseded(runId, id, () => {
            if (!link()) return false;
            ids.push(id);
            return true;
          });
        },
      );
      if (problem) {
        const superseded = frozenSuperseded(ids);
        return superseded === undefined
          ? { ok: false, refusal: problem }
          : { ok: false, refusal: problem, superseded };
      }
      await phase("closure-published");
    }
    return { ok: true, ids };
  }

  function moveSettledIfOpen(
    access: Locked,
    gate: WriteGate,
    operations: readonly Operation[],
    refresh: boolean,
  ): readonly string[] | undefined {
    try {
      return gate((done) => {
        const refreshed = refresh ? readStore(access.store) : undefined;
        return done(
          moveSettled(
            access,
            gate,
            refreshed?.ok ? refreshed.operations : operations,
          ),
        );
      });
    } catch {
      return undefined;
    }
  }

  async function openFlaggedTransaction<Effect extends string>(
    access: Locked,
    gate: WriteGate,
    owner: LockOwner,
    issuer: StateIssuer,
    runId: string,
    declared: readonly Effect[],
    intent: Omit<Intent, "operationId" | "runId" | "owner">,
    operations: readonly Operation[],
    targets: readonly LeasedTarget[],
  ): Promise<
    | OpenRefusal<Effect>
    | {
        readonly ok: true;
        readonly operationId: string;
        readonly events: StorePath;
        readonly superseded: readonly string[] | undefined;
        readonly movedUnconfirmed?: readonly string[];
      }
  > {
    if (!runOpenForSupersede(issuer, runId))
      return {
        ok: false,
        refusal: { kind: "unavailable", reason: "closure-publication" },
      };
    const opened = await begin(access, gate, runId, intent, true).catch(
      () => undefined,
    );
    if (!opened)
      return {
        ok: false,
        refusal: { kind: "unavailable", reason: "store-publication" },
      };
    owner.holdRunLease(opened.releaseLease);
    let closed: Awaited<ReturnType<typeof publishSupersedeClosures>>;
    try {
      closed = await publishSupersedeClosures(
        access.store,
        gate,
        issuer,
        runId,
        targets,
      );
    } catch (error) {
      settleUnusedIntent(access.store, runId, opened.events, declared);
      throw error;
    }
    if (!closed.ok)
      return {
        ...closed,
        settled: settleUnusedIntent(
          access.store,
          runId,
          opened.events,
          declared,
        ),
      };
    const movedUnconfirmed = moveSettledIfOpen(
      access,
      gate,
      operations,
      closed.ids.length > 0,
    );
    owner.releaseAdmission();
    return {
      ok: true,
      operationId: opened.operationId,
      events: opened.events,
      superseded: frozenSuperseded(closed.ids),
      ...(movedUnconfirmed === undefined ? {} : { movedUnconfirmed }),
    };
  }

  async function openUnflagged(
    access: Locked,
    gate: WriteGate,
    issuer: StateIssuer,
    runId: string,
    declared: readonly string[],
    declaration: Declaration,
    scope: CanonicalScope,
    admitted: Extract<Awaited<ReturnType<typeof coordinate>>, { ok: true }>,
  ): Promise<
    | { readonly ok: false; readonly refusal: Refusal }
    | {
        readonly ok: true;
        readonly opened: NonNullable<Awaited<ReturnType<typeof open>>>;
      }
  > {
    const approval = await consumeApprovalUnflagged(
      issuer,
      runId,
      declaration,
      scope,
      admitted.isActive,
    );
    if (approval !== null && approval.kind !== "preview")
      return { ok: false, refusal: approval };
    const commandIdentity = declaration.command;
    const revisions = parseRevisions({ ...declaration.revisions });
    const parsedApproval = parseApproval(approval);
    if (revisions === undefined || parsedApproval === undefined)
      return {
        ok: false,
        refusal: { kind: "unavailable", reason: "declaration" },
      };
    const opened = await open(
      access,
      gate,
      runId,
      {
        commandIdentity,
        effects: [...new Set<string>(declared)].sort(),
        scope,
        revisions,
        facts: declaration.facts ?? null,
        approval: parsedApproval,
        closes: null,
        coordination: admitted.order,
      },
      admitted,
    );
    if (!opened)
      return {
        ok: false,
        refusal: { kind: "unavailable", reason: "store-publication" },
      };
    return { ok: true, opened };
  }

  async function transactUnflagged<Effect extends string>(
    access: Locked,
    issuer: StateIssuer,
    runId: string,
    declared: readonly Effect[],
    work: (transaction: EffectTransaction<Effect>) => Promise<void>,
    slot: Extract<Slot, { kind: "transaction" }>,
    refuse: (refusal: Refusal) => TransactionProof<Effect>,
  ): Promise<TransactionProof<Effect>> {
    const gate = unflaggedWriteGate();
    const declaration = slot.declaration;
    if (
      declared.length === 0 ||
      declaration.command.length === 0 ||
      scopeDeclarationProblem(declaration.scope) !== undefined
    )
      return refuse({ kind: "unavailable", reason: "declaration" });
    const scope: CanonicalScope = canonicalise(declaration.scope);
    const keys = scope.unknown ? undefined : scope.keys;
    const admitted = await coordinate(access, gate, keys, keys ?? [], {
      liveOnly: false,
    });
    if (!admitted.ok) return refuse(admitted.refusal);
    let handedOff = false;
    try {
      const prepared = await openUnflagged(
        access,
        gate,
        issuer,
        runId,
        declared,
        declaration,
        scope,
        admitted,
      );
      if (!prepared.ok) return refuse(prepared.refusal);
      const { opened } = prepared;
      slot.operationId = opened.operationId;
      handedOff = true;
      const { observation, workFailed, storageFailure } = await runRecorded(
        access.store,
        gate,
        issuer,
        runId,
        declared,
        {
          events: opened.events,
          releaseKeyLocks: admitted.release,
          releaseLease: opened.releaseLease,
        },
        work,
      );
      slot.outcome = {
        kind: "ran",
        operationId: opened.operationId,
        workFailed,
        ...(storageFailure === undefined ? {} : { storageFailure }),
        ...(opened.movedUnconfirmed === undefined
          ? {}
          : { movedUnconfirmed: opened.movedUnconfirmed }),
      };
      return issuer.transactionProof(runId, observation);
    } finally {
      if (!handedOff) admitted.release();
    }
  }

  async function admitAndOpenFlagged<Effect extends string>(
    access: Locked,
    gate: WriteGate,
    owner: LockOwner,
    issuer: StateIssuer,
    runId: string,
    declared: readonly Effect[],
    snapshot: DeclarationSnapshot,
  ): Promise<
    | OpenRefusal<Effect>
    | {
        readonly ok: true;
        readonly operationId: string;
        readonly events: StorePath;
        readonly superseded: readonly string[] | undefined;
        readonly movedUnconfirmed?: readonly string[];
      }
  > {
    const keys = snapshot.scope.unknown ? undefined : snapshot.scope.keys;
    const acquired = await acquireInto(owner, access, keys ?? [], bound, () =>
      phase("admission-wait"),
    );
    if (!acquired.ok) return acquired;
    const scanned = await scanFlaggedStore(access, gate, keys);
    if (!scanned.ok) return scanned;
    const leased = await leaseConflictingTargets(
      access,
      owner,
      scanned.conflicting,
      snapshot,
    );
    if (!leased.ok) return leased;
    const approval = await consumeFlaggedApproval(
      issuer,
      runId,
      snapshot,
      owner.isActive,
    );
    if (approval !== null && approval.kind !== "preview")
      return { ok: false as const, refusal: approval };
    const intent = intentOf(snapshot, declared, approval, acquired.order);
    return openFlaggedTransaction(
      access,
      gate,
      owner,
      issuer,
      runId,
      declared,
      intent,
      scanned.operations,
      leased.targets,
    );
  }

  async function transactFlagged<Effect extends string>(
    access: Locked,
    issuer: StateIssuer,
    runId: string,
    commandIdentity: string,
    declared: readonly Effect[],
    work: (transaction: EffectTransaction<Effect>) => Promise<void>,
    slot: Extract<Slot, { kind: "transaction" }>,
    refuse: (
      refusal: Refusal,
      superseded?: readonly string[],
      settled?: StateObservation<Effect>,
    ) => TransactionProof<Effect>,
  ): Promise<TransactionProof<Effect>> {
    if (declared.length === 0 || commandIdentity.length === 0)
      return refuse({ kind: "unavailable", reason: "declaration" });
    const snapshot = readFlaggedDeclaration(slot.declaration, commandIdentity);
    if (!snapshot)
      return refuse({ kind: "unavailable", reason: "declaration" });
    const gate = openRunWriteGate(issuer.ifOpen, runId);
    const owner = createLockOwner();
    try {
      const opened = await admitAndOpenFlagged(
        access,
        gate,
        owner,
        issuer,
        runId,
        declared,
        snapshot,
      );
      if (!opened.ok)
        return refuse(opened.refusal, opened.superseded, opened.settled);
      if (!runOpenForSupersede(issuer, runId))
        return refuse(
          { kind: "unavailable", reason: "closure-publication" },
          opened.superseded,
          settleUnusedIntent(access.store, runId, opened.events, declared),
        );
      slot.operationId = opened.operationId;
      if (opened.superseded !== undefined) slot.superseded = opened.superseded;
      const transferred = owner.transferToRun();
      const { observation, workFailed, storageFailure } = await runRecorded(
        access.store,
        gate,
        issuer,
        runId,
        declared,
        { events: opened.events, ...transferred },
        work,
      );
      slot.outcome = {
        kind: "ran",
        operationId: opened.operationId,
        workFailed,
        ...(opened.superseded === undefined
          ? {}
          : { superseded: opened.superseded }),
        ...(storageFailure === undefined ? {} : { storageFailure }),
        ...(opened.movedUnconfirmed === undefined
          ? {}
          : { movedUnconfirmed: opened.movedUnconfirmed }),
      };
      return issuer.transactionProof(runId, observation);
    } finally {
      owner.releaseAll();
    }
  }

  async function transact<Effect extends string>(
    access: Locked,
    issuer: StateIssuer,
    runId: string,
    commandIdentity: string,
    declared: readonly Effect[],
    work: (transaction: EffectTransaction<Effect>) => Promise<void>,
    slot: Extract<Slot, { kind: "transaction" }>,
    refuse: (
      refusal: Refusal,
      superseded?: readonly string[],
      settled?: StateObservation<Effect>,
    ) => TransactionProof<Effect>,
  ): Promise<TransactionProof<Effect>> {
    if (isFlaggedDeclaration(slot.declaration))
      return transactFlagged(
        access,
        issuer,
        runId,
        commandIdentity,
        declared,
        work,
        slot,
        refuse,
      );
    return transactUnflagged(
      access,
      issuer,
      runId,
      declared,
      work,
      slot,
      refuse,
    );
  }

  function finish<Effect extends string>(
    store: RootedStore,
    events: StorePath,
    observation: StateObservation<Effect>,
    onStorageFailure?: (error: unknown) => void,
  ): StateObservation<Effect> {
    const effects = observation.effects;
    try {
      if (observation.transactionState === "completed")
        appendSettlingEvent(store, events, "completion", {
          completed: [...effects.completed],
        });
      else if (observation.transactionState === "unchanged")
        appendSettlingEvent(store, events, "not-applied", {
          remaining: [...effects.remaining],
        });
      else
        appendSettlingEvent(store, events, "outcome", {
          transactionState: observation.transactionState,
          completed: [...effects.completed],
          remaining: [...effects.remaining],
          uncertain: [...effects.uncertain],
        });
    } catch (error) {
      onStorageFailure?.(error);
      if (
        observation.transactionState === "completed" ||
        observation.transactionState === "unchanged"
      )
        return {
          transactionState: "unknown",
          effects: { ...effects, inventoryComplete: false },
        };
    }
    return observation;
  }

  function ensureRecordable<Effect extends string>(
    declared: readonly Effect[],
    started: readonly Effect[],
    outcomes: ReadonlyMap<Effect, RecordedEffectResult>,
    effect: Effect,
  ): void {
    if (!declared.includes(effect) || started.includes(effect))
      throw new Error("Undeclared or already recorded effect.");
    if (outcomes.has(effect))
      throw new Error(
        "Effect was already marked not needed. Repair: record an effect only when it was not marked not needed.",
      );
  }

  function recorder<Effect extends string>(
    store: RootedStore,
    gate: WriteGate,
    issuer: StateIssuer,
    runId: string,
    declared: readonly Effect[],
    events: StorePath,
    recording: Recording<Effect>,
  ): EffectTransaction<Effect> {
    const { started, outcomes } = recording;
    const unguarded: EffectTransaction<Effect> = {
      async record<T>(
        effect: Effect,
        operation: (capability: RecordedEffect<Effect>) => Promise<T>,
        readBack: (result: T) => Promise<boolean>,
      ): Promise<T> {
        ensureRecordable(declared, started, outcomes, effect);
        try {
          appendStartedEvent(gate, store, events, "effect-started", { effect });
        } catch (error) {
          recordStorageFailure(recording, error);
          throw error;
        }
        started.push(effect);
        const lifetime: {
          state: "active" | "closing";
          readonly starts: InFlight;
        } = { state: "active", starts: { count: 0, wake: () => {} } };
        const admitStart = <R>(
          startRun: string,
          startEffect: Effect,
          start: () => Promise<R>,
        ): Promise<R> => {
          if (recording.ended)
            return Promise.reject(endedRefusal("admitStart"));
          if (
            startRun !== runId ||
            startEffect !== effect ||
            lifetime.state !== "active"
          )
            return Promise.reject(
              new Error("The recorded effect is not active for this run."),
            );
          try {
            appendDelegateStart(
              gate,
              store,
              events,
              effect,
              seams.qualification.bootIdentity(),
            );
          } catch (error) {
            recordStorageFailure(recording, error);
            return Promise.reject(
              error instanceof Error
                ? error
                : new Error("delegate record failed"),
            );
          }
          let pending: Promise<R>;
          try {
            pending = start();
          } catch (error) {
            pending = Promise.reject(
              error instanceof Error ? error : new Error("start failed"),
            );
          }
          const recorded = pending.then((value) => {
            const notStarted = parseNotStartedResult(value);
            if (notStarted !== undefined) {
              try {
                appendSettlingEvent(store, events, "delegate-not-started", {
                  effect,
                  program: notStarted.program,
                  code: notStarted.code,
                });
              } catch (storageError) {
                recordStorageFailure(recording, storageError);
              }
            }
            return value;
          });
          return tracked(lifetime.starts, recorded);
        };
        const capability = issuer.recordedEffect(runId, effect, admitStart);
        let result: T;
        try {
          result = await operation(capability);
        } catch (error) {
          lifetime.state = "closing";
          await settled(lifetime.starts);
          try {
            appendSettlingEvent(store, events, "effect-unconfirmed", {
              effect,
              reason: "operation-failed",
            });
          } catch (storageError) {
            recordStorageFailure(recording, storageError);
          }
          throw error;
        }
        lifetime.state = "closing";
        await settled(lifetime.starts);
        let present = false;
        let reason = "read-back-false";
        try {
          present = (await readBack(result)) === true;
        } catch {
          reason = "read-back-failed";
        }
        if (present) {
          outcomes.set(effect, { kind: "completed" });
          try {
            appendSettlingEvent(store, events, "effect-confirmed", { effect });
          } catch (storageError) {
            recordStorageFailure(recording, storageError);
          }
        } else {
          try {
            appendSettlingEvent(store, events, "effect-unconfirmed", {
              effect,
              reason,
            });
          } catch (storageError) {
            recordStorageFailure(recording, storageError);
          }
        }
        return result;
      },
      notNeeded(input: {
        readonly effect: Effect;
        readonly reason: string;
      }): Promise<void> {
        const rawInput: unknown = input;
        if (typeof rawInput !== "object" || rawInput === null)
          return Promise.reject(
            new Error(
              `Invalid not-needed reason. Repair: pass an object with a declared effect and a non-empty reason of at most ${String(notNeededReasonLimit)} characters.`,
            ),
          );
        const { effect, reason } = input;
        const parsedReason = parseNotNeededReason(reason);
        if (parsedReason === undefined)
          return Promise.reject(
            new Error(
              `Invalid not-needed reason. Repair: pass a non-empty reason of at most ${String(notNeededReasonLimit)} characters with no control or format characters.`,
            ),
          );
        if (!declared.includes(effect))
          return Promise.reject(
            new Error(
              "Undeclared effect. Repair: pass an effect declared on this command.",
            ),
          );
        if (started.includes(effect))
          return Promise.reject(
            new Error(
              "Effect was already started, so it cannot be marked not needed. Repair: call notNeeded only before recording the effect.",
            ),
          );
        if (outcomes.has(effect))
          return Promise.reject(
            new Error(
              "Effect was already marked not needed. Repair: mark each declared effect not needed at most once.",
            ),
          );
        try {
          appendStartedEvent(gate, store, events, "effect-not-needed", {
            effect,
            reason: parsedReason,
          });
        } catch (error) {
          recordStorageFailure(recording, error);
          return Promise.reject(
            error instanceof Error ? error : new Error(String(error)),
          );
        }
        outcomes.set(effect, { kind: "not-needed", reason: parsedReason });
        return Promise.resolve();
      },
    };
    return {
      record(effect, operation, readBack) {
        if (recording.ended) return Promise.reject(endedRefusal("record"));
        return tracked(
          recording.records,
          unguarded.record(effect, operation, readBack),
        );
      },
      notNeeded(input) {
        if (recording.ended) return Promise.reject(endedRefusal("notNeeded"));
        return tracked(recording.records, unguarded.notNeeded(input));
      },
    };
  }

  function scopeTargetMissingEvidence(
    target: Operation,
  ):
    | readonly { readonly effect: string; readonly observation: string }[]
    | undefined {
    if (target.status !== "unresolved" || target.closureDamaged)
      return undefined;
    if (
      stoppedOwnerProblem(target, seams.qualification.bootIdentity()) !==
      undefined
    )
      return undefined;
    const targets = filesystemRootTargets(target.intent.scope);
    if (targets === undefined) return undefined;
    if (
      !seams.qualification.localFilesystem(
        root,
        route.available ? route.route : undefined,
      ).allowed
    )
      return undefined;
    const evidence: {
      readonly effect: string;
      readonly observation: string;
    }[] = [];
    for (const entry of targets) {
      if (inspectHostPath(entry.path).kind !== "missing") return undefined;
      evidence.push({
        effect: `scope:${entry.resource}`,
        observation: `absent:${entry.path}`,
      });
    }
    return evidence;
  }

  async function closureDecision(
    store: RootedStore,
    target: Operation,
    request: CloseRequest<string>,
    runId: string,
  ): Promise<CloseResultBody | Closure> {
    if (request.disposition === "outcome-unknown") {
      const missingEvidence = scopeTargetMissingEvidence(target);
      if (missingEvidence !== undefined)
        return {
          operationId: target.intent.operationId,
          closureId: request.closureId,
          disposition: "outcome-unknown",
          reason: request.reason,
          evidence: missingEvidence,
          authority: null,
          journalRevision: target.revision,
          qualification: scopeTargetMissingQualification,
          recoveryRunId: runId,
        };
    }
    const match = rowMatch();
    if (!match.matched)
      return {
        kind: "unavailable",
        reason: "stopped-owner-proof-unqualified",
        detail: match.detail,
      };
    const reason = stoppedOwnerProblem(target, match.bootIdentity);
    if (reason) return { kind: "unavailable", reason };
    if (request.disposition === "outcome-unknown")
      return { kind: "unavailable", reason: "human-closure-unqualified" };
    const classes = await classify(target, observers, store);
    const wanted: RecoveryClass =
      request.disposition === "completed" ? "completed" : "remaining";
    const values = Object.values(classes);
    if (
      values.some((value) => value !== wanted && value !== "not-needed") ||
      (wanted === "completed" && !values.includes("completed"))
    )
      return { kind: "evidence-insufficient", classes };
    return {
      operationId: target.intent.operationId,
      closureId: request.closureId,
      disposition: request.disposition,
      reason: request.reason,
      evidence: target.intent.effects.map((name) => ({
        effect: name,
        observation:
          classes[name] === "completed"
            ? "present"
            : classes[name] === "not-needed"
              ? "not-needed"
              : "excluded-or-never-started",
      })),
      authority: null,
      journalRevision: target.revision,
      qualification: match.label,
      recoveryRunId: runId,
    };
  }

  async function scanClosureStore(
    access: Locked,
    gate: WriteGate,
    targetKeys: readonly string[] | undefined,
    id: string,
  ): Promise<
    | { readonly ok: false; readonly stop: CloseResultBody }
    | { readonly ok: true; readonly operations: readonly Operation[] }
  > {
    const upgradeProblem = await runStoreUpgrade(access, gate);
    if (upgradeProblem)
      return {
        ok: false,
        stop: { kind: "unavailable", reason: upgradeProblem },
      };
    const store = readStore(access.store);
    if (!store.ok) return { ok: false, stop: storeRefusal(store) };
    const refusal = blocking(access, store.operations, targetKeys, {
      liveOnly: true,
      except: id,
    });
    return refusal
      ? { ok: false, stop: refusal }
      : { ok: true, operations: store.operations };
  }

  async function leaseClosureTarget(
    access: Locked,
    owner: LockOwner,
    request: CloseRequest<string>,
    operations: readonly Operation[],
  ): Promise<
    | { readonly ok: false; readonly stop: CloseResultBody }
    | { readonly ok: true; readonly target: Operation }
  > {
    const id = request.operationId;
    const found = operations.find(
      (operation) => operation.intent.operationId === id,
    );
    if (!found) {
      const moved = caseRead(access, request);
      return { ok: false, stop: moved.ok ? { kind: "not-found" } : moved.stop };
    }
    const leased = await acquireTargetLease(owner, access, id, () =>
      phase("closure-read"),
    );
    if (!leased.ok)
      return {
        ok: false,
        stop:
          leased.kind === "busy"
            ? { kind: "owner-live" }
            : { kind: "unavailable", reason: "lease-unreadable" },
      };
    return caseRead(access, request);
  }

  async function admitClosure(
    access: Locked,
    gate: WriteGate,
    owner: LockOwner,
    request: CloseRequest<string>,
    targetKeys: readonly string[] | undefined,
  ): Promise<
    | { readonly ok: false; readonly stop: CloseResultBody }
    | {
        readonly ok: true;
        readonly order: readonly string[];
        readonly operations: readonly Operation[];
        readonly target: Operation;
      }
  > {
    const id = request.operationId;
    const acquired = await acquireInto(
      owner,
      access,
      [...(targetKeys ?? []), `case:${id}`],
      bound,
      () => phase("admission-wait"),
    );
    if (!acquired.ok)
      return {
        ok: false,
        stop:
          acquired.refusal.kind === "held-lock" &&
          acquired.refusal.operationId === id
            ? { kind: "owner-live" }
            : acquired.refusal,
      };
    const scanned = await scanClosureStore(access, gate, targetKeys, id);
    if (!scanned.ok) return scanned;
    const read = await leaseClosureTarget(
      access,
      owner,
      request,
      scanned.operations,
    );
    if (!read.ok) return read;
    return {
      ok: true,
      order: acquired.order,
      operations: scanned.operations,
      target: read.target,
    };
  }

  function closureIntentOf(
    request: CloseRequest<string>,
    effect: string,
    target: Operation,
    targetKeys: readonly string[] | undefined,
    order: readonly string[],
  ): Omit<Intent, "operationId" | "runId" | "owner"> {
    const closes = target.intent.operationId;
    const caseKey = `case:${closes}`;
    return {
      commandIdentity: request.command,
      effects: [effect],
      scope: {
        resources: [
          { resource: caseKey, key: caseKey, keys: [`key:${caseKey}`] },
        ],
        invariants: [],
        unknown: false,
        keys: [...new Set([...(targetKeys ?? []), `key:${caseKey}`])].sort(),
      },
      revisions: { [caseKey]: target.revision },
      facts: { closes, closureId: request.closureId },
      approval: null,
      closes,
      coordination: order,
    };
  }

  async function runClosingRecord<Effect extends string>(
    store: RootedStore,
    gate: WriteGate,
    owner: LockOwner,
    issuer: StateIssuer,
    runId: string,
    declared: readonly Effect[],
    effect: Effect,
    decision: Closure,
    opened: NonNullable<Awaited<ReturnType<typeof open>>>,
    slot: Extract<Slot, { kind: "close" }>,
  ): Promise<TransactionProof<Effect>> {
    owner.holdRunLease(opened.releaseLease);
    const { observation, storageFailure } = await runRecorded(
      store,
      gate,
      issuer,
      runId,
      declared,
      { events: opened.events, ...owner.transferToRun() },
      (transaction) =>
        transaction
          .record(
            effect,
            async () => {
              const staged = stageClosure(gate, store, decision);
              try {
                await phase("closure-staged");
              } catch (error) {
                discardStagedFile(store, staged);
                throw error;
              }
              const published = commitClosure(
                gate,
                store,
                decision.operationId,
                staged,
              );
              await phase("closure-published");
              return published;
            },
            () => Promise.resolve(closureMatches(store, decision, runId)),
          )
          .then(() => undefined),
    );
    const extras = {
      ...(storageFailure === undefined ? {} : { storageFailure }),
      ...(opened.movedUnconfirmed === undefined
        ? {}
        : { movedUnconfirmed: opened.movedUnconfirmed }),
    };
    slot.outcome =
      observation.transactionState === "completed"
        ? {
            kind: "closed",
            closure: decision,
            recoveryOperationId: opened.operationId,
            ...extras,
          }
        : {
            kind: "recovery-failed",
            recoveryOperationId: opened.operationId,
            ...extras,
          };
    return issuer.transactionProof(runId, observation);
  }

  async function closeCase<Effect extends string>(
    access: Locked,
    issuer: StateIssuer,
    runId: string,
    declared: readonly Effect[],
    slot: Extract<Slot, { kind: "close" }>,
  ): Promise<TransactionProof<Effect>> {
    const gate = unflaggedWriteGate();
    const request = slot.request;
    const stop = (outcome: CloseResultBody) => {
      slot.outcome = outcome;
      return issuer.transactionProof(runId, unchangedObservation<Effect>([]));
    };
    const effect = declared.find((entry) => entry === request.effect);
    const problem = closeRequestProblem(request, effect);
    if (problem || !effect)
      return stop(problem ?? { kind: "unavailable", reason: "declaration" });
    const first = caseRead(access, request);
    if (!first.ok) return stop(first.stop);
    const targetKeys = currentKeys(first.target.intent.scope);
    const owner = createLockOwner();
    try {
      const admitted = await admitClosure(
        access,
        gate,
        owner,
        request,
        targetKeys,
      );
      if (!admitted.ok) return stop(admitted.stop);
      const decision = await closureDecision(
        access.store,
        admitted.target,
        request,
        runId,
      );
      if (!("closureId" in decision)) return stop(decision);
      const intent = closureIntentOf(
        request,
        effect,
        admitted.target,
        targetKeys,
        admitted.order,
      );
      const opened = await open(access, gate, runId, intent, {
        releaseAdmission: owner.releaseAdmission,
        operations: admitted.operations,
      });
      if (!opened)
        return stop({ kind: "unavailable", reason: "store-publication" });
      return await runClosingRecord(
        access.store,
        gate,
        owner,
        issuer,
        runId,
        declared,
        effect,
        decision,
        opened,
        slot,
      );
    } finally {
      owner.releaseAll();
    }
  }

  async function transaction<Effect extends string>(
    capability: StateCapability<Effect>,
    declaration: Declaration,
    work: (
      transaction: EffectTransaction<Effect>,
      published: PublishedOperation,
    ) => Promise<void>,
  ): Promise<TransactionResult<Effect>> {
    const slot: Extract<Slot, { kind: "transaction" }> = {
      kind: "transaction",
      declaration,
    };
    const marker = (inner: EffectTransaction<Effect>) =>
      slot.operationId === undefined
        ? Promise.reject(
            new Error(
              "Work runs only after the state add-on publishes its operation.",
            ),
          )
        : work(
            inner,
            Object.freeze({
              operationId: slot.operationId,
              ...(slot.superseded === undefined
                ? {}
                : { superseded: slot.superseded }),
            }),
          );
    slots.set(marker, slot);
    const proof = await capability.transaction(marker);
    const outcome = slot.outcome;
    if (!outcome) throw new Error("The transaction did not report a result.");
    return { ...outcome, proof };
  }

  async function close<Effect extends string>(
    capability: StateCapability<Effect>,
    request: CloseRequest<Effect>,
  ): Promise<CloseResult<Effect>> {
    const marker = () => Promise.resolve();
    const slot: Slot = { kind: "close", request: closeRequestCopy(request) };
    slots.set(marker, slot);
    const proof = await capability.transaction(marker);
    const outcome = slot.outcome;
    if (!outcome) throw new Error("The closure did not report a result.");
    return { ...outcome, proof };
  }

  function openStoreForRead():
    | { readonly ok: true; readonly store: RootedStore }
    | {
        readonly ok: false;
        readonly reason: "missing" | "corrupt" | "unreadable";
      } {
    try {
      const opened = openRootedStore(root);
      if (opened.kind === "missing") return { ok: false, reason: "missing" };
      if (opened.kind === "refused") return { ok: false, reason: "corrupt" };
      return { ok: true, store: opened.store };
    } catch {
      return { ok: false, reason: "unreadable" };
    }
  }

  function report(): ReportResult {
    const opened = openStoreForRead();
    if (!opened.ok) return opened;
    const store = readStore(opened.store);
    if (!store.ok) return store;
    return {
      ok: true,
      unfinished: store.operations
        .filter((operation) => operation.status === "unresolved")
        .map((operation) => {
          const notNeeded = notNeededMarksOf(operation.events);
          const notStarted = notStartedProgramsOf(operation.events);
          const skipped = new Set(notNeeded.map((mark) => mark.effect));
          return {
            operationId: operation.intent.operationId,
            commandIdentity: operation.intent.commandIdentity,
            runId: operation.intent.runId,
            effects: operation.intent.effects.filter(
              (effect) => !skipped.has(effect),
            ),
            notNeeded,
            ...(notStarted.length === 0 ? {} : { notStarted }),
          };
        }),
    };
  }

  async function history(operationId: string): Promise<HistoryResult> {
    if (!operationPattern.test(operationId))
      return { ok: false, reason: "not-found" };
    const opened = openStoreForRead();
    if (!opened.ok) return opened;
    const problem = storeProblem(opened.store);
    if (problem) return { ok: false, reason: problem };
    const operation = readCase(opened.store, operationId);
    if (typeof operation === "string") return { ok: false, reason: operation };
    const intent = operation.intent;
    const facts = copyJson(intent.facts);
    if (!facts.ok) return { ok: false, reason: "corrupt" };
    const closure = operation.closure;
    return {
      ok: true,
      history: {
        operationId,
        commandIdentity: intent.commandIdentity,
        runId: intent.runId,
        effects: [...intent.effects],
        status: operation.status,
        scope: {
          resources: intent.scope.resources.map((item) => {
            const mark =
              item.filesystemRoot === true
                ? { filesystemRoot: true as const }
                : {};
            return item.path !== undefined
              ? {
                  resource: item.resource,
                  path: item.path,
                  ...mark,
                  keys: [...item.keys],
                }
              : {
                  resource: item.resource,
                  key: item.key,
                  ...mark,
                  keys: [...item.keys],
                };
          }),
          invariants: [...intent.scope.invariants],
          unknown: intent.scope.unknown,
        },
        revisions: { ...intent.revisions },
        facts: facts.value,
        approvalReference: intent.approval?.reference ?? null,
        closes: intent.closes,
        journal: {
          revision: operation.revision,
          events: operation.events.map(historyEventOf),
          tornTail: operation.tornTail,
        },
        observed: await classify(operation, observers, opened.store),
        closure: closure
          ? {
              closureId: closure.closureId,
              disposition: closure.disposition,
              reason: closure.reason,
              journalRevision: closure.journalRevision,
              qualification: closure.qualification,
              evidence: closure.evidence.map((item) => ({ ...item })),
            }
          : null,
        closureDamaged: operation.closureDamaged,
        scopeTargetMissing: scopeTargetMissingEvidence(operation) !== undefined,
      },
    };
  }

  function emergencyRecord(facts: EmergencyFacts): void {
    const run = active.get(facts.runId);
    if (!run || run.emergencyWritten) return;
    run.emergencyWritten = true;
    try {
      appendSettlingEvent(run.store, run.events, "emergency", {
        phase: facts.phase,
      });
    } catch {
      return;
    }
  }

  function capabilities(): CapabilityReport {
    const match = rowMatch();
    const coordination = route.available ? "available" : "unavailable";
    const stopped =
      coordination === "unavailable" || !match.matched
        ? "unavailable"
        : seams.qualification.source === "fixture"
          ? "fixture-only"
          : "available";
    return {
      qualification: match.matched ? match.label : "unqualified",
      coordination,
      coordinationRoute: route.available
        ? route.basis
        : `${route.reason}: ${route.detail}`,
      stoppedOwnerProof: stopped,
      automaticReclaim: "unavailable",
      humanAssistedTakeover: "unavailable",
      humanOutcomeUnknownClosure: "unavailable",
      reasons: [
        ...(route.available
          ? []
          : [`Coordination unavailable (${route.reason}): ${route.detail}.`]),
        ...(stopped === "fixture-only"
          ? [
              "The stopped-owner condition is enabled only by a labelled test fixture; it never enables production closure.",
            ]
          : []),
        ...(stopped === "unavailable"
          ? [
              "No reviewed capability qualification row for the stopped-owner condition (REC-7b).",
              ...(match.matched ? [] : [`${match.detail}.`]),
            ]
          : []),
        "Reclaim grants coordination only and has no separate step (REC-7).",
        "Human-assisted takeover needs a reviewed row and a qualified authority source (REC-7a).",
        "Human outcome-unknown closure needs a qualified authority source (REC-5).",
      ],
    };
  }

  return Object.freeze({
    descriptor,
    emergencyRecord,
    transaction,
    close,
    report,
    history,
    capabilities,
  });
}

function tracked<R>(inFlight: InFlight, pending: Promise<R>): Promise<R> {
  inFlight.count += 1;
  return pending.finally(() => {
    inFlight.count -= 1;
    if (inFlight.count === 0) inFlight.wake();
  });
}

function settled(inFlight: InFlight): Promise<void> {
  if (inFlight.count === 0) return Promise.resolve();
  return new Promise((resolve) => {
    inFlight.wake = resolve;
  });
}
