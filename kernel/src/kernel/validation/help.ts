import type {
  ProcessHostEnvironment,
  TerminalAdapter,
} from "../process-types.ts";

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
