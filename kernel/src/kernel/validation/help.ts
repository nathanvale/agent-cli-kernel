import type {
  ProcessHostEnvironment,
  TerminalAdapter,
} from "../process-types.ts";
import { record } from "./primitives.ts";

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

declare const agentStartLineBrand: unique symbol;
export type AgentStartLine = string & { readonly [agentStartLineBrand]: true };
export type AgentStartBlock = readonly [AgentStartLine, ...AgentStartLine[]];
const maxAgentStartEntries = 8;
const maxAgentStartLineLength = 160;

export type ContractHelpInput = {
  readonly summary?: string;
  readonly agentStart?: readonly string[];
};

export type ValidatedContractHelp = {
  readonly summary?: HelpSummary;
  readonly agentStart?: AgentStartBlock;
};

function isHelpSummary(value: unknown): value is HelpSummary {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= maxHelpSummaryLength &&
    value === value.trim() &&
    !unsafeGroupCharacters.test(value)
  );
}

function isAgentStartLine(value: unknown): value is AgentStartLine {
  return (
    typeof value === "string" &&
    value.length >= 1 &&
    value.length <= maxAgentStartLineLength &&
    value === value.trim() &&
    !unsafeGroupCharacters.test(value)
  );
}

function validateHelpSummary(summary: unknown): HelpSummary | undefined {
  if (summary === undefined) return undefined;
  if (typeof summary !== "string")
    throw new Error("help.summary must be a string, or be left undefined.");
  if (summary.length === 0 || summary !== summary.trim())
    throw new Error("help.summary must be trimmed and non-empty.");
  if (summary.length > maxHelpSummaryLength)
    throw new Error(
      `help.summary must be at most ${String(maxHelpSummaryLength)} characters.`,
    );
  if (unsafeGroupCharacters.test(summary))
    throw new Error(
      "help.summary cannot contain control or format characters.",
    );
  if (isHelpSummary(summary)) return summary;
  throw new Error("help.summary is not a valid help summary.");
}

function validateAgentStartEntry(
  raw: readonly unknown[],
  index: number,
): AgentStartLine {
  const label = `help.agentStart[${String(index)}]`;
  const descriptor = Object.getOwnPropertyDescriptor(raw, String(index));
  if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value"))
    throw new Error(`${label} must be an own data property.`);
  const entry: unknown = descriptor.value;
  if (typeof entry !== "string") throw new Error(`${label} must be a string.`);
  if (entry.length === 0 || entry !== entry.trim())
    throw new Error(`${label} must be trimmed and non-empty.`);
  if (entry.length > maxAgentStartLineLength)
    throw new Error(
      `${label} must be at most ${String(maxAgentStartLineLength)} characters.`,
    );
  if (unsafeGroupCharacters.test(entry))
    throw new Error(`${label} cannot contain control or format characters.`);
  if (isAgentStartLine(entry)) return entry;
  throw new Error(`${label} is not a valid agent start line.`);
}

function validateAgentStart(raw: unknown): AgentStartBlock | undefined {
  if (raw === undefined) return undefined;
  if (!Array.isArray(raw) || Object.getPrototypeOf(raw) !== Array.prototype)
    throw new Error(
      "help.agentStart must be an array of strings, or be left undefined.",
    );
  const lengthDescriptor = Object.getOwnPropertyDescriptor(raw, "length");
  if (
    !lengthDescriptor ||
    !Object.hasOwn(lengthDescriptor, "value") ||
    typeof lengthDescriptor.value !== "number"
  )
    throw new Error(
      "help.agentStart must be an array of strings, or be left undefined.",
    );
  const count = lengthDescriptor.value;
  if (count === 0)
    throw new Error("help.agentStart must contain at least one entry.");
  if (count > maxAgentStartEntries)
    throw new Error(
      `help.agentStart must contain at most ${String(maxAgentStartEntries)} entries.`,
    );
  if (Reflect.ownKeys(raw).length !== count + 1)
    throw new Error(
      "help.agentStart must be a dense array with no extra properties.",
    );
  const lines: AgentStartLine[] = [];
  for (let index = 0; index < count; index++)
    lines.push(validateAgentStartEntry(raw, index));
  const [first, ...rest] = lines;
  if (first === undefined)
    throw new Error("help.agentStart must contain at least one entry.");
  return Object.freeze([first, ...rest]);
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
    const descriptor = Object.getOwnPropertyDescriptor(rawHelp, key);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value"))
      throw new Error(`help.${key} must be an own data property.`);
    if (key === "summary") summary = descriptor.value;
    else agentStart = descriptor.value;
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
