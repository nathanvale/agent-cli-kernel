import {
  ownProperty,
  secretValues,
  snapshotSecretInput,
} from "../shared/secrets.ts";
import type { SecretInputSnapshot } from "../shared/secrets.ts";
import type { RunProcess } from "./capabilities.ts";
import { unavailableStatus } from "./fallback.ts";
import type { TrustedRun } from "./fallback.ts";
import {
  processHost,
  stopBoundMilliseconds,
  stopCode,
} from "./process-host.ts";
import type {
  AttachedAddon,
  EmergencyFacts,
  InProcessResult,
  InProcessSetup,
  ProcessExit,
  ProcessHost,
  RunAddon,
  RunControl,
  RunInProcess,
  RunSetup,
  StopSignal,
  TerminalAdapter,
} from "./process-types.ts";
import { asksMachineOutput, namedCommand } from "./routing.ts";
import { runtimeOf } from "./runtime.ts";
import type { ContractKey } from "./runtime.ts";
import type { Attach, ContractRuntime, Enter, Resolution } from "./runtime.ts";
import type { CommandResult } from "./command-result.ts";
import type { CommandDeclaration } from "./declarations.ts";
import { notInteractiveCauseOf, plainRendererOf } from "./declarations.ts";
import type { ValidatedPlain } from "./declarations.ts";
import { programStopOf } from "./program-stop.ts";
import {
  rawPassthroughFor,
  staysSilent,
  stderrOnly,
} from "./raw-passthrough.ts";
import type {
  RawPassthroughOffer,
  RawPassthroughRun,
} from "./raw-passthrough.ts";
import { hasOpenTransaction } from "./state-seam.ts";
import type { StateObservation } from "./state-seam.ts";
import {
  deadlineCause,
  incompleteEffects,
  unchangedEffects,
} from "./state-causes.ts";
import type { Effects, JsonValue, Validation } from "./types.ts";
import { addonNames, capabilityMethods } from "./validation/context.ts";
import type { CapabilityAddonName } from "./validation/context.ts";
import { record } from "./validation/primitives.ts";
import { resolveColumns } from "./validation/help.ts";
import {
  finalStatusOf,
  openTerminalStatus,
  runFailed,
  terminalStatusOf,
} from "./terminal-status.ts";
import { createRecordedHost, recordedStreamCapBytes } from "./recorded-host.ts";
import type { RecordedRun, RecordedRunOptions } from "./recorded-host.ts";
import type { FinalStatus, StatusGate } from "./terminal-status.ts";
import { createWriter } from "./writer.ts";
import type { StatusReport } from "./writer.ts";

const settleLimitMilliseconds = 300;
const cancellationMilliseconds = 500;
const flushMilliseconds = 500;

const messages = {
  USAGE_INVALID_INVOCATION:
    "The invocation is not valid for the selected command.",
  INTERNAL_PREPARATION: "The CLI could not prepare this command.",
  DOMAIN_AUTHORITY_REQUIRED: "The required authority was not confirmed.",
  DOMAIN_DEADLINE_BEFORE_START:
    "The deadline passed before the operation started. Its handler never ran.",
  deadline: "The deadline passed after the operation started.",
  programStop:
    "The deadline passed. Nothing changed, but a program this command started was not confirmed stopped.",
  help: "Help for this CLI.",
  version: "Version of this CLI.",
  discovery: "Discovery data for this CLI.",
  fullDiscovery: "Full discovery data for this CLI.",
  commandDiscovery: "Discovery data for one command.",
} as const;

type Execution =
  | {
      readonly kind: "returned";
      readonly outcome: Validation<CommandResult>;
    }
  | { readonly kind: "threw" };

// Platform: A runtime timer holds at most 2,147,483,647 ms and fires a longer delay
// after 1 ms.
const timerLimit = 2_147_483_647;
function afterDelay(
  milliseconds: number,
  fire: () => void,
  now: () => number,
): () => void {
  const due = now() + milliseconds;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const arm = (delay: number) => {
    const stepped = delay > timerLimit;
    timer = setTimeout(
      () => {
        const left = due - now();
        if (stepped && left > 0) arm(left);
        else fire();
      },
      Math.min(delay, timerLimit),
    );
  };
  arm(Math.max(0, milliseconds));
  return () => clearTimeout(timer);
}

async function within<T>(
  promise: Promise<T>,
  milliseconds: number,
  now: () => number,
): Promise<T | undefined> {
  let cancel: () => void = () => undefined;
  const expiry = new Promise<undefined>((resolve) => {
    cancel = afterDelay(milliseconds, () => resolve(undefined), now);
  });
  try {
    return await Promise.race([promise, expiry]);
  } finally {
    cancel();
  }
}

type Plan = {
  readonly name: CapabilityAddonName;
  readonly addon: RunAddon<unknown>;
};
type CommandPlan = {
  readonly command: CommandDeclaration;
  readonly addons: readonly Plan[];
};

function plansFor(
  runtime: ContractRuntime,
  setup: RunSetup,
): ReadonlyMap<string, CommandPlan> {
  const plans = new Map<string, CommandPlan>();
  for (const command of runtime.commands) {
    const addons: Plan[] = [];
    for (const name of addonNames) {
      if (command.capabilities[name] !== true) continue;
      const addon: RunAddon<unknown> | undefined = setup.addons?.[name];
      if (!addon)
        throw new Error(
          `${command.commandIdentity} declares ${name}; supply its add-on.`,
        );
      addons.push({ name, addon });
    }
    if (addons.length !== Object.keys(command.capabilities).length)
      throw new Error(`${command.commandIdentity} declares an unknown add-on.`);
    if (addons.filter((plan) => plan.addon.reportsStatus === true).length > 1)
      throw new Error(
        `${command.commandIdentity} has more than one status-reporting add-on.`,
      );
    plans.set(command.commandIdentity, { command, addons });
  }
  return plans;
}

export function runProcess(
  contract: ContractKey,
  setup: RunSetup = {},
): RunProcess {
  return runProcessOn(contract, setup, processHost);
}

type Prepared = {
  readonly runtime: ContractRuntime;
  readonly setup: RunSetup;
  readonly plans: ReadonlyMap<string, CommandPlan>;
};

function prepare(
  contract: ContractKey,
  setup: RunSetup,
  entry: "runProcess" | "runInProcess" | "runProcessRecorded",
): Prepared {
  const runtime = runtimeOf(contract);
  if (!runtime)
    throw new Error(`${entry} needs a contract built by contractFor.`);
  return { runtime, setup, plans: plansFor(runtime, setup) };
}

export function runProcessOn(
  contract: ContractKey,
  setup: RunSetup,
  host: () => ProcessHost,
): RunProcess {
  const prepared = prepare(contract, setup, "runProcess");
  return (argv) => {
    const current = host();
    return runInvocation(newRun(prepared, current, current.terminal()), argv);
  };
}

let sharedHost: ProcessHost | undefined;
function processWideHost(): ProcessHost {
  sharedHost ??= processHost();
  return sharedHost;
}

export function runInProcess(
  contract: ContractKey,
  setup: InProcessSetup = {},
): RunInProcess {
  return runInProcessOn(contract, setup, processWideHost);
}

export function runInProcessOn(
  contract: ContractKey,
  setup: InProcessSetup,
  host: () => ProcessHost,
): RunInProcess {
  const prepared = prepare(contract, setup, "runInProcess");
  const listener = setup.onCrash;
  return (argv) =>
    runAndReturn(newRun(prepared, host(), setup.terminal), argv, listener);
}

export function runProcessRecorded(
  contract: ContractKey,
  setup: RunSetup = {},
): (argv: unknown, options?: RecordedRunOptions) => Promise<RecordedRun> {
  const prepared = prepare(contract, setup, "runProcessRecorded");
  return async (argv, options) => {
    const recorded = createRecordedHost(options, recordedStreamCapBytes);
    const returnedCode = await runRecordedInvocation(
      newRun(prepared, recorded.host),
      argv,
    );
    return recorded.finish(returnedCode);
  };
}

type Run = {
  readonly runtime: ContractRuntime;
  readonly setup: RunSetup;
  readonly plans: ReadonlyMap<string, CommandPlan>;
  readonly host: ProcessHost;
  readonly runId: string;
  readonly startedAt: number;
  readonly controller: AbortController;
  readonly attached: AttachedAddon<unknown>[];
  reporter: AttachedAddon<unknown> | undefined;
  phase: EmergencyFacts["phase"];
  commandIdentity: string | null;
  stopped: StopSignal | undefined;
  crashed: boolean;
  emergencyAttempted: boolean;
  handler: EnteredHandler | undefined;
  enter: Enter | undefined;
  execution: Promise<Execution> | undefined;
  terminal: TerminalAdapter | undefined;
  rawPassthrough: RawPassthroughRun | undefined;
  statusTeardown: Promise<void> | undefined;
};
type EnteredHandler = { returned: boolean; readonly returning: Promise<void> };
type Delivery =
  | {
      readonly candidate: Validation<unknown>;
      readonly trusted: TrustedRun;
      readonly plain?: ValidatedPlain;
    }
  | undefined;
type Resolved = Extract<Resolution, { readonly ok: true }>["value"];

function killAll(run: Run) {
  for (const addon of run.attached)
    try {
      addon.killNow();
    } catch {
      continue;
    }
}

function halted(run: Run): boolean {
  return run.stopped !== undefined || run.crashed;
}

function crashRun(run: Run): void {
  run.crashed = true;
  killAll(run);
  attemptEmergencyRecord(run);
}

function attemptEmergencyRecord(run: Run): void {
  if (run.emergencyAttempted) return;
  run.emergencyAttempted = true;
  try {
    run.setup.emergencyRecord?.({
      runId: run.runId,
      commandIdentity: run.commandIdentity,
      phase: run.phase,
    });
  } catch {
    return;
  }
}

function settleOne(addon: AttachedAddon<unknown>, limit?: number) {
  try {
    return addon.settle(limit).catch(() => false);
  } catch {
    return Promise.resolve(false);
  }
}

async function settleEach(
  addons: readonly AttachedAddon<unknown>[],
  limit?: number,
) {
  const settled = await Promise.all(
    addons.map((addon) => settleOne(addon, limit)),
  );
  return settled.every(Boolean);
}

async function settleAll(run: Run, limit?: number) {
  const settled = await Promise.all(
    run.attached.map(async (addon) => ({
      owned: addon !== run.reporter,
      stopped: await settleOne(addon, limit),
    })),
  );
  return settled.every((item) => !item.owned || item.stopped);
}

function noneStarted(command: CommandDeclaration): StateObservation {
  return {
    transactionState: "unchanged",
    effects: {
      completed: [],
      remaining: [...(command.effects ?? [])],
      uncertain: [],
      inventoryComplete: true,
    },
  };
}

function unconfirmedSummary(
  summary: StateObservation | undefined,
): StateObservation {
  return summary
    ? {
        transactionState: "unknown",
        effects: { ...summary.effects, inventoryComplete: false },
      }
    : {
        transactionState: "unknown",
        effects: {
          completed: [],
          remaining: [],
          uncertain: [],
          inventoryComplete: false,
        },
      };
}

function settleOwned(run: Run, deadlineAt: number | undefined) {
  const settling = settleEach(
    run.attached.filter((addon) => addon !== run.reporter),
  );
  return deadlineAt === undefined
    ? settling
    : within(settling, deadlineAt - run.host.now(), run.host.now);
}

async function freezeStatus(
  run: Run,
  reporter: AttachedAddon<unknown>,
): Promise<StatusReport> {
  try {
    const freeze = reporter.freeze;
    if (!freeze) return { value: unavailableStatus("status-unavailable") };
    const frozen = await within(
      Promise.resolve().then(() => freeze(flushMilliseconds)),
      flushMilliseconds,
      run.host.now,
    );
    return frozen === undefined
      ? { value: unavailableStatus("status-unavailable") }
      : { value: frozen };
  } catch {
    return { value: unavailableStatus("status-unavailable") };
  }
}

function settledAfterStopRequest(run: Run): Promise<unknown> {
  return Promise.all([
    run.execution,
    settleAll(run, settleLimitMilliseconds),
    run.statusTeardown,
  ]);
}

function trustedRun(
  run: Run,
  identity: string,
  handlerEntered: boolean,
  summary?: StateObservation,
  superseded?: readonly string[],
): TrustedRun {
  return {
    runId: run.runId,
    commandIdentity: identity,
    handlerEntered,
    ...(summary === undefined ? {} : { summary }),
    ...(superseded === undefined ? {} : { superseded }),
  };
}

async function kernelResult(
  run: Run,
  identity: string,
  causeCode: string,
  message: string,
  options: {
    readonly handlerEntered?: boolean;
    readonly effects?: Effects;
    readonly data?: JsonValue;
    readonly summary?: StateObservation | undefined;
  } = {},
): Promise<Delivery> {
  const superseded = run.runtime.trustedSuperseded(run.runId);
  const candidate = await run.runtime.buildKernelStation(
    { commandIdentity: identity, causeCode },
    {
      runId: run.runId,
      message,
      data: options.data ?? null,
      ...(superseded === undefined ? {} : { superseded }),
    },
    options.effects ?? unchangedEffects,
  );
  return {
    candidate,
    trusted: trustedRun(
      run,
      identity,
      options.handlerEntered ?? false,
      options.summary,
      superseded,
    ),
  };
}

function builtin(run: Run, value: Resolved) {
  const { cli, navigation } = run.runtime;
  switch (value.commandIdentity) {
    case `${cli}.help`: {
      const data =
        value.routePrefix === undefined
          ? navigation.help()
          : navigation.help(value.routePrefix);
      return { message: messages.help, data: data ?? null };
    }
    case `${cli}.version`:
      return { message: messages.version, data: navigation.version() };
    case `${cli}.discovery`:
      return { message: messages.discovery, data: navigation.discover() };
    case `${cli}.full-discovery`:
      return {
        message: messages.fullDiscovery,
        data: navigation.discoverAll(),
      };
    case `${cli}.command-discovery`:
      return {
        message: messages.commandDiscovery,
        data:
          navigation.discoverCommand(String(value.input.commandIdentity)) ??
          null,
      };
    default:
      return undefined;
  }
}

function control(run: Run, command: CommandDeclaration): RunControl {
  return {
    runId: run.runId,
    commandIdentity: command.commandIdentity,
    summary: command.summary,
    signal: run.controller.signal,
    now: run.host.now,
    ...(run.terminal === undefined ? {} : { terminal: run.terminal }),
    transactionOpen: () => hasOpenTransaction(run.runId),
    ...(run.rawPassthrough === undefined
      ? {}
      : { inheritStdio: run.rawPassthrough.inheritStdio }),
  };
}

function attachNow(
  run: Run,
  command: CommandDeclaration,
  addon: RunAddon<unknown>,
): AttachedAddon<unknown> | Promise<AttachedAddon<unknown>> {
  const value: AttachedAddon<unknown> | Promise<AttachedAddon<unknown>> =
    addon.attach(control(run, command));
  const keep = (instance: AttachedAddon<unknown>) => {
    run.attached.push(instance);
    return instance;
  };
  return value instanceof Promise ? value.then(keep) : keep(value);
}

function attachEarly(
  run: Run,
  command: CommandDeclaration,
  addon: RunAddon<unknown>,
): Promise<AttachedAddon<unknown>> {
  return Promise.resolve().then(() => attachNow(run, command, addon));
}

async function attachReporter(
  run: Run,
  command: CommandDeclaration,
  plan: Plan,
): Promise<AttachedAddon<unknown>> {
  try {
    return await attachEarly(run, command, plan.addon);
  } catch {
    const inert = Object.fromEntries(
      capabilityMethods[plan.name].map((method) => [method, () => undefined]),
    );
    return {
      capability: Object.freeze(inert),
      settle: () => Promise.resolve(true),
      killNow: () => undefined,
    };
  }
}

function invoke(
  plan: Plan,
  instance: AttachedAddon<unknown>,
  method: string,
  args: readonly unknown[],
): unknown {
  const target = instance.capability;
  const operation: unknown = record(target) ? target[method] : undefined;
  if (typeof operation !== "function")
    throw new Error(`The ${plan.name} add-on lacks ${method}.`);
  const result: unknown = Reflect.apply(operation, target, args);
  return result;
}

function deferred(run: Run, command: CommandDeclaration, plan: Plan) {
  let instance:
    | AttachedAddon<unknown>
    | Promise<AttachedAddon<unknown>>
    | undefined;
  const methods = capabilityMethods[plan.name].map((method) => {
    const call = (...args: unknown[]): unknown => {
      instance ??= attachNow(run, command, plan.addon);
      return instance instanceof Promise
        ? instance.then((attached) => invoke(plan, attached, method, args))
        : invoke(plan, instance, method, args);
    };
    return [method, call] as const;
  });
  return Object.freeze(Object.fromEntries(methods));
}

async function capabilities(
  run: Run,
  plan: CommandPlan,
): Promise<Record<string, unknown> | undefined> {
  const context: Record<string, unknown> = { signal: run.controller.signal };
  for (const entry of plan.addons) {
    if (entry.name !== "approval" && entry.addon.reportsStatus !== true) {
      context[entry.name] = deferred(run, plan.command, entry);
      continue;
    }
    if (entry.addon.reportsStatus === true) {
      run.reporter = await attachReporter(run, plan.command, entry);
      context[entry.name] = run.reporter.capability;
      continue;
    }
    try {
      context[entry.name] = (
        await attachEarly(run, plan.command, entry.addon)
      ).capability;
    } catch {
      return undefined;
    }
  }
  return context;
}

async function afterDeadline(
  run: Run,
  command: CommandDeclaration,
  execution: Promise<Execution>,
): Promise<Delivery> {
  run.controller.abort();
  const started = run.runtime.closeStateAtDeadline(run.runId);
  const [, stopped] = await Promise.all([
    within(execution, cancellationMilliseconds, run.host.now),
    within(
      settleAll(run, settleLimitMilliseconds),
      cancellationMilliseconds,
      run.host.now,
    ),
  ]);
  const issued =
    run.runtime.trustedSummary(run.runId) ??
    (started === false ? noneStarted(command) : undefined);
  const summary = stopped === true ? issued : unconfirmedSummary(issued);
  const programStop =
    command.effectClass === "inspect" && stopped !== true
      ? programStopOf(command)
      : undefined;
  const selected =
    command.effectClass === "inspect"
      ? {
          causeCode: programStop ?? deadlineCause.unchanged,
          effects: unchangedEffects,
        }
      : summary
        ? {
            causeCode: deadlineCause[summary.transactionState],
            effects: summary.effects,
          }
        : { causeCode: deadlineCause.unknown, effects: incompleteEffects };
  return kernelResult(
    run,
    command.commandIdentity,
    selected.causeCode,
    programStop ? messages.programStop : messages.deadline,
    {
      handlerEntered: true,
      effects: selected.effects,
      summary,
    },
  );
}

async function afterHandler(
  run: Run,
  command: CommandDeclaration,
  execution: Execution,
  deadlineAt: number | undefined,
): Promise<Delivery> {
  const identity = command.commandIdentity;
  const clean = await settleOwned(run, deadlineAt);
  if (clean === undefined)
    return afterDeadline(run, command, Promise.resolve(execution));
  const issued = run.runtime.trustedSummary(run.runId);
  const summary = clean ? issued : unconfirmedSummary(issued);
  const trusted = trustedRun(
    run,
    identity,
    true,
    summary,
    run.runtime.trustedSuperseded(run.runId),
  );
  if (execution.kind === "threw")
    return {
      candidate: { ok: false, path: "handler", reason: "handler threw" },
      trusted,
    };
  const outcome = execution.outcome;
  if (!outcome.ok && outcome.path !== "result")
    return refusal(run, identity, outcome.path);
  if (!outcome.ok) return { candidate: outcome, trusted };
  if (!clean)
    return {
      candidate: {
        ok: false,
        path: "programs",
        reason: "owned program survived",
      },
      trusted,
    };
  const plain = plainRendererOf(command);
  return {
    candidate: await run.runtime.buildResult(outcome.value),
    trusted,
    ...(plain === undefined ? {} : { plain }),
  };
}

function notInteractiveRefusal(
  run: Run,
  plan: CommandPlan,
  identity: string,
): Promise<Delivery> | undefined {
  if (plan.command.capabilities.menu !== true || run.terminal !== undefined)
    return undefined;
  const cause = notInteractiveCauseOf(plan.command);
  const station = plan.command.stations.find(
    (item) => item.causeCode === cause,
  );
  if (!cause || !station) return preparationFault(run, identity);
  return kernelResult(run, identity, cause, station.trigger);
}

async function prepared(
  run: Run,
  plan: CommandPlan,
  identity: string,
): Promise<
  | { readonly context: NonNullable<Awaited<ReturnType<typeof capabilities>>> }
  | { readonly delivery: Delivery }
> {
  const refusal = notInteractiveRefusal(run, plan, identity);
  if (refusal) return { delivery: await refusal };
  const context = await capabilities(run, plan);
  if (!context) return { delivery: await preparationFault(run, identity) };
  return { context };
}

async function runDeclaredCommand(
  run: Run,
  value: Resolved,
): Promise<Delivery> {
  const identity = value.commandIdentity;
  const plan = run.plans.get(identity);
  if (!plan) return preparationFault(run, identity);
  const deadline = value.deadlineMilliseconds;
  if (deadline !== undefined && run.host.now() - run.startedAt >= deadline)
    return await kernelResult(
      run,
      identity,
      "DOMAIN_DEADLINE_BEFORE_START",
      messages.DOMAIN_DEADLINE_BEFORE_START,
    );
  if (halted(run)) return undefined;
  const ready = await prepared(run, plan, identity);
  if ("delivery" in ready) return ready.delivery;
  const context = ready.context;
  const deadlineAt =
    deadline === undefined ? undefined : run.startedAt + deadline;
  const checked = await checkPhase(run, value, context, deadlineAt);
  if (halted(run)) return undefined;
  if (checked.kind === "deadline" || expired(run, deadlineAt))
    return beforeStart(run, identity);
  if (checked.kind === "refused") return checked.delivery;
  const attached = await attachState(run, identity, checked.attach);
  if ("delivery" in attached) return attached.delivery;
  run.enter = attached.enter;
  if (halted(run)) return undefined;
  if (expired(run, deadlineAt)) return beforeStart(run, identity);
  run.phase = "handler-entered";
  terminalStatusOf(run.controller.signal)?.working(plan.command.route);
  const execution = enterHandler(run, attached.enter);
  run.handler = handlerOf(execution);
  const first =
    deadlineAt === undefined
      ? await execution
      : await within(execution, deadlineAt - run.host.now(), run.host.now);
  return first === undefined
    ? afterDeadline(run, plan.command, execution)
    : afterHandler(run, plan.command, first, deadlineAt);
}

function enterHandler(run: Run, enter: Enter): Promise<Execution> {
  let resolveExecution: (execution: Promise<Execution>) => void = () =>
    undefined;
  run.execution = new Promise<Execution>((resolve) => {
    resolveExecution = resolve;
  });
  const execution: Promise<Execution> = enter().then(
    (outcome) => ({ kind: "returned", outcome }) as const,
    () => ({ kind: "threw" }) as const,
  );
  resolveExecution(execution);
  return execution;
}

type CheckPhase =
  | { readonly kind: "deadline" }
  | { readonly kind: "refused"; readonly delivery: Delivery }
  | { readonly kind: "entry"; readonly attach: Attach };
async function checkPhase(
  run: Run,
  value: Resolved,
  context: Record<string, unknown>,
  deadlineAt: number | undefined,
): Promise<CheckPhase> {
  const identity = value.commandIdentity;
  const prepared = run.runtime
    .prepare(identity, value.args, run.runId, context)
    .then(
      (outcome) => ({ kind: "returned", outcome }) as const,
      () => ({ kind: "threw" }) as const,
    );
  const settled =
    deadlineAt === undefined
      ? await prepared
      : await within(prepared, deadlineAt - run.host.now(), run.host.now);
  if (settled === undefined) return { kind: "deadline" };
  if (settled.kind === "threw")
    return { kind: "refused", delivery: await preparationFault(run, identity) };
  const outcome = settled.outcome;
  if (outcome.ok) return { kind: "entry", attach: outcome.value };
  return {
    kind: "refused",
    delivery: await refusal(run, identity, outcome.path),
  };
}

function handlerOf(execution: Promise<Execution>): EnteredHandler {
  const handler: EnteredHandler = {
    returned: false,
    returning: execution.then(() => {
      handler.returned = true;
    }),
  };
  return handler;
}

function expired(run: Run, deadlineAt: number | undefined): boolean {
  return deadlineAt !== undefined && run.host.now() >= deadlineAt;
}

function beforeStart(run: Run, identity: string): Promise<Delivery> {
  run.controller.abort();
  return kernelResult(
    run,
    identity,
    "DOMAIN_DEADLINE_BEFORE_START",
    messages.DOMAIN_DEADLINE_BEFORE_START,
  );
}

function refusal(run: Run, identity: string, path: string): Promise<Delivery> {
  const causeCode =
    path === "approval"
      ? "DOMAIN_AUTHORITY_REQUIRED"
      : path === "capabilities"
        ? "INTERNAL_PREPARATION"
        : "USAGE_INVALID_INVOCATION";
  return kernelResult(run, identity, causeCode, messages[causeCode]);
}

function preparationFault(run: Run, identity: string): Promise<Delivery> {
  return kernelResult(
    run,
    identity,
    "INTERNAL_PREPARATION",
    messages.INTERNAL_PREPARATION,
  );
}

async function attachState(
  run: Run,
  identity: string,
  attach: Attach,
): Promise<{ readonly enter: Enter } | { readonly delivery: Delivery }> {
  let entry: Validation<Enter>;
  try {
    entry = attach();
  } catch {
    return { delivery: await preparationFault(run, identity) };
  }
  return entry.ok
    ? { enter: entry.value }
    : { delivery: await refusal(run, identity, entry.path) };
}

async function route(run: Run, resolution: Resolution): Promise<Delivery> {
  if (!resolution.ok) {
    run.commandIdentity = resolution.commandIdentity;
    return await kernelResult(
      run,
      resolution.commandIdentity,
      resolution.causeCode,
      resolution.message,
    );
  }
  const value = resolution.value;
  run.commandIdentity = value.commandIdentity;
  const navigation = builtin(run, value);
  if (!navigation) return runDeclaredCommand(run, value);
  run.phase = "handler-entered";
  return kernelResult(
    run,
    value.commandIdentity,
    "SUCCESS_UNCHANGED",
    navigation.message,
    { handlerEntered: true, data: navigation.data },
  );
}

function newRun(
  prepared: Prepared,
  host: ProcessHost,
  terminal: TerminalAdapter | undefined = undefined,
): Run {
  return {
    ...prepared,
    host,
    runId: crypto.randomUUID(),
    startedAt: host.now(),
    controller: new AbortController(),
    attached: [],
    reporter: undefined,
    phase: "preparing",
    commandIdentity: null,
    stopped: undefined,
    crashed: false,
    emergencyAttempted: false,
    handler: undefined,
    enter: undefined,
    execution: undefined,
    terminal,
    rawPassthrough: undefined,
    statusTeardown: undefined,
  };
}

type Output = {
  readonly host: ProcessHost;
  readonly machine: "always" | "as-asked";
  readonly entry?: StatusGate["entry"];
  readonly rawPassthrough?: RawPassthroughOffer;
};

function claimStdio(
  run: Run,
  resolution: Resolution,
  argv: unknown,
  output: Output,
): { readonly host: ProcessHost; readonly run?: RawPassthroughRun } {
  const { cli, commands } = run.runtime;
  const command = resolution.ok
    ? run.plans.get(resolution.value.commandIdentity)?.command
    : namedCommand(cli, commands, argv);
  const claimed = rawPassthroughFor(
    command,
    output.rawPassthrough ?? "withheld",
  );
  run.rawPassthrough = claimed;
  return claimed === undefined
    ? { host: output.host }
    : { host: stderrOnly(output.host), run: claimed };
}

function redactionFor(run: Run, argv: unknown) {
  const redaction = ownProperty(run.setup, "publicRedaction");
  if (!redaction) return undefined;
  return snapshotSecretInput({
    environment: ownProperty(redaction, "environment"),
    argv,
    secrets: ownProperty(redaction, "secrets"),
  });
}

function openStatus(
  run: Run,
  output: Output,
  facts: {
    readonly machineOutput: boolean;
    readonly rawPassthrough: RawPassthroughRun | undefined;
    readonly publicRedaction: SecretInputSnapshot | undefined;
  },
): void {
  const { publicRedaction } = facts;
  openTerminalStatus({
    signal: run.controller.signal,
    gate: {
      entry: output.entry ?? "in-process",
      stderrIsTerminal: run.host.stderrIsTerminal === true,
      machineOutput: facts.machineOutput,
      stdio:
        facts.rawPassthrough === undefined ? "envelope" : "raw-passthrough",
      optOut: run.host.env?.NO_OSC_STATUS,
    },
    cli: run.runtime.cli,
    secrets: () =>
      publicRedaction === undefined ? [] : secretValues(publicRedaction),
    write: (bytes) => run.host.write("stderr", bytes),
  });
}

async function finishStatus(
  run: Run,
  code: number | undefined,
  decided: {
    readonly final: FinalStatus;
    readonly accepted: boolean;
    readonly secrets: readonly string[] | undefined;
  },
): Promise<void> {
  const status = terminalStatusOf(run.controller.signal);
  if (status && code !== undefined)
    await within(
      status.finish(
        decided.accepted ? decided.final : runFailed,
        decided.secrets,
      ),
      stopBoundMilliseconds,
      run.host.now,
    );
}

async function deliver(
  run: Run,
  argv: unknown,
  output: Output,
): Promise<number | undefined> {
  const publicRedaction = redactionFor(run, argv);
  const interactive = run.terminal !== undefined && !asksMachineOutput(argv);
  if (!interactive) run.terminal = undefined;
  const resolution = await run.runtime.resolve(argv, { interactive });
  const asked = resolution.ok ? resolution.value.machine : resolution.machine;
  const columns = resolveColumns(output.host.env, run.terminal);
  const stdio = claimStdio(run, resolution, argv, output);
  openStatus(run, output, {
    machineOutput: asked,
    rawPassthrough: stdio.run,
    publicRedaction,
  });
  const writer = createWriter({
    host: stdio.host,
    runtime: run.runtime,
    machine: output.machine === "always" || asked,
    stopping: () => halted(run),
    columns,
    publicRedaction,
    silent: (envelope) =>
      stdio.run !== undefined && staysSilent(stdio.run, envelope),
  });
  const delivery = await route(run, resolution);
  if (!delivery) return 1;
  const final = finalStatusOf(delivery.candidate);
  terminalStatusOf(run.controller.signal)?.decide(final);
  const reporter = delivery.trusted.handlerEntered ? run.reporter : undefined;
  const report =
    reporter && !halted(run) ? await freezeStatus(run, reporter) : undefined;
  run.phase = "emitting";
  const code = await writer.emit(
    delivery.candidate,
    delivery.trusted,
    report,
    delivery.plain,
  );
  await finishStatus(run, code, {
    final,
    accepted: writer.accepted(),
    secrets: writer.redactedWith(),
  });
  return code;
}

function finishProcessRun(run: Run, code: number | undefined): number {
  if (code === undefined || halted(run)) return run.crashed ? 1 : (code ?? 1);
  run.phase = "drained";
  if (run.rawPassthrough !== undefined) {
    const status = run.rawPassthrough.exitStatus() ?? code;
    run.host.exitWhenDrained(status);
    return status;
  }
  run.host.exit(code);
  return code;
}

async function runInvocation(run: Run, argv: unknown): Promise<number> {
  const inFlight = inFlightOn(run.host);
  if (inFlight.crash !== "none") run.crashed = true;
  inFlight.runs.add(run);
  const code = await deliver(run, argv, {
    host: run.host,
    machine: "as-asked",
    entry: "process",
    rawPassthrough: "offered",
  });
  return finishProcessRun(run, code);
}

async function runRecordedInvocation(run: Run, argv: unknown): Promise<number> {
  const inFlight = inFlightOn(run.host);
  inFlight.runs.add(run);
  try {
    const code = await deliver(run, argv, {
      host: run.host,
      machine: "as-asked",
      entry: "process",
    });
    return finishProcessRun(run, code);
  } catch (error) {
    run.controller.abort();
    crashRun(run);
    throw error;
  } finally {
    inFlight.runs.delete(run);
    forgetWhenReturned(run);
  }
}

type OnCrash = NonNullable<InProcessSetup["onCrash"]>;
type InFlight = {
  readonly runs: Set<Run>;
  readonly listeners: Map<OnCrash, number>;
  stopped: StopSignal | undefined;
  crash: "none" | "stopping" | "listening" | "exited";
};
const inFlightByHost = new WeakMap<ProcessHost, InFlight>();

function exitAfterEvent(host: ProcessHost, exit: ProcessExit): void {
  if (host.requestExit) {
    host.requestExit(exit);
    return;
  }
  host.exit(
    exit.kind === "crashed" || exit.kind === "immediate-crash" ? 1 : exit.code,
  );
}

function finishExistingStop(
  inFlight: InFlight,
  host: ProcessHost,
  runs: readonly Run[],
  code: number,
): boolean {
  if (inFlight.crash === "stopping" || inFlight.crash === "exited") return true;
  if (inFlight.crash === "listening") {
    for (const run of runs) killAll(run);
    inFlight.crash = "exited";
    exitAfterEvent(host, { kind: "immediate-crash" });
    return true;
  }
  if (inFlight.stopped) {
    for (const run of runs) killAll(run);
    exitAfterEvent(host, { kind: "immediate-stop", code });
    return true;
  }
  const allDrained =
    runs.length > 0 && runs.every((run) => run.phase === "drained");
  if (!allDrained) return false;
  for (const run of runs) killAll(run);
  exitAfterEvent(host, { kind: "stopped", code });
  return true;
}

function stopEvery(inFlight: InFlight, host: ProcessHost, signal: StopSignal) {
  const code = stopCode(signal);
  const runs = [...inFlight.runs];
  if (finishExistingStop(inFlight, host, runs, code)) return;
  inFlight.stopped = signal;
  for (const run of runs) {
    run.statusTeardown = terminalStatusOf(run.controller.signal)?.interrupt();
    run.stopped = signal;
    run.controller.abort();
  }
  void within(
    Promise.all(runs.map(settledAfterStopRequest)),
    stopBoundMilliseconds,
    host.now,
  ).then(() => {
    if (inFlight.crash === "none")
      exitAfterEvent(host, { kind: "stopped", code });
  });
}

function inFlightOn(host: ProcessHost): InFlight {
  const known = inFlightByHost.get(host);
  if (known) return known;
  const inFlight: InFlight = {
    runs: new Set(),
    listeners: new Map(),
    stopped: undefined,
    crash: "none",
  };
  inFlightByHost.set(host, inFlight);
  host.onSignal((signal) => stopEvery(inFlight, host, signal));
  host.onCrash((error) => crashEvery(inFlight, host, error));
  return inFlight;
}

const untilExit = new Promise<InProcessResult>(() => undefined);

function callOnCrash(listener: OnCrash, error: unknown): Promise<void> {
  try {
    return Promise.resolve(listener(error));
  } catch {
    return Promise.resolve();
  }
}

function crashEvery(inFlight: InFlight, host: ProcessHost, error: unknown) {
  if (inFlight.crash === "stopping") return;
  if (inFlight.crash === "listening") {
    for (const run of inFlight.runs) crashRun(run);
    inFlight.crash = "exited";
    exitAfterEvent(host, { kind: "immediate-crash" });
    return;
  }
  if (inFlight.crash === "exited") {
    for (const run of inFlight.runs) crashRun(run);
    exitAfterEvent(host, { kind: "crashed" });
    return;
  }
  inFlight.crash = "stopping";
  for (const run of inFlight.runs) crashRun(run);
  if (inFlight.listeners.size === 0) {
    inFlight.crash = "exited";
    exitAfterEvent(host, { kind: "crashed" });
    return;
  }
  queueMicrotask(() => {
    listenThenExit(inFlight, host, error);
  });
}

// Platform: Bun ends the process and prints the error when an event listener
// throws while its uncaughtException handler runs, so the abort and the
// onCrash calls wait until that handler has returned.
function listenThenExit(inFlight: InFlight, host: ProcessHost, error: unknown) {
  for (const run of inFlight.runs) run.controller.abort();
  for (const run of inFlight.runs) killAll(run);
  const due = host.now() + stopBoundMilliseconds;
  const listening = [...inFlight.listeners.keys()].map((each) =>
    callOnCrash(each, error),
  );
  inFlight.crash = "listening";
  void within(Promise.allSettled(listening), due - host.now(), host.now).then(
    () => {
      if (inFlight.crash !== "listening") return;
      inFlight.crash = "exited";
      exitAfterEvent(host, { kind: "crashed" });
    },
  );
}

const decoder = new TextDecoder();

async function returnedResult(
  run: Run,
  code: number,
  chunks: readonly Uint8Array[],
): Promise<InProcessResult> {
  const text = chunks.map((chunk) => decoder.decode(chunk)).join("");
  const checked =
    text === "" ? undefined : await run.runtime.validate(JSON.parse(text));
  return checked?.ok
    ? {
        kind: "envelope",
        runId: run.runId,
        exitCode: code,
        envelope: checked.value,
      }
    : { kind: "no-envelope", runId: run.runId, exitCode: 1 };
}

function forgetWhenReturned(run: Run): void {
  const enter = run.enter;
  if (!enter) return;
  const forget = () => run.runtime.forgetState(enter);
  if (!run.handler || run.handler.returned) forget();
  else void run.handler.returning.then(forget);
}

async function runAndReturn(
  run: Run,
  argv: unknown,
  listener: OnCrash | undefined,
): Promise<InProcessResult> {
  const inFlight = inFlightOn(run.host);
  if (inFlight.crash !== "none") return untilExit;
  if (listener)
    inFlight.listeners.set(
      listener,
      (inFlight.listeners.get(listener) ?? 0) + 1,
    );
  run.stopped = inFlight.stopped;
  inFlight.runs.add(run);
  const chunks: Uint8Array[] = [];
  const capture: ProcessHost = {
    ...run.host,
    write(stream, bytes) {
      if (stream === "stdout") chunks.push(bytes);
      return Promise.resolve({ kind: "written" });
    },
  };
  try {
    const code = run.stopped
      ? undefined
      : await deliver(run, argv, { host: capture, machine: "always" });
    const signal = run.stopped;
    if (signal) return { kind: "stopped", runId: run.runId, signal };
    return await returnedResult(run, code ?? 1, chunks);
  } catch (error) {
    run.controller.abort();
    crashRun(run);
    throw error;
  } finally {
    if (!run.stopped) {
      inFlight.runs.delete(run);
      if (listener) forgetListener(inFlight, listener);
    }
    forgetWhenReturned(run);
    releaseWhenSettled(inFlight, run.host);
  }
}

function forgetListener(inFlight: InFlight, listener: OnCrash): void {
  const holding = (inFlight.listeners.get(listener) ?? 1) - 1;
  if (holding > 0) inFlight.listeners.set(listener, holding);
  else inFlight.listeners.delete(listener);
}

function releaseWhenSettled(inFlight: InFlight, host: ProcessHost): void {
  if (
    host.release === undefined ||
    inFlight.runs.size > 0 ||
    inFlight.crash !== "none"
  )
    return;
  inFlightByHost.delete(host);
  host.release();
}
