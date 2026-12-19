import type { ValidatedPlain, PlainEnvelope } from "./declarations.ts";
import { freeze } from "./stations.ts";
import type { Diagnostics, Envelope } from "./types.ts";
import {
  defaultColumns,
  rootHelpUsage,
  unsafeHelpCharacters,
} from "./validation/help.ts";
import type { Columns } from "./validation/help.ts";
import { record } from "./validation/primitives.ts";
import { contractVersion } from "./validation/version.ts";

const helpIndent = 2;
const helpGap = 2;
const minDescriptionWidth = 20;

type NonEmpty<T> = readonly [T, ...T[]];
type HelpCommand = {
  readonly route: string;
  readonly summary: string;
  readonly group: string | undefined;
};
type HelpRow = {
  readonly label: string;
  readonly summary: string;
};
type HelpSection = {
  readonly heading: string;
  readonly rows: NonEmpty<HelpRow>;
};
type AgentStartView = {
  readonly note: string | undefined;
  readonly commands: NonEmpty<HelpRow>;
};
type HelpView = {
  readonly scope: "root" | "prefix";
  readonly usage: string;
  readonly summary: string;
  readonly agentStart: AgentStartView | undefined;
  readonly commands: readonly HelpCommand[];
  readonly options: readonly HelpRow[];
};

const unsafeRun = new RegExp(`[${unsafeHelpCharacters}]+`, "gu");
const unsafeCharacter = new RegExp(`[${unsafeHelpCharacters}]`, "gu");
const lineCharacterLimit = 2_000;
const plainLineLimit = 1_000;
const plainCharacterLimit = 100_000;

function oneLine(value: string): string {
  return value.replace(unsafeRun, " ").trim().slice(0, lineCharacterLimit);
}

function plainLine(value: string): string {
  return value
    .replace(unsafeCharacter, " ")
    .slice(0, lineCharacterLimit)
    .trimEnd();
}

function texts(value: unknown, key: string): string {
  return record(value) && typeof value[key] === "string"
    ? oneLine(value[key])
    : "";
}

function list(value: unknown, key: string): readonly unknown[] {
  if (!record(value) || !Object.hasOwn(value, key)) return [];
  const entry: unknown = value[key];
  return Array.isArray(entry) ? entry : [];
}

function route(value: unknown): string {
  return list(value, "route")
    .map((token) => (typeof token === "string" ? oneLine(token) : ""))
    .join(" ");
}

function optionalText(value: unknown, key: string): string | undefined {
  if (!record(value) || !Object.hasOwn(value, key)) return undefined;
  const entry: unknown = value[key];
  if (typeof entry !== "string") return undefined;
  const cleaned = oneLine(entry);
  return cleaned.length > 0 ? cleaned : undefined;
}

function compareAscii(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function toNonEmpty<T>(items: readonly T[]): NonEmpty<T> | undefined {
  const [first, ...rest] = items;
  return first === undefined ? undefined : [first, ...rest];
}

function parseAgentStart(data: unknown): AgentStartView | undefined {
  if (!record(data) || !Object.hasOwn(data, "agentStart")) return undefined;
  const raw: unknown = data.agentStart;
  if (!record(raw)) return undefined;
  const rows: HelpRow[] = list(raw, "commands").flatMap((item) => {
    const label = texts(item, "command");
    const summary = texts(item, "summary");
    return label.length > 0 && summary.length > 0 ? [{ label, summary }] : [];
  });
  const commands = toNonEmpty(rows);
  if (commands === undefined) return undefined;
  return {
    note: optionalText(raw, "note"),
    commands,
  };
}

function parseHelpView(cli: string, data: unknown): HelpView {
  const usage = texts(data, "usage");
  const scope: "root" | "prefix" =
    usage !== rootHelpUsage(oneLine(cli)) ? "prefix" : "root";
  const commands: HelpCommand[] = list(data, "commands").map((item) => ({
    route: route(item),
    summary: texts(item, "summary"),
    group: optionalText(item, "group"),
  }));
  const options: HelpRow[] = list(data, "options").map((item) => {
    const valueName = texts(item, "valueName");
    const name = texts(item, "name");
    return {
      label: valueName ? `${name} <${valueName}>` : name,
      summary: texts(item, "summary"),
    };
  });
  return {
    scope,
    usage,
    summary: texts(data, "summary"),
    agentStart: scope === "root" ? parseAgentStart(data) : undefined,
    commands,
    options,
  };
}

function firstRouteWord(routeText: string): string {
  const space = routeText.indexOf(" ");
  return space < 0 ? routeText : routeText.slice(0, space);
}

function titleCase(word: string): string {
  const first = word.slice(0, 1);
  return `${first.toUpperCase()}${word.slice(1)}`;
}

function sortedSection(
  heading: string,
  rows: readonly HelpRow[],
): HelpSection | undefined {
  const sorted = [...rows].sort((left, right) =>
    compareAscii(left.label, right.label),
  );
  const nonEmpty = toNonEmpty(sorted);
  return nonEmpty === undefined ? undefined : { heading, rows: nonEmpty };
}

function pushGrouped(
  map: Map<string, HelpRow[]>,
  key: string,
  row: HelpRow,
): void {
  const existing = map.get(key);
  if (existing) existing.push(row);
  else map.set(key, [row]);
}

function sectionsFromMap(
  groups: ReadonlyMap<string, readonly HelpRow[]>,
  headingFor: (key: string) => string,
): readonly HelpSection[] {
  const sections: HelpSection[] = [];
  for (const key of [...groups.keys()].sort(compareAscii)) {
    const section = sortedSection(headingFor(key), groups.get(key) ?? []);
    if (section) sections.push(section);
  }
  return sections;
}

function countSubjects(
  commands: readonly HelpCommand[],
): ReadonlyMap<string, number> {
  const counts = new Map<string, number>();
  for (const item of commands) {
    const subject = firstRouteWord(item.route);
    if (subject.length > 0) counts.set(subject, (counts.get(subject) ?? 0) + 1);
  }
  return counts;
}

function groupUndeclared(
  undeclared: readonly HelpCommand[],
  declared: Map<string, HelpRow[]>,
): readonly HelpSection[] {
  const counts = countSubjects(undeclared);
  const subjects = new Map<string, HelpRow[]>();
  const singletons: HelpRow[] = [];
  for (const item of undeclared) {
    const subject = firstRouteWord(item.route);
    const row: HelpRow = { label: item.route, summary: item.summary };
    const sharedSubject = subject.length > 0 && (counts.get(subject) ?? 0) >= 2;
    const heading = sharedSubject ? titleCase(subject) : "Commands";
    if (declared.has(heading)) pushGrouped(declared, heading, row);
    else if (sharedSubject) pushGrouped(subjects, subject, row);
    else singletons.push(row);
  }
  const fallback = sortedSection("Commands", singletons);
  return [
    ...sectionsFromMap(subjects, titleCase),
    ...(fallback === undefined ? [] : [fallback]),
  ];
}

function groupUndeclaredScoped(
  undeclared: readonly HelpCommand[],
  declared: Map<string, HelpRow[]>,
): readonly HelpSection[] {
  const rows: HelpRow[] = [];
  for (const item of undeclared) {
    const row: HelpRow = { label: item.route, summary: item.summary };
    if (declared.has("Commands")) pushGrouped(declared, "Commands", row);
    else rows.push(row);
  }
  const fallback = sortedSection("Commands", rows);
  return fallback === undefined ? [] : [fallback];
}

function groupCommands(
  commands: readonly HelpCommand[],
  scope: "root" | "prefix",
): readonly HelpSection[] {
  const declared = new Map<string, HelpRow[]>();
  const undeclared: HelpCommand[] = [];
  for (const item of commands) {
    if (item.group !== undefined)
      pushGrouped(declared, item.group, {
        label: item.route,
        summary: item.summary,
      });
    else undeclared.push(item);
  }
  const fallbackSections =
    scope === "prefix"
      ? groupUndeclaredScoped(undeclared, declared)
      : groupUndeclared(undeclared, declared);
  return [
    ...sectionsFromMap(declared, (heading) => heading),
    ...fallbackSections,
  ];
}

function splitLongWord(word: string, width: number): readonly string[] {
  const parts: string[] = [];
  for (let offset = 0; offset < word.length; offset += width)
    parts.push(word.slice(offset, offset + width));
  return parts;
}

function wrapText(text: string, width: number): NonEmpty<string> {
  const limit = Math.max(1, width);
  const words = text
    .split(/\s+/u)
    .filter((word) => word.length > 0)
    .flatMap((word) =>
      word.length > limit ? splitLongWord(word, limit) : [word],
    );
  const [first, ...rest] = words;
  if (first === undefined) return [""];
  const lines: string[] = [];
  let current = first;
  for (const word of rest) {
    if (current.length + 1 + word.length <= limit)
      current = `${current} ${word}`;
    else {
      lines.push(current);
      current = word;
    }
  }
  lines.push(current);
  return toNonEmpty(lines) ?? [""];
}

function formatRow(
  row: HelpRow,
  layout: {
    readonly columnWidth: number;
    readonly descriptionWidth: number;
    readonly indent: string;
    readonly gap: string;
    readonly continuation: string;
  },
): readonly string[] {
  const wrapped = wrapText(row.summary, layout.descriptionWidth);
  if (row.label.length > layout.columnWidth) {
    const labelLine = `${layout.indent}${row.label}`.trimEnd();
    return wrapped[0] === ""
      ? [labelLine]
      : [labelLine, ...wrapped.map((line) => `${layout.continuation}${line}`)];
  }
  const [first, ...rest] = wrapped;
  const head =
    first === ""
      ? `${layout.indent}${row.label}`.trimEnd()
      : `${layout.indent}${row.label.padEnd(layout.columnWidth)}${layout.gap}${first}`;
  return [head, ...rest.map((line) => `${layout.continuation}${line}`)];
}

function formatRows(
  rows: NonEmpty<HelpRow>,
  columns: Columns,
): readonly string[] {
  const maxLabel = Math.max(...rows.map((row) => row.label.length));
  const maxColumnWidth = Math.max(
    1,
    columns - helpIndent - helpGap - minDescriptionWidth,
  );
  const columnWidth = Math.min(maxLabel, maxColumnWidth);
  const descriptionStart = helpIndent + columnWidth + helpGap;
  const layout = {
    columnWidth,
    descriptionWidth: Math.max(1, columns - descriptionStart),
    indent: " ".repeat(helpIndent),
    gap: " ".repeat(helpGap),
    continuation: " ".repeat(descriptionStart),
  };
  return rows.flatMap((row) => formatRow(row, layout));
}

function formatSection(
  section: HelpSection,
  columns: Columns,
): readonly string[] {
  return [`${section.heading}:`, ...formatRows(section.rows, columns)];
}

function formatAgentStart(
  agentStart: AgentStartView,
  columns: Columns,
): readonly string[] {
  const indent = " ".repeat(helpIndent);
  const width = Math.max(1, columns - helpIndent);
  const noteLines =
    agentStart.note === undefined
      ? []
      : wrapText(agentStart.note, width).map((line) => `${indent}${line}`);
  return [
    "Start here (for AI agents):",
    ...noteLines,
    ...formatRows(agentStart.commands, columns),
  ];
}

function help(cli: string, data: unknown, columns: Columns): string[] {
  const view = parseHelpView(cli, data);
  const lines: string[] = [`Usage: ${view.usage}`];
  if (view.summary.length > 0) lines.push(...wrapText(view.summary, columns));
  if (view.agentStart !== undefined)
    lines.push("", ...formatAgentStart(view.agentStart, columns));
  for (const section of groupCommands(view.commands, view.scope))
    lines.push("", ...formatSection(section, columns));
  const options = toNonEmpty(view.options);
  if (options)
    lines.push(
      "",
      ...formatSection({ heading: "Options", rows: options }, columns),
    );
  return lines;
}

function version(cli: string, data: unknown): string[] {
  const name = texts(data, "cli") || oneLine(cli);
  const declared = texts(data, "version");
  return [
    declared
      ? `${name} ${declared} (kernel contract ${contractVersion})`
      : `${name} version not declared (kernel contract ${contractVersion})`,
  ];
}

function discovery(data: unknown): string[] {
  return [
    `Contract ${texts(data, "contractVersion")}`,
    "Commands:",
    ...list(data, "commands").map(
      (item) =>
        `  ${texts(item, "commandIdentity")} (${texts(item, "effectClass")})  ${texts(item, "summary")}`,
    ),
  ];
}

function fullDiscovery(data: unknown): string[] {
  return [
    `Contract ${texts(data, "contractVersion")}`,
    "Commands:",
    ...list(data, "commands").map((entry) => {
      const item = record(entry) ? entry.command : undefined;
      return `  ${texts(item, "commandIdentity")} (${texts(item, "effectClass")})  ${texts(item, "summary")}`;
    }),
  ];
}

function numeral(value: unknown, key: string): string {
  return record(value) && typeof value[key] === "number"
    ? oneLine(String(value[key]))
    : "";
}

function strings(value: unknown, key: string): string[] {
  return list(value, key).map((item) =>
    typeof item === "string" ? oneLine(item) : "",
  );
}

function valueWords(value: unknown): string {
  if (!record(value)) return "";
  if (value.kind === "integer")
    return `integer, ${numeral(value, "minimum")} to ${numeral(value, "maximum")}`;
  const choices = strings(value, "choices");
  if (choices.length > 0) return choices.join("|");
  const pattern = texts(value, "pattern");
  return `string, length ${numeral(value, "minLength")} to ${numeral(value, "maxLength")}${pattern ? `, pattern ${pattern}` : ""}`;
}

function slot(item: unknown): string {
  const words = valueWords(record(item) ? item.value : undefined);
  const aliases = strings(item, "aliases").map((alias) => `, ${alias}`);
  const presence =
    record(item) && item.required === true ? "required" : "optional";
  const repeatable =
    record(item) && item.repeatable === true ? ", repeatable" : "";
  return `  ${texts(item, "name")}${aliases.join("")}${words ? ` <${words}>` : ""}  ${presence}${repeatable}  ${texts(item, "summary")}`;
}

function commandDiscovery(data: unknown): string[] {
  const command = record(data) ? data.command : undefined;
  const input = record(data) ? data.input : undefined;
  const slotArguments = list(input, "arguments");
  const options = list(input, "options");
  return [
    `${texts(command, "commandIdentity")} (${texts(command, "effectClass")})`,
    texts(command, "summary"),
    `Route: ${route(command)}`,
    ...(slotArguments.length > 0
      ? ["Arguments:", ...slotArguments.map(slot)]
      : []),
    "Options:",
    ...(options.length > 0 ? options.map(slot) : ["  (none)"]),
    "Possible results:",
    ...list(data, "stations").map(
      (item) =>
        `  ${texts(item, "outcome")} ${texts(item, "causeCode")}  ${texts(item, "trigger")}`,
    ),
  ];
}

export type HumanWrite = {
  readonly stream: "stdout" | "stderr";
  readonly text: string;
};

const capacityWords =
  "no log file (capacity: the diagnostics log folder reached its own limit, not the disk, or another run held its allocation lock). Wait for other runs to finish, or delete old logs and their markers in the diagnostics folder.";

function diagnosticsWords(status: Diagnostics): string {
  if (status.status === "unavailable") {
    const file = status.trusted.file;
    return typeof file === "string"
      ? `unavailable (${status.reason}); log file ${file}`
      : `unavailable (${status.reason})`;
  }
  if (status.file === null) {
    if (status.sinkFailure === null) return "no log file";
    if (status.sinkFailure === "capacity") return capacityWords;
    return `no log file (${status.sinkFailure})`;
  }
  return status.sinkFailure === null
    ? status.file
    : `${status.file} (incomplete: ${status.sinkFailure})`;
}

function nothingToLookAt(status: Diagnostics): boolean {
  return (
    status.status === "available" &&
    status.file === null &&
    status.sinkFailure === null &&
    status.droppedRecords === 0 &&
    status.unflushedRecords === 0 &&
    status.truncatedRecords === 0 &&
    status.countsComplete
  );
}

function diagnosticsLine(
  status: Diagnostics | undefined,
  outcome: Envelope["result"]["outcome"],
): readonly HumanWrite[] {
  return status && !(outcome === "success" && nothingToLookAt(status))
    ? [
        {
          stream: "stdout",
          text: `Diagnostics: ${oneLine(diagnosticsWords(status))}\n`,
        },
      ]
    : [];
}

export function renderHuman(
  cli: string,
  envelope: Envelope,
  plain?: ValidatedPlain,
  columns: Columns = defaultColumns,
): readonly HumanWrite[] {
  return [
    resultText(cli, envelope, plain, columns),
    ...diagnosticsLine(envelope.diagnostics, envelope.result.outcome),
  ];
}

function bounded(lines: readonly string[]): readonly string[] {
  const shown: string[] = [];
  let characters = 0;
  for (const line of lines) {
    const filtered = plainLine(line);
    if (shown.length === plainLineLimit) break;
    if (characters + filtered.length > plainCharacterLimit) break;
    shown.push(filtered);
    characters += filtered.length;
  }
  const hidden = lines.length - shown.length;
  return hidden === 0
    ? shown
    : [
        ...shown,
        `(${String(hidden)} more lines not shown; the --json result carries every fact.)`,
      ];
}

function plainEnvelope(envelope: Envelope): PlainEnvelope {
  const copy = structuredClone(envelope);
  return freeze({
    contractVersion: copy.contractVersion,
    message: copy.message,
    availablePaths: copy.availablePaths,
    result: copy.result,
  });
}

function returnedLines(value: unknown): readonly string[] | undefined {
  if (value instanceof Promise) {
    value.catch(() => undefined);
    return undefined;
  }
  if (!Array.isArray(value)) return undefined;
  const lines: string[] = [];
  for (let index = 0; index < value.length; index++) {
    const line: unknown = value[index];
    if (typeof line !== "string") return undefined;
    lines.push(line);
  }
  return lines;
}

function plainLines(
  plain: ValidatedPlain,
  envelope: Envelope,
): readonly string[] | undefined {
  try {
    const lines = returnedLines(plain(plainEnvelope(envelope)));
    return lines && bounded(lines);
  } catch {
    return undefined;
  }
}

function successLines(
  cli: string,
  envelope: Envelope,
  plain: ValidatedPlain | undefined,
  columns: Columns,
): string[] {
  const { commandIdentity, data } = envelope.result;
  if (commandIdentity === `${cli}.help`) return help(cli, data, columns);
  if (commandIdentity === `${cli}.version`) return version(cli, data);
  if (commandIdentity === `${cli}.discovery`) return discovery(data);
  if (commandIdentity === `${cli}.full-discovery`) return fullDiscovery(data);
  if (commandIdentity === `${cli}.command-discovery`)
    return commandDiscovery(data);
  const body = plain ? plainLines(plain, envelope) : undefined;
  if (body) return [oneLine(envelope.message), ...body];
  return [
    oneLine(envelope.message),
    ...(data === null ? [] : [JSON.stringify(data, null, 2)]),
  ];
}

const repairPrefix = "Repair:";

function failureText(cli: string, envelope: Envelope): string {
  const { result } = envelope;
  const message = oneLine(envelope.message);
  const first = `${oneLine(cli)}: ${message} [${result.causeCode}]`;
  if (message.includes(repairPrefix) || result.repairAction === null)
    return `${first}\n`;
  const repair = oneLine(result.repairAction);
  return repair.length > 0
    ? `${first}\n${repairPrefix} ${repair}\n`
    : `${first}\n`;
}

function resultText(
  cli: string,
  envelope: Envelope,
  plain: ValidatedPlain | undefined,
  columns: Columns,
): HumanWrite {
  if (envelope.result.outcome !== "success")
    return { stream: "stderr", text: failureText(cli, envelope) };
  const lines = successLines(cli, envelope, plain, columns);
  return { stream: "stdout", text: `${lines.join("\n")}\n` };
}
