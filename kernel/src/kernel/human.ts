import { xdgBaseFolder } from "../shared/xdg-base.ts";
import type { ValidatedPlain, PlainEnvelope } from "./declarations.ts";
import { freeze } from "./stations.ts";
import type { Diagnostics, Envelope } from "./types.ts";
import { record } from "./validation/primitives.ts";
import { contractVersion } from "./validation/version.ts";

const unsafeCharacters = String.raw`\p{Cc}\p{Cf}\p{Zl}\p{Zp}`;
const unsafeRun = new RegExp(`[${unsafeCharacters}]+`, "gu");
const unsafeCharacter = new RegExp(`[${unsafeCharacters}]`, "gu");
const cliSegment = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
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
  return record(value) && Array.isArray(value[key]) ? value[key] : [];
}

function route(value: unknown): string {
  return list(value, "route")
    .map((token) => (typeof token === "string" ? oneLine(token) : ""))
    .join(" ");
}

function help(data: unknown): string[] {
  return [
    `Usage: ${texts(data, "usage")}`,
    texts(data, "summary"),
    "",
    "Commands:",
    ...list(data, "commands").map(
      (item) =>
        `  ${route(item)} (${texts(item, "commandIdentity")})  ${texts(item, "summary")}`,
    ),
    "",
    "Options:",
    ...list(data, "options").map((item) => {
      const valueName = texts(item, "valueName");
      return `  ${texts(item, "name")}${valueName ? ` <${valueName}>` : ""}  ${texts(item, "summary")}`;
    }),
  ];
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

function diagnosticsFolder(
  cli: string,
  environment: Readonly<Record<string, string | undefined>>,
): string | undefined {
  if (!cliSegment.test(cli)) return undefined;
  const base = xdgBaseFolder(environment, "state");
  if (base === undefined) return undefined;
  const root = base === "/" ? "" : base.replace(/\/+$/, "");
  return `${root}/my-agent-dojo/${cli}/diagnostics`;
}

function capacityWords(folder: string | undefined): string {
  if (folder === undefined)
    return "no log file (capacity: the diagnostics log folder reached its own limit, not the disk, or another run held its lock). Wait for other runs to finish, or delete old logs and their markers in the diagnostics folder.";
  return `no log file (capacity: ${folder} reached the log folder's own limit, not the disk, or another run held its lock). Wait for other runs to finish, or delete old logs and their markers in ${folder}.`;
}

function diagnosticsWords(
  status: Diagnostics,
  cli: string,
  environment: Readonly<Record<string, string | undefined>>,
): string {
  if (status.status === "unavailable") {
    const file = status.trusted.file;
    return typeof file === "string"
      ? `unavailable (${status.reason}); log file ${file}`
      : `unavailable (${status.reason})`;
  }
  if (status.file === null) {
    if (status.sinkFailure === null) return "no log file";
    if (status.sinkFailure === "capacity")
      return capacityWords(diagnosticsFolder(cli, environment));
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
  cli: string,
  status: Diagnostics | undefined,
  outcome: Envelope["result"]["outcome"],
  environment: Readonly<Record<string, string | undefined>>,
): readonly HumanWrite[] {
  return status && !(outcome === "success" && nothingToLookAt(status))
    ? [
        {
          stream: "stdout",
          text: `Diagnostics: ${oneLine(diagnosticsWords(status, cli, environment))}\n`,
        },
      ]
    : [];
}

export function renderHuman(
  cli: string,
  envelope: Envelope,
  plain?: ValidatedPlain,
  environment: Readonly<Record<string, string | undefined>> = process.env,
): readonly HumanWrite[] {
  return [
    resultText(cli, envelope, plain),
    ...diagnosticsLine(
      cli,
      envelope.diagnostics,
      envelope.result.outcome,
      environment,
    ),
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
): string[] {
  const { commandIdentity, data } = envelope.result;
  if (commandIdentity === `${cli}.help`) return help(data);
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

function resultText(
  cli: string,
  envelope: Envelope,
  plain: ValidatedPlain | undefined,
): HumanWrite {
  const result = envelope.result;
  if (result.outcome !== "success")
    return {
      stream: "stderr",
      text: `${oneLine(cli)}: ${oneLine(envelope.message)} [${result.causeCode}]\n`,
    };
  const lines = successLines(cli, envelope, plain);
  return { stream: "stdout", text: `${lines.join("\n")}\n` };
}
