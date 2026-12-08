import { deadlineOption } from "../deadline.ts";
import type { CommandDeclaration } from "../declarations.ts";
import {
  builtins,
  exitMeanings,
  helpCommandEntry,
  publicStation,
  signalExits,
  summary,
} from "../navigation.ts";
import type { HelpCommandEntry } from "../navigation.ts";
import type { DeclaredStation } from "../stations.ts";
import { freeze } from "../stations.ts";
import type { WireResult } from "../types.ts";
import type {
  AgentStartCommand,
  ValidatedAgentStart,
  ValidatedContractHelp,
} from "./help.ts";
import { record } from "./primitives.ts";
import { sameJson } from "./json-equality.ts";
import { contractVersion } from "./version.ts";

const unordered = new Set([
  "commands",
  "options",
  "stations",
  "effectExclusions",
  "aliases",
  "constraints",
  "members",
]);

function sameProjection(actual: unknown, expected: unknown): boolean {
  return sameJson(actual, expected, unordered);
}

function sameHelpData(actual: unknown, expected: HelpData): boolean {
  if (!sameProjection(actual, expected)) return false;
  if (expected.agentStart === undefined) return true;
  return record(actual) && sameJson(actual.agentStart, expected.agentStart);
}

function withoutProse(station: ReturnType<typeof publicStation>) {
  const {
    trigger: _trigger,
    guidance: _guidance,
    repairAction: _repairAction,
    ...rest
  } = station;
  void _trigger;
  void _guidance;
  void _repairAction;
  return rest;
}

export type HelpData = {
  readonly usage: string;
  readonly summary: string;
  readonly agentStart?: {
    readonly note?: string;
    readonly commands: readonly [AgentStartCommand, ...AgentStartCommand[]];
  };
  readonly commands: readonly HelpCommandEntry[];
  readonly options: readonly {
    readonly name: string;
    readonly valueName: string | null;
    readonly summary: string;
  }[];
};

function projectAgentStart(
  agentStart: ValidatedAgentStart,
): NonNullable<HelpData["agentStart"]> {
  const [first, ...rest] = agentStart.commands;
  return {
    ...(agentStart.note === undefined ? {} : { note: agentStart.note }),
    commands: [
      { command: first.command, summary: first.summary },
      ...rest.map((entry) => ({
        command: entry.command,
        summary: entry.summary,
      })),
    ],
  };
}

export function navigationData(
  cli: string,
  commands: readonly CommandDeclaration[],
  stations: ReadonlyMap<string, readonly DeclaredStation[]>,
  cliVersion: string | null = null,
  cliHelp?: ValidatedContractHelp,
) {
  const builtinIdentities = new Set(
    builtins(cli).map((item) => item.commandIdentity),
  );
  function help(): HelpData {
    return {
      usage: `${cli} <command> [options]`,
      summary: cliHelp?.summary ?? `Commands for ${cli}.`,
      ...(cliHelp?.agentStart === undefined
        ? {}
        : { agentStart: projectAgentStart(cliHelp.agentStart) }),
      commands: commands.flatMap((command) =>
        builtinIdentities.has(command.commandIdentity)
          ? []
          : [helpCommandEntry(command)],
      ),
      options: [
        ...(commands.some((command) => command.input.deadlineSupported)
          ? [deadlineOption]
          : []),
        {
          name: "--json",
          valueName: null,
          summary: "Emit one machine-readable result.",
        },
        { name: "--help", valueName: null, summary: "Show help." },
        {
          name: "--version",
          valueName: null,
          summary: "Show the version.",
        },
        { name: "--discover", valueName: null, summary: "Discover commands." },
        {
          name: "--discover-all",
          valueName: null,
          summary: "Discover all commands.",
        },
        {
          name: "--discover-command",
          valueName: "identity",
          summary: "Discover one command.",
        },
      ],
    };
  }
  function version() {
    return freeze({ cli, version: cliVersion });
  }
  function commandEntry(command: CommandDeclaration) {
    return {
      command: summary(command),
      semantics: "possible-outcomes" as const,
      ifNoResult: command.ifNoResult?.step ?? null,
      input: command.input,
      stations: (stations.get(command.commandIdentity) ?? []).map((station) =>
        publicStation(station, command.effectClass),
      ),
    };
  }
  function discover() {
    return freeze({
      contractVersion,
      commands: commands.map(summary),
      exitMeanings: { ...exitMeanings },
      signalExits: { ...signalExits },
      effectExclusions: [
        "Incidental journal maintenance.",
        "Incidental diagnostic maintenance.",
      ],
    });
  }
  function discoverAll() {
    return freeze({
      contractVersion,
      stationProseSource:
        "Run --discover-command <identity> for trigger, guidance and repairAction.",
      commands: commands.map((command) => {
        const entry = commandEntry(command);
        return {
          ...entry,
          stations: entry.stations.map(withoutProse),
        };
      }),
      exitMeanings: { ...exitMeanings },
      signalExits: { ...signalExits },
      effectExclusions: [
        "Incidental journal maintenance.",
        "Incidental diagnostic maintenance.",
      ],
    });
  }
  function discoverCommand(identity: string) {
    const command = commands.find(
      (entry) => entry.commandIdentity === identity,
    );
    return command ? freeze(commandEntry(command)) : undefined;
  }
  function validData(result: WireResult): boolean {
    if (result.outcome !== "success") return true;
    if (result.commandIdentity === `${cli}.help`)
      return sameHelpData(result.data, help());
    if (result.commandIdentity === `${cli}.version`)
      return sameProjection(result.data, version());
    if (result.commandIdentity === `${cli}.discovery`)
      return sameProjection(result.data, discover());
    if (result.commandIdentity === `${cli}.full-discovery`)
      return sameProjection(result.data, discoverAll());
    if (result.commandIdentity !== `${cli}.command-discovery`) return true;
    const data: unknown = result.data;
    if (!record(data) || !record(data.command)) return false;
    const identity = data.command.commandIdentity;
    return (
      typeof identity === "string" &&
      sameProjection(data, discoverCommand(identity))
    );
  }
  return { help, version, discover, discoverAll, discoverCommand, validData };
}
