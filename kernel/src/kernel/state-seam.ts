import { AsyncLocalStorage } from "node:async_hooks";
import type { CommandStep, StateEffects, TransactionState } from "./types.ts";
import { text } from "./validation/primitives.ts";
import {
  effects as validEffects,
  transactionEffects,
} from "./validation/result.ts";
const ifNoResultStep = Symbol("state.ifNoResult");
const recordedEffect = Symbol("state.recordedEffect");
const transactionProof = Symbol("state.transactionProof");
const exclusiveScope = Symbol("state.exclusiveScope");
const openWrite = Symbol("state.openWrite");
const openWrites = new WeakSet<object>();
export type OpenWrite<T> = {
  readonly [openWrite]: true;
  readonly value: T;
};
function finishOpenWrite<V>(value: V): OpenWrite<V> {
  const receipt = Object.freeze({ [openWrite]: true as const, value });
  openWrites.add(receipt);
  return receipt;
}
export type IfNoResult<Identity extends string = string> = {
  readonly [ifNoResultStep]: true;
  readonly step: CommandStep<Identity>;
};
export type RecordedEffect<Effect extends string = string> = {
  readonly [recordedEffect]: true;
  readonly runId: string;
  readonly effect: Effect;
  readonly admitStart: <T>(
    runId: string,
    effect: Effect,
    start: () => Promise<T>,
  ) => Promise<T>;
};
export type StateObservation<Effect extends string = string> = {
  [State in TransactionState]: {
    readonly transactionState: State;
    readonly effects: StateEffects<State, "failed"> & {
      readonly completed: readonly Effect[];
      readonly remaining: readonly Effect[];
      readonly uncertain: readonly Effect[];
    };
  };
}[TransactionState];
export type TransactionProof<Effect extends string = string> =
  StateObservation<Effect> & {
    readonly [transactionProof]: true;
    readonly runId: string;
  };
export type ExclusiveScope = {
  readonly [exclusiveScope]: true;
  readonly runId: string;
  readonly scope: string;
  readonly isActive: () => boolean;
};
export type StateIssuer = {
  readonly ifNoResult: <Identity extends string>(
    step: CommandStep<Identity>,
  ) => IfNoResult<Identity>;
  readonly recordedEffect: <Effect extends string>(
    runId: string,
    effect: Effect,
    admitStart: RecordedEffect<Effect>["admitStart"],
  ) => RecordedEffect<Effect>;
  readonly transactionProof: <Effect extends string>(
    runId: string,
    observation: StateObservation<Effect>,
  ) => TransactionProof<Effect>;
  readonly exclusiveScope: (
    runId: string,
    scope: string,
    isActive: () => boolean,
  ) => ExclusiveScope;
  readonly superseded: (
    runId: string,
    operationId: string,
    commit?: () => boolean,
  ) => void;
  readonly ifOpen: <T>(
    runId: string,
    commit: (done: <V>(value: V) => OpenWrite<V>) => OpenWrite<T>,
  ) => T;
};
const routes = new WeakSet<object>();
type AttachedRun = {
  transactionStarted: boolean;
  proof: TransactionProof | undefined;
  readonly superseded: Set<string>;
  closed: "returned" | "deadline" | undefined;
  revoked: boolean;
  openTransaction: Promise<void> | undefined;
};
const closedReason = {
  returned: "The state capability closed when the handler returned.",
  deadline: "The state capability closed at the deadline.",
} as const;
export function closeAtDeadline(
  runId: string,
  descriptor: StateAddonDescriptor | undefined,
): boolean | undefined {
  const run = descriptor
    ? registrations.get(descriptor)?.runs.get(runId)
    : undefined;
  const status = run ? attachedRuns.get(run) : undefined;
  if (!status) return undefined;
  status.closed ??= "deadline";
  return status.transactionStarted;
}
const attachedRuns = new WeakMap<object, AttachedRun>();
const openTransactionRuns = new Map<string, Set<object>>();

function markTransactionOpen(runId: string, run: object): void {
  let runs = openTransactionRuns.get(runId);
  if (!runs) {
    runs = new Set<object>();
    openTransactionRuns.set(runId, runs);
  }
  runs.add(run);
}

function clearTransactionOpen(runId: string, run: object): void {
  const runs = openTransactionRuns.get(runId);
  if (!runs) return;
  runs.delete(run);
  if (runs.size === 0) openTransactionRuns.delete(runId);
}

export function hasOpenTransaction(runId: string): boolean {
  return (openTransactionRuns.get(runId)?.size ?? 0) > 0;
}
type StateInstance = Readonly<Record<never, never>>;
type IssuedScope = {
  readonly runId: string;
  readonly stateInstance: StateInstance;
  readonly run: object;
  readonly isActive: () => boolean;
};
const scopes = new WeakMap<object, IssuedScope>();
const proofs = new WeakMap<
  object,
  {
    readonly runId: string;
    readonly stateInstance: StateInstance;
    readonly run: object;
  }
>();
export function isIssuedIfNoResult(value: IfNoResult): boolean {
  return routes.has(value);
}
export function knownProof(
  value: unknown,
  runId: string,
  descriptor: StateAddonDescriptor | undefined,
): boolean {
  const proof =
    typeof value === "object" && value !== null ? proofs.get(value) : undefined;
  const registration = descriptor ? registrations.get(descriptor) : undefined;
  return (
    proof !== undefined &&
    proof.runId === runId &&
    registration?.stateInstance === proof.stateInstance &&
    registration.runs.get(runId) === proof.run &&
    attachedRuns.get(proof.run)?.revoked === false
  );
}
export function proofFreeResultAllowed(
  runId: string,
  descriptor: StateAddonDescriptor | undefined,
): boolean {
  const run = descriptor
    ? registrations.get(descriptor)?.runs.get(runId)
    : undefined;
  const attached = run ? attachedRuns.get(run) : undefined;
  return (
    !attached?.transactionStarted ||
    attached.proof?.transactionState === "unchanged"
  );
}
// Accepted decision (contract question 4 of 8): the trusted summary is any
// proof this state add-on instance issued for the run's current attachment,
// whether or not the handler returned.
export function issuedProof(
  runId: string,
  descriptor: StateAddonDescriptor | undefined,
): TransactionProof | undefined {
  const run = descriptor
    ? registrations.get(descriptor)?.runs.get(runId)
    : undefined;
  return run ? attachedRuns.get(run)?.proof : undefined;
}
export function issuedSuperseded(
  runId: string,
  descriptor: StateAddonDescriptor | undefined,
): readonly string[] | undefined {
  const run = descriptor
    ? registrations.get(descriptor)?.runs.get(runId)
    : undefined;
  const attached = run ? attachedRuns.get(run) : undefined;
  if (!attached || attached.superseded.size === 0) return undefined;
  return Object.freeze([...attached.superseded].sort());
}
// Interface: Runtime counterpart of the ExclusiveScope brand (K2): true only for the
// kernel-issued object itself, issued by `descriptor`'s state add-on instance for the
// run's current attachment, while isActive() returns true (a throw is false).
// The descriptor is required so a scope from another state add-on instance for the
// same run can never pass.
export function issuedScope(
  value: unknown,
  runId: string,
  descriptor: StateAddonDescriptor,
): boolean {
  const issued =
    typeof value === "object" && value !== null ? scopes.get(value) : undefined;
  const registration = registrations.get(descriptor);
  if (
    !issued ||
    !registration ||
    issued.runId !== runId ||
    registration.stateInstance !== issued.stateInstance ||
    registration.runs.get(runId) !== issued.run ||
    attachedRuns.get(issued.run)?.revoked !== false
  )
    return false;
  try {
    return issued.isActive() === true;
  } catch {
    return false;
  }
}
function stateIssuer(
  stateInstance: StateInstance,
  active: AsyncLocalStorage<{ readonly runId: string; readonly run: object }>,
  runs: ReadonlyMap<string, object>,
): StateIssuer {
  return Object.freeze({
    ifNoResult<Identity extends string>(
      step: CommandStep<Identity>,
    ): IfNoResult<Identity> {
      if (
        step.args.length > 16 ||
        step.args.some((arg) => /[{}\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(arg)) ||
        new TextEncoder().encode(JSON.stringify(step)).byteLength > 2048
      )
        throw new Error("Invalid ifNoResult literal step.");
      const route = Object.freeze({
        [ifNoResultStep]: true as const,
        step: Object.freeze({ ...step, args: Object.freeze([...step.args]) }),
      });
      routes.add(route);
      return route;
    },
    recordedEffect<Effect extends string>(
      runId: string,
      effect: Effect,
      admitStart: RecordedEffect<Effect>["admitStart"],
    ): RecordedEffect<Effect> {
      const execution = active.getStore();
      if (!execution || execution.runId !== runId)
        throw new Error("A recorded effect requires the active attached run.");
      const closed = attachedRuns.get(execution.run)?.closed;
      if (closed) throw new Error(closedReason[closed]);
      return Object.freeze({
        [recordedEffect]: true as const,
        runId,
        effect,
        admitStart,
      });
    },
    transactionProof<Effect extends string>(
      runId: string,
      observation: StateObservation<Effect>,
    ): TransactionProof<Effect> {
      const snapshot = structuredClone(observation);
      if (
        !validEffects(snapshot.effects) ||
        !transactionEffects(
          snapshot.transactionState,
          snapshot.effects,
          "failed",
        )
      )
        throw new Error("Invalid transaction effects.");
      const execution = active.getStore();
      if (!execution || execution.runId !== runId)
        throw new Error("Transaction proof requires the active attached run.");
      const run = execution.run;
      const attached = attachedRuns.get(run);
      if (!attached || attached.proof !== undefined)
        throw new Error("One transaction proof per attached run.");
      const proof: TransactionProof<Effect> = {
        ...snapshot,
        [transactionProof]: true,
        runId,
      };
      Object.freeze(proof.effects.completed);
      Object.freeze(proof.effects.remaining);
      Object.freeze(proof.effects.uncertain);
      Object.freeze(proof.effects);
      Object.freeze(proof);
      proofs.set(proof, { runId, stateInstance, run });
      attached.proof = proof;
      return proof;
    },
    exclusiveScope(
      runId: string,
      scope: string,
      isActive: () => boolean,
    ): ExclusiveScope {
      const run = runs.get(runId);
      if (!run) throw new Error("Exclusive scope requires the attached run.");
      const issued = Object.freeze({
        [exclusiveScope]: true as const,
        runId,
        scope,
        isActive,
      });
      scopes.set(issued, { runId, stateInstance, run, isActive });
      return issued;
    },
    superseded(
      runId: string,
      operationId: string,
      commit?: () => boolean,
    ): void {
      const execution = active.getStore();
      if (!execution || execution.runId !== runId)
        throw new Error(
          "Recording a superseded operation requires the active attached run.",
        );
      if (!text(operationId))
        throw new Error("Invalid superseded operation id.");
      const attached = attachedRuns.get(execution.run);
      if (!attached)
        throw new Error(
          "Recording a superseded operation requires the active attached run.",
        );
      if (attached.closed) throw new Error(closedReason[attached.closed]);
      if (commit === undefined) {
        attached.superseded.add(operationId);
        return;
      }
      if (commit()) attached.superseded.add(operationId);
    },
    ifOpen<T>(
      runId: string,
      commit: (done: <V>(value: V) => OpenWrite<V>) => OpenWrite<T>,
    ): T {
      const execution = active.getStore();
      if (!execution || execution.runId !== runId)
        throw new Error("A durable commit requires the active attached run.");
      const attached = attachedRuns.get(execution.run);
      if (!attached)
        throw new Error("A durable commit requires the active attached run.");
      if (attached.closed) throw new Error(closedReason[attached.closed]);
      const receipt = commit(finishOpenWrite);
      if (!openWrites.has(receipt))
        throw new Error(
          "A durable commit must return a synchronous open write.",
        );
      openWrites.delete(receipt);
      return receipt.value;
    },
  });
}

const stateAddonDescriptor = Symbol("state.addonDescriptor");
export type StateFactoryResult = {
  readonly ifNoResult: IfNoResult;
  readonly attach: <Effect extends string>(
    runId: string,
    effects: readonly Effect[],
    commandIdentity: string,
  ) => import("./capabilities.ts").StateCapability<Effect>;
};
export type StateAddonDescriptor = {
  readonly [stateAddonDescriptor]: true;
  readonly ifNoResult: IfNoResult;
};
const registrations = new WeakMap<
  StateAddonDescriptor,
  {
    readonly registration: StateFactoryResult;
    readonly stateInstance: StateInstance;
    readonly runs: Map<string, object>;
    readonly active: AsyncLocalStorage<{
      readonly runId: string;
      readonly run: object;
    }>;
  }
>();
export function createStateAddon(
  install: (issuer: StateIssuer) => StateFactoryResult,
): StateAddonDescriptor {
  const stateInstance = Object.freeze({});
  const runs = new Map<string, object>();
  const active = new AsyncLocalStorage<{
    readonly runId: string;
    readonly run: object;
  }>();
  const registration = install(stateIssuer(stateInstance, active, runs));
  if (!isIssuedIfNoResult(registration.ifNoResult))
    throw new Error(
      "The state add-on factory did not provide an issued ifNoResult step.",
    );
  const descriptor = Object.freeze({
    [stateAddonDescriptor]: true as const,
    ifNoResult: registration.ifNoResult,
  });
  registrations.set(descriptor, {
    registration,
    stateInstance,
    runs,
    active,
  });
  return descriptor;
}
export function isStateDescriptor(descriptor: StateAddonDescriptor): boolean {
  return registrations.has(descriptor);
}

export function attachedRunCount(descriptor: StateAddonDescriptor): number {
  return registrations.get(descriptor)?.runs.size ?? 0;
}

// Accepted decision (Nathan, 19 November 2026, 12:08 AEDT): the seam forgets a
// run identity when its run finishes, so a long-lived process holds only its
// live runs. A reused identity is refused only while its earlier run is live.
// A run whose transaction is still open stays live until that transaction
// ends, so no other run can take its identity meanwhile; this reading is this
// code's, not the ruling's. The in-process entry calls this; runProcess ends
// its process instead, and a direct contract.execute caller's run never
// reports that it finished. Only the attachment's own forget can remove it, so
// a refused duplicate's finish never removes the live run. An add-on whose
// attach throws forgets that attachment before the throw leaves the seam.
function forgetAttachment(
  runs: Map<string, object>,
  runId: string,
  run: object,
): void {
  const open = attachedRuns.get(run)?.openTransaction;
  if (open) {
    void open.then(() => {
      forgetAttachment(runs, runId, run);
    });
    return;
  }
  if (runs.get(runId) === run) runs.delete(runId);
}

function attachOwned<Effect extends string>(
  state: {
    readonly registration: StateFactoryResult;
    readonly runs: Map<string, object>;
  },
  runId: string,
  run: object,
  effects: readonly Effect[],
  commandIdentity: string,
): import("./capabilities.ts").StateCapability<Effect> {
  try {
    return state.registration.attach(runId, effects, commandIdentity);
  } catch (error) {
    forgetAttachment(state.runs, runId, run);
    throw error;
  }
}

function revokeIssued(run: object): void {
  const status = attachedRuns.get(run);
  if (status) status.revoked = true;
}

export function attachState<Effect extends string>(
  descriptor: StateAddonDescriptor,
  runId: string,
  effects: readonly Effect[],
  commandIdentity = "",
):
  | {
      readonly capability: import("./capabilities.ts").StateCapability<Effect>;
      readonly close: () => void;
      readonly forget: () => void;
    }
  | undefined {
  const state = registrations.get(descriptor);
  if (!state)
    throw new Error(
      "State descriptor was not created by contractFor.stateAddon.",
    );
  const live = state.runs.get(runId);
  if (live) {
    revokeIssued(live);
    return undefined;
  }
  const run = Object.freeze({});
  const status: AttachedRun = {
    transactionStarted: false,
    proof: undefined,
    superseded: new Set<string>(),
    closed: undefined,
    revoked: false,
    openTransaction: undefined,
  };
  attachedRuns.set(run, status);
  state.runs.set(runId, run);
  const attached = attachOwned(state, runId, run, effects, commandIdentity);
  const capability: import("./capabilities.ts").StateCapability<Effect> =
    Object.freeze({
      transaction(work) {
        if (status.closed)
          return Promise.reject(new Error(closedReason[status.closed]));
        if (status.transactionStarted)
          return Promise.reject(new Error("One transaction per attached run."));
        status.transactionStarted = true;
        markTransactionOpen(runId, run);
        let proving: ReturnType<typeof attached.transaction>;
        try {
          proving = state.active.run({ runId, run }, () =>
            attached.transaction(work),
          );
        } catch (error) {
          clearTransactionOpen(runId, run);
          throw error;
        }
        const ended = () => {
          status.openTransaction = undefined;
          clearTransactionOpen(runId, run);
        };
        status.openTransaction = proving.then(ended, ended);
        return proving;
      },
    });
  capabilities.set(capability, [...effects]);
  return {
    capability,
    close: () => {
      status.closed ??= "returned";
    },
    forget: () => {
      forgetAttachment(state.runs, runId, run);
    },
  };
}

const capabilities = new WeakMap<object, readonly string[]>();
export function knownCapability(
  value: unknown,
  effects: readonly string[],
): boolean {
  const registered =
    typeof value === "object" && value !== null
      ? capabilities.get(value)
      : undefined;
  return (
    registered !== undefined &&
    registered.length === effects.length &&
    registered.every((effect, index) => effect === effects[index])
  );
}
