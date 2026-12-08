import type { CommandDeclaration } from "../declarations.ts";
import type {
  ProcessHostEnvironment,
  TerminalAdapter,
} from "../process-types.ts";
import { record } from "./primitives.ts";

declare const routePrefixBrand: unique symbol;
export type RoutePrefix = readonly [string, ...string[]] & {
  readonly [routePrefixBrand]: true;
};

export type HelpScope =
  | { readonly kind: "root" }
  | { readonly kind: "prefix"; readonly prefix: RoutePrefix };

function isLeadingRoute(
  route: readonly string[],
  words: readonly string[],
): boolean {
  return (
    route.length <= words.length &&
    route.every((token, index) => words[index] === token)
  );
}

function hasStrictRoutePrefix(
  route: readonly string[],
  words: readonly string[],
): boolean {
  return (
    route.length > words.length &&
    words.every((word, index) => route[index] === word)
  );
}

function isRoutePrefix(
  commands: readonly CommandDeclaration[],
  words: readonly [string, ...string[]],
): words is RoutePrefix {
  if (words.some((word) => word.length === 0 || word.startsWith("-")))
    return false;
  if (commands.some((command) => isLeadingRoute(command.route, words)))
    return false;
  return commands.some((command) => hasStrictRoutePrefix(command.route, words));
}

export function rootHelpUsage(cli: string): string {
  return `${cli} <command> [options]`;
}

export function discoverableCommands(
  cli: string,
  commands: readonly CommandDeclaration[],
): readonly CommandDeclaration[] {
  return commands.filter(
    (command) =>
      command.commandIdentity !== `${cli}.dispatch` &&
      !(command.route[0]?.startsWith("-") ?? false),
  );
}

export function resolveRoutePrefix(
  commands: readonly CommandDeclaration[],
  words: unknown,
): RoutePrefix | undefined {
  if (!Array.isArray(words) || Object.getPrototypeOf(words) !== Array.prototype)
    return undefined;
  const copy: string[] = [];
  for (let index = 0; index < words.length; index++) {
    const descriptor = Object.getOwnPropertyDescriptor(words, String(index));
    if (
      !descriptor?.enumerable ||
      !Object.hasOwn(descriptor, "value") ||
      typeof descriptor.value !== "string"
    )
      return undefined;
    copy.push(descriptor.value);
  }
  const [first, ...rest] = copy;
  if (first === undefined) return undefined;
  const tuple: readonly [string, ...string[]] = Object.freeze([first, ...rest]);
  return isRoutePrefix(commands, tuple) ? tuple : undefined;
}

export function commandsForRoutePrefix(
  commands: readonly CommandDeclaration[],
  prefix: RoutePrefix,
): readonly [CommandDeclaration, ...CommandDeclaration[]] {
  const matching = commands.filter((command) =>
    hasStrictRoutePrefix(command.route, prefix),
  );
  const [first, ...rest] = matching;
  if (first === undefined)
    throw new Error(
      `Route prefix "${prefix.join(" ")}" matched no discoverable commands.`,
    );
  return [first, ...rest];
}

declare const helpGroupBrand: unique symbol;
export type HelpGroup = string & { readonly [helpGroupBrand]: true };
const maxHelpGroupLength = 64;
export const unsafeHelpCharacters = String.raw`\p{Cc}\p{Cf}\p{Zl}\p{Zp}`;
const unsafeGroupCharacters = new RegExp(`[${unsafeHelpCharacters}]`, "u");

function isHelpGroup(value: unknown): value is HelpGroup {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= maxHelpGroupLength &&
    value === value.trim() &&
    !unsafeGroupCharacters.test(value)
  );
}

export function validateHelpGroup(
  group: unknown,
  identity: string,
): HelpGroup | undefined {
  if (group === undefined) return undefined;
  if (typeof group !== "string")
    throw new Error(
      `${identity}: group must be a string, or be left undefined.`,
    );
  if (group.length === 0 || group !== group.trim())
    throw new Error(`${identity}: group must be trimmed and non-empty.`);
  if (group.length > maxHelpGroupLength)
    throw new Error(
      `${identity}: group must be at most ${String(maxHelpGroupLength)} characters.`,
    );
  if (unsafeGroupCharacters.test(group))
    throw new Error(
      `${identity}: group cannot contain control or format characters.`,
    );
  if (isHelpGroup(group)) return group;
  throw new Error(`${identity}: group is not a valid help group.`);
}

const helpGroups = new WeakMap<object, HelpGroup>();

export function recordHelpGroup(declaration: object, group: HelpGroup): void {
  helpGroups.set(declaration, group);
}

export function helpGroupOf(declaration: {
  readonly group?: HelpGroup | undefined;
}): HelpGroup | undefined {
  return helpGroups.get(declaration);
}

declare const columnsBrand: unique symbol;
export type Columns = number & { readonly [columnsBrand]: true };
const minColumns = 60;
const maxColumns = 100;
const positiveIntegerPattern = /^[1-9][0-9]*$/u;

function isColumns(value: number): value is Columns {
  return Number.isInteger(value) && value >= minColumns && value <= maxColumns;
}

function makeDefaultColumns(): Columns {
  const value = maxColumns;
  if (!isColumns(value)) throw new Error("Invalid default columns.");
  return value;
}

export const defaultColumns: Columns = makeDefaultColumns();

function clampColumns(value: number): Columns {
  const bounded = Math.min(maxColumns, Math.max(minColumns, Math.trunc(value)));
  return isColumns(bounded) ? bounded : defaultColumns;
}

export function resolveColumns(
  env: ProcessHostEnvironment | undefined,
  terminal: Pick<TerminalAdapter, "size"> | undefined,
): Columns {
  const raw = env?.COLUMNS?.trim();
  if (raw !== undefined && positiveIntegerPattern.test(raw)) {
    const parsed = Number(raw);
    if (Number.isSafeInteger(parsed) && parsed > 0) return clampColumns(parsed);
  }
  if (terminal !== undefined) {
    const size = terminal.size().columns;
    if (Number.isInteger(size) && size > 0) return clampColumns(size);
  }
  return defaultColumns;
}

declare const helpSummaryBrand: unique symbol;
export type HelpSummary = string & { readonly [helpSummaryBrand]: true };
const maxHelpSummaryLength = 240;

declare const agentStartNoteBrand: unique symbol;
export type AgentStartNote = string & { readonly [agentStartNoteBrand]: true };
const maxAgentStartNoteLength = 240;

declare const agentStartCommandBrand: unique symbol;
export type AgentStartCommandText = string & {
  readonly [agentStartCommandBrand]: true;
};
const maxAgentStartCommandLength = 120;

declare const agentStartSummaryBrand: unique symbol;
export type AgentStartSummaryText = string & {
  readonly [agentStartSummaryBrand]: true;
};
const maxAgentStartSummaryLength = 160;
const maxAgentStartEntries = 8;

export type AgentStartCommand = {
  readonly command: string;
  readonly summary: string;
};

export type ValidatedAgentStartCommand = {
  readonly command: AgentStartCommandText;
  readonly summary: AgentStartSummaryText;
};

export type ValidatedAgentStart = {
  readonly note?: AgentStartNote;
  readonly commands: readonly [
    ValidatedAgentStartCommand,
    ...ValidatedAgentStartCommand[],
  ];
};

export type ContractHelpInput = {
  readonly summary?: string;
  readonly agentStart?: {
    readonly note?: string;
    readonly commands: readonly [AgentStartCommand, ...AgentStartCommand[]];
  };
};

export type ValidatedContractHelp = {
  readonly summary?: HelpSummary;
  readonly agentStart?: ValidatedAgentStart;
};

function isValidHelpText(value: unknown, maxLength: number): value is string {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= maxLength &&
    value === value.trim() &&
    !unsafeGroupCharacters.test(value)
  );
}

function isHelpSummary(value: unknown): value is HelpSummary {
  return isValidHelpText(value, maxHelpSummaryLength);
}

function isAgentStartNote(value: unknown): value is AgentStartNote {
  return isValidHelpText(value, maxAgentStartNoteLength);
}

function isAgentStartCommandText(
  value: unknown,
): value is AgentStartCommandText {
  return isValidHelpText(value, maxAgentStartCommandLength);
}

function isAgentStartSummaryText(
  value: unknown,
): value is AgentStartSummaryText {
  return isValidHelpText(value, maxAgentStartSummaryLength);
}

function validateHelpText(
  value: unknown,
  label: string,
  maxLength: number,
  optional: boolean,
): string {
  if (typeof value !== "string")
    throw new Error(
      optional
        ? `${label} must be a string, or be left undefined.`
        : `${label} must be a string.`,
    );
  if (value.length === 0 || value !== value.trim())
    throw new Error(`${label} must be trimmed and non-empty.`);
  if (value.length > maxLength)
    throw new Error(
      `${label} must be at most ${String(maxLength)} characters.`,
    );
  if (unsafeGroupCharacters.test(value))
    throw new Error(`${label} cannot contain control or format characters.`);
  return value;
}

function validateHelpSummary(summary: unknown): HelpSummary | undefined {
  if (summary === undefined) return undefined;
  const text = validateHelpText(
    summary,
    "help.summary",
    maxHelpSummaryLength,
    true,
  );
  if (isHelpSummary(text)) return text;
  throw new Error("help.summary is not a valid help summary.");
}

function validateAgentStartNote(note: unknown): AgentStartNote | undefined {
  if (note === undefined) return undefined;
  const text = validateHelpText(
    note,
    "help.agentStart.note",
    maxAgentStartNoteLength,
    true,
  );
  if (isAgentStartNote(text)) return text;
  throw new Error("help.agentStart.note is not a valid agent start note.");
}

function readOwnDataProperty(
  raw: Record<string, unknown>,
  key: string,
  prefix: string,
): unknown {
  const descriptor = Object.getOwnPropertyDescriptor(raw, key);
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value"))
    throw new Error(`${prefix}.${key} must be an own data property.`);
  return descriptor.value;
}

function readAgentStartCommandFields(
  raw: Record<string, unknown>,
  label: string,
): { readonly command: unknown; readonly summary: unknown } {
  let commandValue: unknown = undefined;
  let summaryValue: unknown = undefined;
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== "string" || (key !== "command" && key !== "summary"))
      throw new Error(`${label} has unknown key ${String(key)}.`);
    const value = readOwnDataProperty(raw, key, label);
    if (key === "command") commandValue = value;
    else summaryValue = value;
  }
  return { command: commandValue, summary: summaryValue };
}

function validateAgentStartCommandEntry(
  raw: readonly unknown[],
  index: number,
): ValidatedAgentStartCommand {
  const label = `help.agentStart.commands[${String(index)}]`;
  const descriptor = Object.getOwnPropertyDescriptor(raw, String(index));
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value"))
    throw new Error(`${label} must be an own data property.`);
  const entry: unknown = descriptor.value;
  if (!record(entry)) throw new Error(`${label} must be a plain object.`);
  const fields = readAgentStartCommandFields(entry, label);
  const commandText = validateHelpText(
    fields.command,
    `${label}.command`,
    maxAgentStartCommandLength,
    false,
  );
  const summaryText = validateHelpText(
    fields.summary,
    `${label}.summary`,
    maxAgentStartSummaryLength,
    false,
  );
  if (
    !isAgentStartCommandText(commandText) ||
    !isAgentStartSummaryText(summaryText)
  )
    throw new Error(`${label} is not a valid agent start command.`);
  return Object.freeze({ command: commandText, summary: summaryText });
}

function readAgentStartCommandsLength(raw: unknown): {
  readonly items: readonly unknown[];
  readonly count: number;
} {
  if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype)
    throw new Error("help.agentStart.commands must be an array of commands.");
  const lengthDescriptor = Object.getOwnPropertyDescriptor(raw, "length");
  if (
    !lengthDescriptor ||
    !Object.hasOwn(lengthDescriptor, "value") ||
    typeof lengthDescriptor.value !== "number"
  )
    throw new Error("help.agentStart.commands must be an array of commands.");
  const count = lengthDescriptor.value;
  if (count === 0)
    throw new Error(
      "help.agentStart.commands must contain at least one entry.",
    );
  if (count > maxAgentStartEntries)
    throw new Error(
      `help.agentStart.commands must contain at most ${String(maxAgentStartEntries)} entries.`,
    );
  if (Reflect.ownKeys(raw).length !== count + 1)
    throw new Error(
      "help.agentStart.commands must be a dense array with no extra properties.",
    );
  return { items: raw, count };
}

function validateAgentStartCommands(
  raw: unknown,
): readonly [ValidatedAgentStartCommand, ...ValidatedAgentStartCommand[]] {
  const { items, count } = readAgentStartCommandsLength(raw);
  const entries: ValidatedAgentStartCommand[] = [];
  for (let index = 0; index < count; index++)
    entries.push(validateAgentStartCommandEntry(items, index));
  const [first, ...rest] = entries;
  if (first === undefined)
    throw new Error(
      "help.agentStart.commands must contain at least one entry.",
    );
  return Object.freeze([first, ...rest]);
}

function readAgentStartFields(raw: Record<string, unknown>): {
  readonly note: unknown;
  readonly commands: unknown;
} {
  let note: unknown = undefined;
  let commands: unknown = undefined;
  for (const key of Reflect.ownKeys(raw)) {
    if (typeof key !== "string" || (key !== "note" && key !== "commands"))
      throw new Error(`help.agentStart has unknown key ${String(key)}.`);
    const value = readOwnDataProperty(raw, key, "help.agentStart");
    if (key === "note") note = value;
    else commands = value;
  }
  return { note, commands };
}

function validateAgentStart(raw: unknown): ValidatedAgentStart | undefined {
  if (raw === undefined) return undefined;
  if (!record(raw))
    throw new Error(
      "help.agentStart must be a plain object, or be left undefined.",
    );
  const fields = readAgentStartFields(raw);
  const note = validateAgentStartNote(fields.note);
  const commands = validateAgentStartCommands(fields.commands);
  return Object.freeze({
    ...(note === undefined ? {} : { note }),
    commands,
  });
}

function readHelpFields(rawHelp: Record<string, unknown>): {
  readonly summary: unknown;
  readonly agentStart: unknown;
} {
  let summary: unknown = undefined;
  let agentStart: unknown = undefined;
  for (const key of Reflect.ownKeys(rawHelp)) {
    if (typeof key !== "string" || (key !== "summary" && key !== "agentStart"))
      throw new Error(`help has unknown key ${String(key)}.`);
    const value = readOwnDataProperty(rawHelp, key, "help");
    if (key === "summary") summary = value;
    else agentStart = value;
  }
  return { summary, agentStart };
}

export function validateContractHelp(
  spec: unknown,
): ValidatedContractHelp | undefined {
  if (typeof spec !== "object" || spec === null) return undefined;
  const descriptor = Object.getOwnPropertyDescriptor(spec, "help");
  if (descriptor === undefined) return undefined;
  if (!descriptor.enumerable || !Object.hasOwn(descriptor, "value"))
    throw new Error("help must be an own data property.");
  const rawHelp: unknown = descriptor.value;
  if (rawHelp === undefined) return undefined;
  if (!record(rawHelp))
    throw new Error("help must be a plain object, or be left undefined.");
  const fields = readHelpFields(rawHelp);
  const summary = validateHelpSummary(fields.summary);
  const agentStart = validateAgentStart(fields.agentStart);
  if (summary === undefined && agentStart === undefined) return undefined;
  return Object.freeze({
    ...(summary === undefined ? {} : { summary }),
    ...(agentStart === undefined ? {} : { agentStart }),
  });
}
