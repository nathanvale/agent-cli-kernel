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
  workTreeAbove,
} from "./helper/place.ts";
import type { Environment, Ran } from "./process-runner.ts";
import { ownedVariable, scenarioSettings } from "./scenario-settings.ts";
import type { ScenarioEntry } from "./scenario-settings.ts";
import type { Checked, Failure } from "./verify.ts";

const scenariosSchema = "verify-scenarios/1";
const summaryFile = "summary.json";

export const scenarioConcurrency = 2;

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
  readonly target: string;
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

export type Verdict = "met" | "unmet" | "refused" | "untrusted" | "stopped";

export type HelperCommand = "launch" | "drive" | "report" | "cleanup";

export type ScenarioOutcome = {
  readonly scenario: string;
  readonly target: string;
  readonly runFolder: string;
  readonly verdict: Verdict;
  readonly refusedBy: HelperCommand | null;
  readonly launch: Said | null;
  readonly drive: Said | null;
  readonly report: Said | null;
  readonly cleanup: Said | null;
  readonly firstUnmet: FirstUnmet | null;
  readonly failures: readonly Failure[];
  readonly stations: readonly StationRow[];
};

export type CommandCount = {
  readonly target: string;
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
  readonly refused: number;
  readonly untrusted: number;
  readonly stopped: number;
  readonly scenarios: readonly ScenarioOutcome[];
  readonly stations: readonly StationRow[];
  readonly commands: readonly CommandCount[];
};

export type Hooks = {
  readonly check: Check;
  readonly stopped: () => boolean;
  readonly untrustedExit: (failures: readonly Failure[]) => number;
  readonly failureLine: (failure: Failure) => string;
};

const states = ["driven", "swept", "owed"] as const;
const unmetCause =
  "DOMAIN_VERIFY_EXPECTATION_UNMET" satisfies keyof typeof causes;
const existsCause = "DOMAIN_VERIFY_RUN_EXISTS" satisfies keyof typeof causes;
const workTreeCause =
  "DOMAIN_VERIFY_RUN_IN_WORK_TREE" satisfies keyof typeof causes;
const preconditionCause =
  "DOMAIN_PRECONDITION_UNMET" satisfies keyof typeof commonCauses;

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

function stationRows(target: string, ran: Ran): readonly StationRow[] {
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
      ? [
          {
            target,
            command,
            cause,
            state,
            by: typeof by === "string" ? by : null,
          },
        ]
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

type Steps = {
  readonly ran: Partial<Record<HelperCommand, Ran>>;
  readonly failures: readonly Failure[];
  readonly stopped: boolean;
};

async function runSteps(
  entry: ScenarioEntry,
  runFolder: string,
  hooks: Hooks,
): Promise<Steps> {
  const launchEnvironment = {
    ...entry.environment,
    [ownedVariable]: undefined,
  };
  const stateEnvironment = {
    ...entry.environment,
    [ownedVariable]: join(runFolder, "scratch", "state"),
  };
  const plan: readonly (readonly [
    HelperCommand,
    readonly string[],
    Environment,
  ])[] = [
    ["launch", [runFolder, entry.target], launchEnvironment],
    ["drive", [runFolder, entry.file], stateEnvironment],
    ["report", [runFolder], stateEnvironment],
    ["cleanup", [runFolder], stateEnvironment],
  ];
  const ran: Partial<Record<HelperCommand, Ran>> = {};
  const failures: Failure[] = [];
  for (const [command, argv, environment] of plan) {
    if (hooks.stopped()) return { ran, failures, stopped: true };
    const checked = await hooks.check([command, ...argv], environment);
    if (hooks.stopped()) return { ran, failures, stopped: true };
    if (checked.kind === "untrusted") {
      failures.push(...named(entry.name, command, checked.failures));
      if (command === "launch") break;
      continue;
    }
    ran[command] = checked.helper;
    if (command === "launch" && checked.helper.exitCode !== 0) break;
  }
  return { ran, failures, stopped: false };
}

function judged(steps: Steps): {
  readonly verdict: Verdict;
  readonly refusedBy: HelperCommand | null;
} {
  if (steps.stopped) return { verdict: "stopped", refusedBy: null };
  if (steps.failures.length > 0)
    return { verdict: "untrusted", refusedBy: null };
  const refused = (["launch", "report", "cleanup"] as const).find(
    (command) => steps.ran[command]?.exitCode !== 0,
  );
  const drive = steps.ran.drive;
  if (steps.ran.launch?.exitCode !== 0)
    return { verdict: "refused", refusedBy: "launch" };
  if (drive?.exitCode !== 0)
    return said(drive ?? emptyRan).causeCode === unmetCause
      ? { verdict: "unmet", refusedBy: null }
      : { verdict: "refused", refusedBy: "drive" };
  return refused === undefined
    ? { verdict: "met", refusedBy: null }
    : { verdict: "refused", refusedBy: refused };
}

const emptyRan: Ran = {
  exitCode: null,
  signal: null,
  stdout: "",
  stderr: "",
  timedOut: false,
  truncated: false,
};

async function driveOne(
  entry: ScenarioEntry,
  runFolder: string,
  hooks: Hooks,
): Promise<ScenarioOutcome> {
  const steps = await runSteps(entry, runFolder, hooks);
  const { verdict, refusedBy } = judged(steps);
  const report = steps.ran.report;
  return {
    scenario: entry.name,
    target: entry.target,
    runFolder,
    verdict,
    refusedBy,
    launch: saidOf(steps.ran.launch),
    drive: saidOf(steps.ran.drive),
    report: saidOf(report),
    cleanup: saidOf(steps.ran.cleanup),
    firstUnmet: verdict === "unmet" ? firstUnmet(runFolder) : null,
    failures: steps.failures,
    stations:
      steps.failures.length === 0 && report?.exitCode === 0
        ? stationRows(entry.target, report)
        : [],
  };
}

async function inPool<T, R>(
  items: readonly T[],
  size: number,
  work: (item: T) => Promise<R>,
): Promise<readonly R[]> {
  const results: R[] = [];
  let next = 0;
  const worker = async () => {
    while (next < items.length) {
      const index = next;
      next += 1;
      const item = items[index];
      if (item !== undefined) results[index] = await work(item);
    }
  };
  await Promise.all(
    Array.from({ length: Math.min(size, items.length) }, worker),
  );
  return results;
}

function stationKey(row: StationRow): string {
  return `${row.target}\u0000${row.command}\u0000${row.cause}`;
}

function byKey(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

export function unionOf(
  outcomes: readonly ScenarioOutcome[],
): readonly StationRow[] {
  const union = new Map<string, StationRow>();
  for (const outcome of outcomes)
    for (const row of outcome.stations) {
      const held = union.get(stationKey(row));
      if (
        held === undefined ||
        states.indexOf(row.state) < states.indexOf(held.state)
      )
        union.set(stationKey(row), {
          ...row,
          by:
            row.state === "driven" && row.by !== null
              ? `${outcome.scenario}: ${row.by}`
              : row.by,
        });
    }
  return [...union.values()].toSorted((left, right) =>
    byKey(stationKey(left), stationKey(right)),
  );
}

export function commandCounts(
  stations: readonly StationRow[],
): readonly CommandCount[] {
  const groups = new Map<string, StationRow[]>();
  for (const row of stations) {
    const key = `${row.target}\u0000${row.command}`;
    groups.set(key, [...(groups.get(key) ?? []), row]);
  }
  return [...groups.entries()]
    .toSorted(([left], [right]) => byKey(left, right))
    .map(([, rows]) => {
      const count = (state: StationRow["state"]) =>
        rows.filter((row) => row.state === state).length;
      const first = rows[0];
      return {
        target: first?.target ?? "",
        command: first?.command ?? "",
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

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

type FolderProblem = {
  readonly causeCode:
    | typeof existsCause
    | typeof workTreeCause
    | typeof preconditionCause;
  readonly message: string;
};

function runsFolderProblem(folder: string): FolderProblem | undefined {
  let entries: readonly string[];
  try {
    if (!lstatSync(folder).isDirectory())
      return {
        causeCode: existsCause,
        message: `The runs folder must be new or empty: ${folder} is not a folder.`,
      };
    entries = readdirSync(folder);
  } catch (error) {
    if (at(error, "code") === "ENOENT") return undefined;
    return {
      causeCode: preconditionCause,
      message: `The runs folder ${folder} cannot be read: ${errorText(error)}`,
    };
  }
  return entries.length > 0
    ? {
        causeCode: existsCause,
        message: `The runs folder must be new or empty: ${folder} is not empty.`,
      }
    : undefined;
}

function workTreeProblem(folder: string): FolderProblem | undefined {
  const tree = workTreeAbove(folder);
  return tree === undefined
    ? undefined
    : {
        causeCode: workTreeCause,
        message: `The runs folder must sit outside every git work tree: ${folder} is inside the git work tree at ${tree}.`,
      };
}

function madeFolder(folder: string): FolderProblem | undefined {
  try {
    mkdirSync(folder, { recursive: true });
    return undefined;
  } catch (error) {
    return {
      causeCode: preconditionCause,
      message: `The runs folder ${folder} cannot be made: ${errorText(error)}`,
    };
  }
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

function outcomeLine(outcome: ScenarioOutcome): string {
  const name = outcome.scenario;
  if (outcome.verdict === "met")
    return `met ${name}: ${outcome.drive?.message ?? ""}`;
  if (outcome.verdict === "stopped") return `stopped ${name}`;
  if (outcome.verdict === "untrusted")
    return `untrusted ${name}: ${outcome.failures.map((failure) => failure.id).join(", ")}`;
  if (outcome.verdict === "unmet" && outcome.firstUnmet !== null)
    return `unmet ${name}: first unmet step ${outcome.firstUnmet.step} at ${outcome.firstUnmet.unmet.join(", ")}. Evidence: ${outcome.firstUnmet.evidence}`;
  if (outcome.verdict === "unmet")
    return `unmet ${name}: ${outcome.drive?.message ?? ""}`;
  const by = outcome.refusedBy ?? "launch";
  return `refused ${name}: ${by} said: ${outcome[by]?.message ?? "nothing"}`;
}

function counted(stations: readonly StationRow[]): string {
  const count = (state: StationRow["state"]) =>
    String(stations.filter((row) => row.state === state).length);
  return `Stations: ${count("swept")} swept, ${count("driven")} driven, ${count("owed")} owed.`;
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
    refused: count("refused"),
    untrusted: count("untrusted"),
    stopped: count("stopped"),
    scenarios: outcomes,
    stations,
    commands: commandCounts(stations),
  };
}

function written(path: string, summary: Summary): Failure[] {
  try {
    writeFileSync(path, `${JSON.stringify(summary, null, 2)}\n`, {
      flag: "wx",
    });
    return [];
  } catch (error) {
    return [
      {
        id: "check-internal",
        detail: `the summary ${path} could not be written: ${errorText(error)}`,
      },
    ];
  }
}

function ended(
  summary: Summary,
  summaryPath: string,
  json: boolean,
  failures: readonly Failure[],
  hooks: Hooks,
): Ending {
  const outcomes = summary.scenarios;
  const failed = summary.unmet + summary.refused > 0;
  const exit =
    failures.length > 0 ? hooks.untrustedExit(failures) : failed ? 3 : 0;
  const causeCode =
    failures.length > 0
      ? "UNTRUSTED"
      : !failed
        ? ("SUCCESS_COMPLETED" satisfies keyof typeof commonCauses)
        : summary.refused > 0
          ? "DOMAIN_VERIFY_SCENARIO_REFUSED"
          : unmetCause;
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
  const lines = [...outcomes.map(outcomeLine), message].join("\n");
  return {
    exit,
    writes: [
      ...failures.map((failure) => ({
        stream: "stderr" as const,
        text: hooks.failureLine(failure),
      })),
      { stream: exit === 0 ? "stdout" : "stderr", text: `${lines}\n` },
    ],
  };
}

export async function driveScenarios(
  args: readonly string[],
  cwd: string,
  self: string,
  hooks: Hooks,
): Promise<Ending> {
  const given = arguments_(args);
  if (given.option !== undefined || given.positionals.length !== 2)
    return refusal(given.json, 2, "USAGE", usage(self));
  const [settingsPath = "", runsPath = ""] = given.positionals;
  const settings = scenarioSettings(settingsPath, cwd);
  if (settings.kind === "refused")
    return refusal(given.json, 3, "DOMAIN_VERIFY_SETTINGS", settings.message);
  const runsFolder = resolve(cwd, runsPath);
  const problem =
    runsFolderProblem(runsFolder) ??
    workTreeProblem(runsFolder) ??
    madeFolder(runsFolder);
  if (problem !== undefined)
    return refusal(given.json, 3, problem.causeCode, problem.message);
  const outcomes = await inPool(
    settings.scenarios,
    scenarioConcurrency,
    (entry) => driveOne(entry, join(runsFolder, entry.name), hooks),
  );
  const summary = summarised(outcomes, runsFolder);
  const summaryPath = join(runsFolder, summaryFile);
  const failures = [
    ...outcomes.flatMap((outcome) => outcome.failures),
    ...written(summaryPath, summary),
  ];
  return ended(summary, summaryPath, given.json, failures, hooks);
}
