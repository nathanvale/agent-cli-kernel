import { lstatSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import type { commonCauses } from "agent-cli-kernel";
import type { causes } from "./helper/causes.ts";
import { at, listOf, parsedJson } from "./helper/json.ts";
import {
  cli,
  readIndex,
  readStepEvidence,
  verificationRun,
} from "./helper/place.ts";
import type { Environment, Ran } from "./process-runner.ts";
import { ownedVariable, scenarioSettings } from "./scenario-settings.ts";
import type { ScenarioEntry } from "./scenario-settings.ts";
import type { Checked, Failure } from "./verify.ts";

const scenariosSchema = "verify-scenarios/1";
const summaryFile = "summary.json";

export type Check = (
  argv: readonly string[],
  environment: Environment,
) => Promise<Checked>;

export type Write = {
  readonly stream: "stdout" | "stderr";
  readonly text: string;
};

export type Ending = {
  readonly exit: number;
  readonly writes: readonly Write[];
};

export type Said = {
  readonly exitCode: number | null;
  readonly causeCode: string | null;
  readonly message: string;
};

export type StationRow = {
  readonly command: string;
  readonly cause: string;
  readonly state: "swept" | "driven" | "owed";
  readonly by: string | null;
};

export type FirstUnmet = {
  readonly step: string;
  readonly unmet: readonly string[];
  readonly evidence: string;
};

export type Verdict = "met" | "unmet" | "untrusted";

export type ScenarioOutcome = {
  readonly scenario: string;
  readonly target: string;
  readonly runFolder: string;
  readonly verdict: Verdict;
  readonly launch: Said | null;
  readonly drive: Said | null;
  readonly report: Said | null;
  readonly cleanup: Said | null;
  readonly firstUnmet: FirstUnmet | null;
  readonly failures: readonly Failure[];
  readonly stations: readonly StationRow[];
};

export type CommandCount = {
  readonly command: string;
  readonly driven: number;
  readonly swept: number;
  readonly owed: number;
};

type Summary = {
  readonly schema: string;
  readonly runsFolder: string;
  readonly met: number;
  readonly unmet: number;
  readonly untrusted: number;
  readonly scenarios: readonly ScenarioOutcome[];
  readonly stations: readonly StationRow[];
  readonly commands: readonly CommandCount[];
};

const states = ["driven", "swept", "owed"] as const;

function said(ran: Ran): Said {
  const envelope = parsedJson(ran.stdout.trimEnd());
  const cause = at(envelope, "result", "causeCode");
  const message = at(envelope, "message");
  return {
    exitCode: ran.exitCode,
    causeCode: typeof cause === "string" ? cause : null,
    message: typeof message === "string" ? message : "",
  };
}

function saidOf(ran: Ran | undefined): Said | null {
  return ran === undefined ? null : said(ran);
}

function stationRows(ran: Ran): readonly StationRow[] {
  const rows = listOf(
    at(parsedJson(ran.stdout.trimEnd()), "result", "data", "stations"),
  );
  return rows.flatMap((row) => {
    const command = at(row, "command");
    const cause = at(row, "cause");
    const state = states.find((name) => name === at(row, "state"));
    const by = at(row, "by");
    return typeof command === "string" &&
      typeof cause === "string" &&
      state !== undefined
      ? [{ command, cause, state, by: typeof by === "string" ? by : null }]
      : [];
  });
}

function firstUnmet(runFolder: string): FirstUnmet | null {
  const place = verificationRun(runFolder);
  const read = readIndex(place);
  if (read.kind !== "read") return null;
  const row = read.steps.find((step) => step.verdict === "unmet");
  if (row === undefined) return null;
  const file = readStepEvidence(place, row);
  const unmet =
    file.kind === "read"
      ? listOf(at(parsedJson(file.bytes.toString("utf8")), "unmet")).map(String)
      : [];
  return { step: row.step, unmet, evidence: join(place.evidence, row.file) };
}

function named(
  scenario: string,
  command: string,
  failures: readonly Failure[],
): readonly Failure[] {
  return failures.map((failure) => ({
    id: failure.id,
    detail: `scenario ${scenario}, ${command}: ${failure.detail}`,
  }));
}

async function driveOne(
  entry: ScenarioEntry,
  runFolder: string,
  check: Check,
): Promise<ScenarioOutcome> {
  const failures: Failure[] = [];
  const stateEnvironment = {
    ...entry.environment,
    [ownedVariable]: join(runFolder, "scratch", "state"),
  };
  const step = async (
    command: string,
    argv: readonly string[],
    environment: Environment,
  ): Promise<Ran | undefined> => {
    const checked = await check([command, ...argv], environment);
    if (checked.kind === "trusted") return checked.helper;
    failures.push(...named(entry.name, command, checked.failures));
    return undefined;
  };
  const outcome = {
    scenario: entry.name,
    target: entry.target,
    runFolder,
    launch: null,
    drive: null,
    report: null,
    cleanup: null,
    firstUnmet: null,
    stations: [],
  };
  const launch = await step(
    "launch",
    [runFolder, entry.target],
    entry.environment,
  );
  if (launch?.exitCode !== 0)
    return {
      ...outcome,
      verdict: launch === undefined ? "untrusted" : "unmet",
      launch: saidOf(launch),
      failures,
    };
  const drive = await step("drive", [runFolder, entry.file], stateEnvironment);
  const report = await step("report", [runFolder], stateEnvironment);
  const cleanup = await step("cleanup", [runFolder], stateEnvironment);
  const met = drive?.exitCode === 0;
  return {
    ...outcome,
    verdict: failures.length > 0 ? "untrusted" : met ? "met" : "unmet",
    launch: said(launch),
    drive: saidOf(drive),
    report: saidOf(report),
    cleanup: saidOf(cleanup),
    firstUnmet: met ? null : firstUnmet(runFolder),
    failures,
    stations: report?.exitCode === 0 ? stationRows(report) : [],
  };
}

export function unionOf(
  outcomes: readonly ScenarioOutcome[],
): readonly StationRow[] {
  const union = new Map<string, StationRow>();
  for (const outcome of outcomes)
    for (const row of outcome.stations) {
      const key = `${row.command}\u0000${row.cause}`;
      const held = union.get(key);
      if (
        held === undefined ||
        states.indexOf(row.state) < states.indexOf(held.state)
      )
        union.set(key, {
          ...row,
          by:
            row.state === "driven"
              ? `${outcome.scenario}: ${String(row.by)}`
              : row.by,
        });
    }
  return [...union.values()].toSorted((left, right) => {
    const key = (row: StationRow) => `${row.command}\u0000${row.cause}`;
    return key(left) < key(right) ? -1 : key(left) > key(right) ? 1 : 0;
  });
}

export function commandCounts(
  stations: readonly StationRow[],
): readonly CommandCount[] {
  const commands = [...new Set(stations.map((row) => row.command))].toSorted();
  return commands.map((command) => {
    const rows = stations.filter((row) => row.command === command);
    const count = (state: StationRow["state"]) =>
      rows.filter((row) => row.state === state).length;
    return {
      command,
      driven: count("driven"),
      swept: count("swept"),
      owed: count("owed"),
    };
  });
}

function refusal(
  json: boolean,
  exit: number,
  causeCode: string,
  message: string,
): Ending {
  return {
    exit,
    writes: [
      json
        ? {
            stream: "stdout",
            text: `${JSON.stringify({ schema: scenariosSchema, ok: false, exitCode: exit, causeCode, message, data: null })}\n`,
          }
        : { stream: "stderr", text: `${cli}: ${message}\n` },
    ],
  };
}

function runsFolderProblem(folder: string): string | undefined {
  let entries: readonly string[];
  try {
    if (!lstatSync(folder).isDirectory()) return `${folder} is not a folder.`;
    entries = readdirSync(folder);
  } catch (error) {
    if (at(error, "code") === "ENOENT") return undefined;
    return `${folder} cannot be read: ${error instanceof Error ? error.message : String(error)}`;
  }
  return entries.length > 0 ? `${folder} is not empty.` : undefined;
}

function usage(self: string): string {
  return `Usage: ${self} drive-scenarios <settings file> <runs folder> [--json]`;
}

function arguments_(args: readonly string[]) {
  const json = args.includes("--json");
  const words = args.filter((word) => word !== "--json");
  const option = words.find((word) => word.startsWith("-"));
  return { json, option, positionals: words };
}

function summaryLines(summary: Summary): readonly string[] {
  return summary.scenarios.map((outcome) => {
    if (outcome.verdict === "met")
      return `met ${outcome.scenario}: ${outcome.drive?.message ?? ""}`;
    if (outcome.verdict === "untrusted")
      return `untrusted ${outcome.scenario}: ${outcome.failures.map((failure) => failure.id).join(", ")}`;
    if (outcome.firstUnmet !== null)
      return `unmet ${outcome.scenario}: first unmet step ${outcome.firstUnmet.step} at ${outcome.firstUnmet.unmet.join(", ")}. Evidence: ${outcome.firstUnmet.evidence}`;
    const first = outcome.drive ?? outcome.launch;
    return `unmet ${outcome.scenario}: ${first?.message ?? "the helper said nothing"}`;
  });
}

function counted(stations: readonly StationRow[]): string {
  const count = (state: StationRow["state"]) =>
    String(stations.filter((row) => row.state === state).length);
  return `Stations: ${count("swept")} swept, ${count("driven")} driven, ${count("owed")} owed.`;
}

export async function driveScenarios(
  args: readonly string[],
  cwd: string,
  self: string,
  check: Check,
  untrustedExit: (failures: readonly Failure[]) => number,
  failureLine: (failure: Failure) => string,
): Promise<Ending> {
  const given = arguments_(args);
  if (given.option !== undefined || given.positionals.length !== 2)
    return refusal(given.json, 2, "USAGE", usage(self));
  const [settingsPath = "", runsPath = ""] = given.positionals;
  const settings = scenarioSettings(settingsPath, cwd);
  if (settings.kind === "refused")
    return refusal(given.json, 3, "DOMAIN_VERIFY_SETTINGS", settings.message);
  const runsFolder = resolve(cwd, runsPath);
  const problem = runsFolderProblem(runsFolder);
  if (problem !== undefined)
    return refusal(
      given.json,
      3,
      "DOMAIN_VERIFY_RUN_EXISTS",
      `The runs folder must be new or empty: ${problem}`,
    );
  mkdirSync(runsFolder, { recursive: true });
  const outcomes = await Promise.all(
    settings.scenarios.map((entry) =>
      driveOne(entry, join(runsFolder, entry.name), check),
    ),
  );
  const summary = summarised(outcomes, runsFolder);
  const summaryPath = join(runsFolder, summaryFile);
  writeFileSync(summaryPath, `${JSON.stringify(summary, null, 2)}\n`, {
    flag: "wx",
  });
  return ended(summary, summaryPath, given.json, untrustedExit, failureLine);
}

function summarised(
  outcomes: readonly ScenarioOutcome[],
  runsFolder: string,
): Summary {
  const stations = unionOf(outcomes);
  const count = (verdict: Verdict) =>
    outcomes.filter((outcome) => outcome.verdict === verdict).length;
  return {
    schema: scenariosSchema,
    runsFolder,
    met: count("met"),
    unmet: count("unmet"),
    untrusted: count("untrusted"),
    scenarios: outcomes,
    stations,
    commands: commandCounts(stations),
  };
}

function ended(
  summary: Summary,
  summaryPath: string,
  json: boolean,
  untrustedExit: (failures: readonly Failure[]) => number,
  failureLine: (failure: Failure) => string,
): Ending {
  const outcomes = summary.scenarios;
  const failures = outcomes.flatMap((outcome) => outcome.failures);
  const exit =
    failures.length > 0 ? untrustedExit(failures) : summary.unmet > 0 ? 3 : 0;
  const causeCode =
    failures.length > 0
      ? "UNTRUSTED"
      : exit === 0
        ? ("SUCCESS_COMPLETED" satisfies keyof typeof commonCauses)
        : ("DOMAIN_VERIFY_EXPECTATION_UNMET" satisfies keyof typeof causes);
  const message = `${String(summary.met)} of ${String(outcomes.length)} scenarios met. ${counted(summary.stations)} Summary: ${summaryPath}.`;
  if (json)
    return {
      exit,
      writes: [
        {
          stream: "stdout",
          text: `${JSON.stringify({ schema: scenariosSchema, ok: exit === 0, exitCode: exit, causeCode, message, data: summary })}\n`,
        },
      ],
    };
  const lines = [...summaryLines(summary), message].join("\n");
  return {
    exit,
    writes: [
      ...failures.map((failure) => ({
        stream: "stderr" as const,
        text: failureLine(failure),
      })),
      { stream: exit === 0 ? "stdout" : "stderr", text: `${lines}\n` },
    ],
  };
}
