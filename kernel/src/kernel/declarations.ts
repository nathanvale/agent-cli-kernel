import { commonCauses } from "./causes.ts";
import { bindingNames } from "./guidance.ts";
import { programStopOf, recordProgramStop } from "./program-stop.ts";
import { checkedCommandStdio, recordStdio } from "./raw-passthrough.ts";
import type { CommandStdio, StdioFor } from "./raw-passthrough.ts";
import type { InputTable } from "./future-input.ts";
import { resultContext, checkedResult } from "./command-result.ts";
import type {
  CommandResult,
  Invocation,
  ResultContext,
} from "./command-result.ts";
import { validateFutureInputs } from "./future-input.ts";
import { stateContext } from "./validation/state.ts";
import { isIssuedIfNoResult } from "./state-seam.ts";
import type { IfNoResult, StateCapability } from "./capabilities.ts";
import type {
  ApprovalRequest,
  CapabilitySelection,
  HandlerContext,
  AbortContext,
} from "./capabilities.ts";
import type { InputSchema, ParsedInput } from "./input-types.ts";
import { parseInput, acceptsRootInput } from "./input.ts";
import { validateHostInput } from "./host-input.ts";
import { inputSchema } from "./validation/input.ts";
import {
  abortSignalOf,
  approvalContext,
  handlerContext,
} from "./validation/context.ts";
import { record, text } from "./validation/primitives.ts";
import { validateHelpGroup, recordHelpGroup } from "./validation/help.ts";
import type { HelpGroup } from "./validation/help.ts";
import { freeze, plainKey } from "./stations.ts";
import type { DeclaredStation } from "./stations.ts";
import type { Envelope, Validation } from "./types.ts";
export type PlainEnvelope = Omit<Envelope, "diagnostics">;
export type PlainRenderer = (envelope: PlainEnvelope) => readonly string[];
export type ValidatedPlain = (envelope: PlainEnvelope) => unknown;
export function validateHelpGroupDeclaration(
  declaration: CommandDeclaration,
): void {
  const descriptor = Object.getOwnPropertyDescriptor(declaration, "group");
  if (descriptor === undefined) return;
  if (!Object.hasOwn(descriptor, "value"))
    throw new Error(
      `${declaration.commandIdentity}: group must be a string, or be left undefined.`,
    );
  const group = validateHelpGroup(
    descriptor.value,
    declaration.commandIdentity,
  );
  if (group !== undefined) recordHelpGroup(declaration, group);
}
export type CommandSummary<Identity extends string = string> = {
  readonly commandIdentity: Identity;
  readonly route: readonly string[];
  readonly summary: string;
  readonly effectClass: "inspect" | "repository-local" | "external";
};
export type CommandDeclaration<Identity extends string = string> =
  CommandSummary<Identity> & {
    readonly group?: HelpGroup | undefined;
    readonly input: InputSchema;
    readonly stations: readonly DeclaredStation[];
    readonly capabilities: CapabilitySelection;
    readonly effects?: readonly string[];
    readonly futureBindings?: Readonly<Record<string, string>>;
    readonly ifNoResult?: IfNoResult;
    readonly heldLockCause?: string;
    readonly unresolvedCaseCause?: string;
    readonly notInteractiveCause?: string;
    readonly plain?: PlainRenderer | undefined;
    readonly stdio?: CommandStdio | undefined;
    readonly execute?: (
      argv: unknown,
      context: unknown,
      runId: string,
      invocation?: Invocation,
      registration?: InputTable,
    ) => Promise<Validation<CommandResult<Identity>>>;
  };
export function validateInspectShape(declaration: {
  readonly summary: unknown;
  readonly ifNoResult?: unknown;
  readonly capabilities: CapabilitySelection;
  readonly stations: readonly unknown[];
}): void {
  if (!text(declaration.summary))
    throw new Error("Invalid command declaration.");
  if (
    declaration.capabilities.approval === true &&
    declaration.stations.length === 0
  )
    throw new Error(
      "An inspect command that declares approval declares its station table.",
    );
  if (declaration.ifNoResult !== undefined)
    throw new Error("An inspect command has no ifNoResult.");
}
function requireProgramStopStation(declaration: CommandDeclaration): void {
  if (
    declaration.capabilities.programs !== true ||
    !declaration.input.deadlineSupported
  )
    return;
  const cause = programStopOf(declaration);
  const station = declaration.stations.find((item) => item.causeCode === cause);
  if (!station)
    throw new Error(
      `${declaration.commandIdentity} runs programs and supports a deadline, so it must declare its program-stop station (programStopCause).`,
    );
  if (
    station.row.outcome !== "failed" ||
    station.row.transactionState !== "unchanged" ||
    !station.guidance.handoff
  )
    throw new Error(
      `${declaration.commandIdentity}'s program-stop station ${station.causeCode} must be failed and unchanged, with a handoff.`,
    );
}
const notInteractiveCauses = new WeakMap<CommandDeclaration, string>();
function recordNotInteractiveCause(
  declaration: CommandDeclaration,
  cause: string,
): void {
  notInteractiveCauses.set(declaration, cause);
}
export function notInteractiveCauseOf(
  declaration: CommandDeclaration,
): string | undefined {
  return (
    declaration.notInteractiveCause ?? notInteractiveCauses.get(declaration)
  );
}
export function validateNotInteractiveCause(
  declaration: CommandDeclaration,
): void {
  const cause = notInteractiveCauseOf(declaration);
  if (declaration.capabilities.menu !== true) {
    if (cause !== undefined)
      throw new Error(
        `${declaration.commandIdentity}: notInteractiveCause requires capabilities.menu.`,
      );
    return;
  }
  if (!text(cause))
    throw new Error(
      `${declaration.commandIdentity} declares menu, so it must declare its not-interactive station (notInteractiveCause).`,
    );
  if (Object.hasOwn(commonCauses, cause))
    throw new Error(
      `${declaration.commandIdentity}'s notInteractiveCause ${cause} must be a command-owned cause, not a common cause.`,
    );
  const station = declaration.stations.find((item) => item.causeCode === cause);
  if (!station)
    throw new Error(
      `${declaration.commandIdentity} declares menu, so it must declare its not-interactive station (notInteractiveCause).`,
    );
  if (
    station.row.outcome !== "refused" ||
    station.row.transactionState !== "unchanged"
  )
    throw new Error(
      `${declaration.commandIdentity}'s not-interactive station ${station.causeCode} must be refused and unchanged.`,
    );
  if (station.row.retryable)
    throw new Error(
      `${declaration.commandIdentity}'s not-interactive station ${station.causeCode} cannot be retryable.`,
    );
  if (bindingNames(station).length > 0)
    throw new Error(
      `${declaration.commandIdentity}'s not-interactive station ${station.causeCode} cannot require run bindings.`,
    );
}
export function validateChangingShape(declaration: {
  readonly effectClass: unknown;
  readonly effects?: readonly unknown[];
  readonly heldLockCause?: unknown;
  readonly unresolvedCaseCause?: unknown;
  readonly stations: readonly { readonly causeCode: string }[];
  readonly input?: unknown;
}): void {
  if (
    declaration.effectClass !== "repository-local" &&
    declaration.effectClass !== "external"
  )
    throw new Error("Unknown effect class.");
  const declares = (cause: unknown) =>
    declaration.stations.some((item) => item.causeCode === cause);
  if (
    declaration.heldLockCause === declaration.unresolvedCaseCause ||
    !declares(declaration.heldLockCause) ||
    !declares(declaration.unresolvedCaseCause)
  )
    throw new Error(
      "Changing commands need distinct coordination refusal stations.",
    );
  const effects = declaration.effects ?? [];
  if (effects.length === 0 || new Set(effects).size !== effects.length)
    throw new Error("Invalid changing declaration.");
  if (hasLookOnlyOption(declaration.input))
    throw new Error(
      "Changing commands take no --check or --dry-run option. Repair: declare a separate inspect route for the look-only work, such as `<thing> plan` beside `<thing> apply` (ADR 0002).",
    );
}
const lookOnlyChangingOptions = new Set(["--check", "--dry-run"]);
function hasLookOnlyOption(input: unknown): boolean {
  if (!inputSchema(input)) return false;
  return input.options.some(
    (option) =>
      lookOnlyChangingOptions.has(option.name) ||
      option.aliases.some((alias) => lookOnlyChangingOptions.has(alias)),
  );
}
const plainRenderers = new WeakMap<CommandDeclaration, ValidatedPlain>();
function plainOf(declaration: object, identity: unknown): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(declaration, plainKey);
  const plain: unknown = descriptor?.value;
  if (
    descriptor !== undefined &&
    (!Object.hasOwn(descriptor, "value") ||
      (plain !== undefined && typeof plain !== "function"))
  )
    throw new Error(
      `${String(identity)}: plain must be a function that returns plain lines, or be left undefined.`,
    );
  return plain;
}
export function validatePlain(declaration: CommandDeclaration): void {
  const plain = plainOf(declaration, declaration.commandIdentity);
  if (typeof plain === "function")
    plainRenderers.set(declaration, (envelope): unknown =>
      Reflect.apply(plain, undefined, [envelope]),
    );
}
export function plainRendererOf(
  declaration: CommandDeclaration,
): ValidatedPlain | undefined {
  return plainRenderers.get(declaration);
}
export function validateCommandIdentity(identity: string): void {
  if (!text(identity) || new TextEncoder().encode(identity).byteLength > 128)
    throw new Error(
      "Command identity must be nonempty and at most 128 UTF-8 bytes.",
    );
}
export function validateRouteTokens(route: readonly string[]): void {
  for (const token of route)
    if (!text(token) || token.startsWith("-"))
      throw new Error(
        `Route token ${JSON.stringify(token)} is empty or option-like and can never be matched.`,
      );
}
export function validateRootOperation(
  route: readonly string[],
  input: InputSchema,
): void {
  if (
    route.length === 0 &&
    input.arguments.length === 0 &&
    input.options.length === 0
  )
    throw new Error("Root operation requires a declared option or operand.");
}
export type ApprovalFor<
  C extends CapabilitySelection,
  I extends InputSchema,
> = C extends { readonly approval: true }
  ? { readonly approval: (input: ParsedInput<I>) => ApprovalRequest }
  : { readonly approval?: never };
function admitSpecification(spec: {
  readonly identity: string;
  readonly route: readonly string[];
  readonly input: InputSchema;
  readonly group?: unknown;
}): HelpGroup | undefined {
  freeze(spec);
  validateHostInput(spec.input);
  validateCommandIdentity(spec.identity);
  validateRootOperation(spec.route, spec.input);
  validateRouteTokens(spec.route);
  return validateHelpGroup(spec.group, spec.identity);
}
function contextSnapshot(value: unknown): Record<string, unknown> | undefined {
  if (!record(value)) return undefined;
  const snapshot: Record<string, unknown> = {};
  for (const key of Reflect.ownKeys(value)) {
    const descriptor =
      typeof key === "string"
        ? Object.getOwnPropertyDescriptor(value, key)
        : undefined;
    if (!descriptor?.enumerable || !("value" in descriptor)) return undefined;
    snapshot[String(key)] = descriptor.value;
  }
  return snapshot;
}
function entryContext<C extends CapabilitySelection>(
  context: unknown,
  capabilities: C,
  changing: boolean,
): Validation<Record<string, unknown> & HandlerContext<C> & AbortContext> {
  const checked = contextSnapshot(context);
  const signal = checked ? abortSignalOf(checked) : undefined;
  if (checked && !signal)
    return {
      ok: false,
      path: "capabilities",
      reason: "context signal is not an abort signal",
    };
  if (!checked || !signal || !handlerContext(checked, capabilities, changing))
    return {
      ok: false,
      path: "capabilities",
      reason: changing
        ? "state unavailable"
        : "undeclared or unavailable capability",
    };
  return { ok: true, value: { ...checked, signal } };
}
export type HandlerEntry<Identity extends string = string> = (
  state?: unknown,
) => Promise<Validation<CommandResult<Identity>>>;
export type Prepare<Identity extends string = string> = (
  argv: unknown,
  context: unknown,
  runId: string,
  invocation: Invocation,
  registration?: InputTable,
) => Promise<Validation<HandlerEntry<Identity>>>;
const preparers = new WeakMap<CommandDeclaration, Prepare>();
export function preparerOf(
  declaration: CommandDeclaration,
): Prepare | undefined {
  return preparers.get(declaration);
}
function register<D extends CommandDeclaration, Identity extends string>(
  declaration: D,
  prepare: Prepare<Identity>,
  stdio: CommandStdio,
): D {
  recordStdio(declaration, stdio);
  preparers.set(declaration, prepare);
  return declaration;
}
async function preflight<I extends InputSchema, C extends CapabilitySelection>(
  spec: {
    readonly route: readonly string[];
    readonly input: I;
    readonly capabilities: C;
    readonly approval?: (input: ParsedInput<I>) => ApprovalRequest;
  },
  declaration: CommandDeclaration,
  argv: unknown,
  context: unknown,
  registration: InputTable | undefined,
  changing: boolean,
): Promise<
  Validation<{
    readonly input: ParsedInput<I>;
    readonly context: Record<string, unknown> &
      HandlerContext<C> &
      AbortContext;
  }>
> {
  const parsed = await parseInput(spec.input, argv);
  if (!parsed.ok) return parsed;
  if (!acceptsRootInput(spec.route, parsed.value))
    return {
      ok: false,
      path: "input",
      reason: "Root operation requires an option or operand.",
    };
  const future = await validateFutureInputs(
    declaration,
    parsed.value,
    registration,
  );
  if (!future.ok) return future;
  const entry = entryContext(context, spec.capabilities, changing);
  if (!entry.ok) return entry;
  const checked = entry.value;
  if (
    spec.capabilities.approval &&
    (!spec.approval ||
      !approvalContext(checked) ||
      !(await checked.approval.check(spec.approval(parsed.value))))
  )
    return { ok: false, path: "approval", reason: "approval required" };
  return { ok: true, value: { input: parsed.value, context: checked } };
}
function executeVia<Identity extends string>(prepare: Prepare<Identity>) {
  return async (
    argv: unknown,
    context: unknown,
    runId: string,
    invocation: Invocation = Object.freeze({}),
    registration?: InputTable,
  ): Promise<Validation<CommandResult<Identity>>> => {
    const entry = await prepare(argv, context, runId, invocation, registration);
    return entry.ok
      ? entry.value(record(context) ? context.state : undefined)
      : entry;
  };
}
export function command<
  const Identity extends string,
  const I extends InputSchema,
  const C extends CapabilitySelection = Record<never, never>,
  const S extends readonly DeclaredStation[] = readonly [],
  const P extends string = never,
>(
  spec: {
    readonly identity: Identity;
    readonly route: readonly string[];
    readonly summary: string;
    readonly group?: string | undefined;
    readonly input: I;
    readonly futureBindings?: Readonly<
      Record<string, keyof ParsedInput<I> & string>
    >;
    readonly capabilities: C;
    readonly stations?: S;
    readonly programStopCause?: P;
    readonly notInteractiveCause?: string;
    readonly plain?: PlainRenderer | undefined;
    readonly run: (
      input: ParsedInput<I>,
      context: HandlerContext<C> &
        AbortContext &
        ResultContext<Identity, S, "inspect", C, P>,
    ) => CommandResult<Identity> | Promise<CommandResult<Identity>>;
  } & ApprovalFor<C, I> &
    StdioFor<C>,
) {
  const group = admitSpecification(spec);
  const plain = plainOf(spec, spec.identity);
  const stdio = checkedCommandStdio(spec, spec.identity);
  validateInspectShape({
    summary: spec.summary,
    capabilities: spec.capabilities,
    stations: spec.stations ?? [],
  });
  if (
    spec.stations?.some((station) => station.commandIdentity !== spec.identity)
  )
    throw new Error("Station belongs to another command.");
  const input = structuredClone(spec.input);
  const capabilities = spec.capabilities;
  const prepare: Prepare<Identity> = async (
    argv,
    context,
    runId,
    invocation,
    registration,
  ) => {
    const ready = await preflight(
      { ...spec, input },
      declaration,
      argv,
      context,
      registration,
      false,
    );
    if (!ready.ok) return ready;
    const { input: parsed, context: checked } = ready.value;
    return {
      ok: true,
      value: async () =>
        checkedResult(
          await spec.run(parsed, {
            ...checked,
            ...resultContext(declaration, runId, invocation),
          }),
          spec.identity,
          runId,
          invocation,
        ),
    };
  };
  const declaration = freeze({
    commandIdentity: spec.identity,
    route: [...spec.route],
    summary: spec.summary,
    effectClass: "inspect" as const,
    input,
    futureBindings: structuredClone(spec.futureBindings ?? {}),
    stations: structuredClone(spec.stations ?? []),
    capabilities: capabilities ?? {},
    ...(plain === undefined ? {} : { plain: spec.plain }),
    execute: executeVia(prepare),
  });
  if (group !== undefined) recordHelpGroup(declaration, group);
  if (spec.programStopCause !== undefined)
    recordProgramStop(declaration, spec.programStopCause);
  if (spec.notInteractiveCause !== undefined)
    recordNotInteractiveCause(declaration, spec.notInteractiveCause);
  requireProgramStopStation(declaration);
  validateNotInteractiveCause(declaration);
  return register(declaration, prepare, stdio);
}

export function changing<
  const Identity extends string,
  const I extends InputSchema,
  const Effect extends string,
  const S extends readonly DeclaredStation[],
  const C extends CapabilitySelection = Record<never, never>,
>(
  spec: {
    readonly identity: Identity;
    readonly route: readonly string[];
    readonly summary: string;
    readonly group?: string | undefined;
    readonly input: I;
    readonly futureBindings?: Readonly<
      Record<string, keyof ParsedInput<I> & string>
    >;
    readonly capabilities: C;
    readonly effectClass: "repository-local" | "external";
    readonly effects: readonly [Effect, ...Effect[]];
    readonly ifNoResult: IfNoResult;
    readonly heldLockCause: string;
    readonly unresolvedCaseCause: string;
    readonly notInteractiveCause?: string;
    readonly plain?: PlainRenderer | undefined;
    readonly stations: S;
    readonly run: (
      input: ParsedInput<I>,
      context: HandlerContext<C> &
        AbortContext & {
          readonly state: StateCapability<Effect>;
        } & ResultContext<Identity, S, "repository-local" | "external">,
    ) => Promise<CommandResult<Identity>>;
  } & ApprovalFor<C, I> &
    StdioFor<C>,
) {
  const group = admitSpecification(spec);
  const plain = plainOf(spec, spec.identity);
  const stdio = checkedCommandStdio(spec, spec.identity);
  if (!isIssuedIfNoResult(spec.ifNoResult))
    throw new Error("ifNoResult must come from the state add-on descriptor.");
  validateChangingShape(spec);
  const prepare: Prepare<Identity> = async (
    argv,
    context,
    runId,
    invocation,
    registration,
  ) => {
    const ready = await preflight(
      spec,
      declaration,
      argv,
      context,
      registration,
      true,
    );
    if (!ready.ok) return ready;
    const { input: parsed, context: checked } = ready.value;
    return {
      ok: true,
      value: async (state) => {
        const entered = { ...checked, state };
        if (!stateContext(entered, spec.effects))
          return {
            ok: false,
            path: "capabilities",
            reason: "state unavailable",
          };
        return checkedResult(
          await spec.run(parsed, {
            ...entered,
            ...resultContext(declaration, runId, invocation),
          }),
          spec.identity,
          runId,
          invocation,
        );
      },
    };
  };
  const declaration = freeze({
    commandIdentity: spec.identity,
    route: [...spec.route],
    summary: spec.summary,
    effectClass: spec.effectClass,
    effects: [...spec.effects],
    ifNoResult: spec.ifNoResult,
    heldLockCause: spec.heldLockCause,
    unresolvedCaseCause: spec.unresolvedCaseCause,
    input: structuredClone(spec.input),
    futureBindings: structuredClone(spec.futureBindings ?? {}),
    stations: structuredClone(spec.stations),
    capabilities: spec.capabilities ?? {},
    ...(plain === undefined ? {} : { plain: spec.plain }),
    execute: executeVia(prepare),
  });
  if (group !== undefined) recordHelpGroup(declaration, group);
  if (spec.notInteractiveCause !== undefined)
    recordNotInteractiveCause(declaration, spec.notInteractiveCause);
  validateNotInteractiveCause(declaration);
  return register(declaration, prepare, stdio);
}
