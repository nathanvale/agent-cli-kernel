import type {
  ParsedPath,
  ProgramResult,
  ProgramsCapability,
} from "agent-cli-kernel";
import { at, listOf, parsedJson } from "./json.ts";
import { targetArgs, targetLimits } from "./place.ts";

export type Ran = {
  readonly exitCode: number | null;
  readonly stdout: string;
  readonly stderr: string;
};

export function ranFromProgramResult(result: ProgramResult): Ran {
  switch (result.kind) {
    case "ran":
      return {
        exitCode: result.exitCode,
        stdout: result.stdout,
        stderr: result.stderr,
      };
    case "not-started":
      return { exitCode: null, stdout: "", stderr: result.message };
    default: {
      const unhandled: never = result;
      return unhandled;
    }
  }
}

export type TargetRunner = (argv: readonly string[]) => Promise<Ran>;

export function targetRunner(
  programs: Pick<ProgramsCapability, "supplied">,
  bun: ParsedPath,
  entry: string,
): TargetRunner {
  return async (argv) => {
    const ran = await programs.supplied({
      executable: bun,
      args: [...targetArgs(entry, argv)],
      ...targetLimits,
    });
    return ranFromProgramResult(ran);
  };
}

export function envelopeOf(stdout: string): unknown {
  const lines = stdout.split("\n");
  if (lines.length !== 2 || lines[1] !== "") return null;
  const parsed = parsedJson(lines[0] ?? "");
  return typeof at(parsed, "contractVersion") === "string" &&
    typeof at(parsed, "result", "exitCode") === "number" &&
    typeof at(parsed, "result", "commandIdentity") === "string" &&
    typeof at(parsed, "result", "causeCode") === "string"
    ? parsed
    : null;
}

export function stringAt(value: unknown, ...names: readonly string[]) {
  const found = at(value, ...names);
  return typeof found === "string" ? found : null;
}

export type Listed = {
  readonly identity: string;
  readonly route: readonly string[];
  readonly effectClass: string;
};

function listed(entry: unknown): Listed | undefined {
  const identity = stringAt(entry, "commandIdentity");
  const effectClass = stringAt(entry, "effectClass");
  const route = listOf(at(entry, "route"));
  if (
    identity === null ||
    effectClass === null ||
    !route.every((word) => typeof word === "string")
  )
    return undefined;
  return { identity, route: route.map(String), effectClass };
}

const kernelCommands = [
  "help",
  "version",
  "discovery",
  "full-discovery",
  "command-discovery",
  "dispatch",
] as const;

export type Commands = {
  readonly cli: string | null;
  readonly own: readonly Listed[];
};

export function ownCommands(discovery: unknown): Commands {
  const all = listOf(at(discovery, "result", "data", "commands"))
    .map((entry) => listed(entry))
    .filter((entry) => entry !== undefined);
  const help = all.find(
    (entry) => entry.route.length === 1 && entry.route[0] === "--help",
  );
  const cli =
    help !== undefined && help.identity.endsWith(".help")
      ? help.identity.slice(0, -".help".length)
      : null;
  const added = new Set(kernelCommands.map((name) => `${cli ?? ""}.${name}`));
  return {
    cli,
    own: cli === null ? [] : all.filter((entry) => !added.has(entry.identity)),
  };
}

// Interface: Mirrors kernelStationTriggers because kernel/src/kernel/index.ts is
// qualified source whose hash must not change; sweep.test.ts pins exact equality.
export const kernelTriggers: Readonly<Record<string, string>> = {
  USAGE_INVALID_INVOCATION: "The invocation is not valid for this command.",
  USAGE_UNKNOWN_COMMAND:
    "The invocation does not match any command this CLI declares.",
  SCHEMA_INVALID_INPUT:
    "The command found the input invalid after the invocation passed its declared checks.",
  INTERNAL_PREPARATION:
    "The CLI could not prepare this command before running it.",
  INTERNAL_RESULT_UNCHANGED:
    "The command failed to produce a valid result, and nothing changed.",
  INTERNAL_RESULT_COMPLETED:
    "The command failed to produce a valid result, and all declared changes completed.",
  INTERNAL_RESULT_PARTIAL:
    "The command failed to produce a valid result, and some declared changes completed.",
  INTERNAL_RESULT_UNKNOWN:
    "The command failed to produce a valid result, and whether changes happened is not confirmed.",
  DOMAIN_DEADLINE_BEFORE_START:
    "The deadline passed before the command started running.",
  DOMAIN_DEADLINE_UNCHANGED:
    "The deadline passed after the command started, and nothing changed.",
  DOMAIN_DEADLINE_COMPLETED:
    "The deadline passed before a result, and all declared changes completed.",
  DOMAIN_DEADLINE_PARTIAL:
    "The deadline passed before a result, and some declared changes completed.",
  DOMAIN_DEADLINE_UNKNOWN:
    "The deadline passed after the command started, and whether changes happened is not confirmed.",
  DOMAIN_AUTHORITY_REQUIRED:
    "The command requires an approval grant that was not confirmed.",
};

export function kernelAdded(cause: string, trigger: string): boolean {
  return Object.entries(kernelTriggers).some(
    ([code, text]) => code === cause && text === trigger,
  );
}

export function plainStderrMatchesCause(
  stderr: string,
  causes: readonly string[],
): boolean {
  return new RegExp(
    `^[^\\n]+ \\[(${causes.join("|")})\\]\\n(?:Repair: [^\\n]+\\n)?$`,
  ).test(stderr);
}
