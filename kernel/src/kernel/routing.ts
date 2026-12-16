import {
  deadlineOption,
  splitDeadline,
  splitDeadlineTokens,
} from "./deadline.ts";
import type { CommandDeclaration } from "./declarations.ts";
import { acceptsRootInput, nearestWord, parseSlots } from "./input.ts";
import { usageRefusal } from "./usage.ts";
import type { UsageFault } from "./usage.ts";
import {
  commandsForRoutePrefix,
  discoverableCommands,
  resolveRoutePrefix,
} from "./validation/help.ts";
import type { RoutePrefix } from "./validation/help.ts";
export function discoverable(identity: string): boolean {
  return !identity.startsWith("-") && !/[{}]/u.test(identity);
}
type UnknownCommandFault = Extract<
  UsageFault,
  { kind: "unknown-command" | "option-before-command" }
>;
export function refused(
  cli: string,
  fault: UsageFault,
  machine: boolean,
  commandIdentity = `${cli}.dispatch`,
) {
  return {
    ok: false,
    commandIdentity,
    machine,
    ...usageRefusal(fault, cli),
  } as const;
}
const booleanSwitches = [
  "--json",
  "--help",
  "-h",
  "--version",
  "--discover",
  "--discover-all",
] as const;
const navigationSwitches = [
  "--help",
  "-h",
  "--version",
  "--discover",
  "--discover-all",
  "--discover-command",
];
function isHelpSwitch(flag: string | undefined): boolean {
  return flag === "--help" || flag === "-h";
}
const discoverCommandPrefix = "--discover-command=";
type SwitchScan = {
  readonly tokens: string[];
  literal: boolean;
  machine: boolean;
  unexpectedValue?: string;
};
function unexpectedBooleanSwitch(token: string): string | undefined {
  return booleanSwitches.find((name) => token.startsWith(`${name}=`));
}
function scanGlobalToken(state: SwitchScan, token: string): void {
  if (token === "--") state.literal = true;
  if (state.literal) {
    state.tokens.push(token);
    return;
  }
  if (token === "--json") {
    state.machine = true;
    return;
  }
  const bad = unexpectedBooleanSwitch(token);
  if (bad !== undefined) state.unexpectedValue ??= bad;
  if (token.startsWith(discoverCommandPrefix)) {
    state.tokens.push(
      "--discover-command",
      token.slice(discoverCommandPrefix.length),
    );
    return;
  }
  state.tokens.push(token);
}
function globalSwitches(argv: readonly unknown[]) {
  const state: SwitchScan = { tokens: [], literal: false, machine: false };
  for (const item of argv) scanGlobalToken(state, String(item));
  const separator = state.tokens.indexOf("--");
  const globalTokens =
    separator < 0 ? state.tokens : state.tokens.slice(0, separator);
  const navigation = globalTokens.filter((token) =>
    navigationSwitches.includes(token),
  );
  return {
    tokens: state.tokens,
    machine: state.machine,
    navigation,
    unexpectedValue: state.unexpectedValue,
  };
}
export function carriesGlobalSwitch(argv: readonly unknown[]): boolean {
  const { machine, navigation, unexpectedValue } = globalSwitches(argv);
  return machine || navigation.length > 0 || unexpectedValue !== undefined;
}
export function asksMachineOutput(argv: unknown): boolean {
  return (
    Array.isArray(argv) &&
    argv.every((token: unknown) => typeof token === "string") &&
    globalSwitches(argv).machine
  );
}
async function resolveBuiltin(
  cli: string,
  commands: readonly CommandDeclaration[],
  tokens: readonly string[],
  machine: boolean,
  flag: string | undefined,
  deadlineMilliseconds?: number,
) {
  if (deadlineMilliseconds !== undefined)
    return refused(cli, { kind: "deadline-unsupported" }, machine);
  const command = commands.find((item) => item.route[0] === flag);
  const expected = flag === "--discover-command" ? 2 : 1;
  if (!command || tokens[0] !== flag || tokens.length !== expected)
    return refused(cli, { kind: "navigation-shape" }, machine);
  if (
    flag === "--discover-command" &&
    !commands.some((item) => item.commandIdentity === tokens[1])
  )
    return refused(
      cli,
      { kind: "unknown-command", closest: null },
      machine,
      command.commandIdentity,
    );
  return resolveCommand(
    cli,
    command,
    tokens.slice(1),
    machine,
    deadlineMilliseconds,
  );
}
async function resolveCommand(
  cli: string,
  command: CommandDeclaration,
  args: readonly string[],
  machine: boolean,
  deadlineMilliseconds?: number,
) {
  const refuse = (fault: UsageFault) =>
    refused(cli, fault, machine, command.commandIdentity);
  if (deadlineMilliseconds !== undefined && !command.input.deadlineSupported)
    return refuse({ kind: "deadline-unsupported" });
  const parsed = await parseSlots(command.input, args);
  if (!parsed.ok) return refuse(parsed.fault);
  if (!acceptsRootInput(command.route, parsed.value))
    return refuse({ kind: "root-input" });
  const resolved = {
    commandIdentity: command.commandIdentity,
    machine,
    input: parsed.value,
  };
  return {
    ok: true,
    value:
      deadlineMilliseconds === undefined
        ? resolved
        : { ...resolved, deadlineMilliseconds },
  } as const;
}
export function invocationTokens(argv: readonly string[]): readonly string[] {
  const { tokens } = globalSwitches(argv);
  const split = splitDeadline(tokens);
  return split.ok ? split.value.tokens : tokens;
}
function selectCommand(
  cli: string,
  commands: readonly CommandDeclaration[],
  tokens: readonly string[],
): CommandDeclaration | undefined {
  return commands
    .filter(
      (item) =>
        item.commandIdentity !== `${cli}.dispatch` &&
        item.route.every((token, index) => tokens[index] === token),
    )
    .sort((a, b) => b.route.length - a.route.length)[0];
}
function laterWordsMatched(
  command: CommandDeclaration,
  words: readonly string[],
  index: number,
): number {
  return command.route.filter((token, at) => at > index && words[at] === token)
    .length;
}
function closestRoute(
  commands: readonly CommandDeclaration[],
  words: readonly string[],
  index: number,
): string | null {
  const later = (item: CommandDeclaration) =>
    laterWordsMatched(item, words, index);
  const command = nearestWord(
    words[index] ?? "",
    commands
      .filter((item) => item.route.length > index)
      .sort((a, b) => later(b) - later(a) || a.route.length - b.route.length)
      .map((item) => [item.route[index] ?? "", item] as const),
  );
  return command === null ? null : command.route.join(" ");
}
function unmatchedRoute(
  cli: string,
  commands: readonly CommandDeclaration[],
  words: readonly string[],
): UnknownCommandFault | undefined {
  let matched = commands.filter(
    (item) => item.commandIdentity !== `${cli}.dispatch`,
  );
  for (const [index, word] of words.entries()) {
    const next = matched.filter((item) => item.route[index] === word);
    if (!next.length && word.startsWith("-") && word !== "-" && word !== "--")
      return {
        kind: "option-before-command",
        option: word.split("=")[0] ?? "",
      };
    if (!next.length)
      return {
        kind: "unknown-command",
        closest: closestRoute(matched, words, index),
      };
    matched = next;
  }
  return undefined;
}
function helpRouteWords(
  cli: string,
  commands: readonly CommandDeclaration[],
  tokens: readonly string[],
  flag: string | undefined,
): readonly string[] | undefined {
  if (!isHelpSwitch(flag)) return undefined;
  const at = tokens.indexOf(flag ?? "");
  const words = tokens.filter((_token, index) => index !== at);
  const first = words[0];
  if (first === undefined || first.startsWith("-")) return undefined;
  return selectCommand(cli, commands, words) ? undefined : words;
}
function askedNavigation(
  cli: string,
  commands: readonly CommandDeclaration[],
  tokens: readonly string[],
  flag: string | undefined,
) {
  if (!isHelpSwitch(flag)) return { flag, tokens };
  if (tokens[0] === flag)
    return { flag: "--help", tokens: ["--help", ...tokens.slice(1)] };
  const command = selectCommand(cli, commands, tokens);
  return command && discoverable(command.commandIdentity)
    ? {
        flag: "--discover-command",
        tokens: ["--discover-command", command.commandIdentity],
      }
    : { flag: "--help", tokens: ["--help"] };
}
function refuseUnmatched(
  cli: string,
  commands: readonly CommandDeclaration[],
  words: readonly string[],
  machine: boolean,
) {
  return refused(
    cli,
    unmatchedRoute(cli, commands, words) ?? {
      kind: "unknown-command",
      closest: null,
    },
    machine,
  );
}
async function resolveHelp(
  cli: string,
  commands: readonly CommandDeclaration[],
  machine: boolean,
  deadlineMilliseconds: number | undefined,
  routePrefix?: RoutePrefix,
) {
  const result = await resolveBuiltin(
    cli,
    commands,
    ["--help"],
    machine,
    "--help",
    deadlineMilliseconds,
  );
  if (!result.ok || routePrefix === undefined) return result;
  return {
    ok: true,
    value: { ...result.value, routePrefix },
  } as const;
}
async function resolveNavigation(
  cli: string,
  commands: readonly CommandDeclaration[],
  tokens: readonly string[],
  flag: string | undefined,
  machine: boolean,
  deadlineMilliseconds?: number,
) {
  const words = helpRouteWords(cli, commands, tokens, flag);
  if (words) {
    const prefix = resolveRoutePrefix(
      discoverableCommands(cli, commands),
      words,
    );
    if (prefix)
      return resolveHelp(cli, commands, machine, deadlineMilliseconds, prefix);
    return refuseUnmatched(cli, commands, words, machine);
  }
  const asked = askedNavigation(cli, commands, tokens, flag);
  return resolveBuiltin(
    cli,
    commands,
    asked.tokens,
    machine,
    asked.flag,
    deadlineMilliseconds,
  );
}
export function routedIdentity(
  cli: string,
  commands: readonly CommandDeclaration[],
  vector: readonly string[],
): string | undefined {
  const { tokens, navigation, unexpectedValue } = globalSwitches(vector);
  const deadline = splitDeadlineTokens(tokens);
  if (!deadline.ok || navigation.length > 0 || unexpectedValue !== undefined)
    return undefined;
  return selectCommand(cli, commands, deadline.value.tokens)?.commandIdentity;
}
function routeWords(tokens: readonly string[]): readonly string[] {
  const words: string[] = [];
  for (let index = 0; index < tokens.length; index++) {
    const token = tokens[index] ?? "";
    const valued =
      token === deadlineOption.name || token === "--discover-command";
    if (valued) index++;
    else if (
      !token.startsWith(`${deadlineOption.name}=`) &&
      !navigationSwitches.includes(token) &&
      unexpectedBooleanSwitch(token) === undefined
    )
      words.push(token);
  }
  return words;
}
// Interface: The command a refused invocation names, the one its words
// select once every global switch and switch value is set aside. A refusal
// raised before the kernel selects a command carries no command of its own
// (ADR 0005).
export function namedCommand(
  cli: string,
  commands: readonly CommandDeclaration[],
  argv: unknown,
): CommandDeclaration | undefined {
  const { tokens } = globalSwitches(Array.isArray(argv) ? argv : []);
  return selectCommand(cli, commands, routeWords(tokens));
}
export type ResolveFacts = {
  readonly interactive?: boolean;
  readonly defaultCommand?: CommandDeclaration;
};
type EmptyInvocationDecision =
  | {
      readonly kind: "default-command";
      readonly command: CommandDeclaration;
    }
  | { readonly kind: "empty-help" }
  | { readonly kind: "refuse" };
function decideEmptyInvocation(
  machine: boolean,
  deadlineMilliseconds: number | undefined,
  facts: ResolveFacts | undefined,
): EmptyInvocationDecision {
  if (machine || deadlineMilliseconds !== undefined) return { kind: "refuse" };
  if (facts?.interactive === true && facts.defaultCommand)
    return { kind: "default-command", command: facts.defaultCommand };
  return { kind: "empty-help" };
}
type BarePrefixDecision =
  | { readonly kind: "prefix-help"; readonly prefix: RoutePrefix }
  | { readonly kind: "refuse"; readonly closest: string };
function decideBarePrefix(
  commands: readonly CommandDeclaration[],
  prefix: RoutePrefix,
  machine: boolean,
  deadlineMilliseconds: number | undefined,
): BarePrefixDecision {
  if (machine || deadlineMilliseconds !== undefined) {
    const [first] = commandsForRoutePrefix(commands, prefix);
    return { kind: "refuse", closest: first.route.join(" ") };
  }
  return { kind: "prefix-help", prefix };
}
function resolveBarePrefixOrUnknown(
  cli: string,
  commands: readonly CommandDeclaration[],
  tokens: readonly string[],
  machine: boolean,
  deadlineMilliseconds: number | undefined,
) {
  // Accepted decision (Nathan, 9 December 2026; ADR 0004): extends ADR 0003
  // to bare route prefixes. Without `--json` or `--deadline-ms`, a bare route
  // prefix routes to `<cli>.help` scoped to that prefix (exit 0); with
  // `--json` or `--deadline-ms`, it refuses with `USAGE_UNKNOWN_COMMAND` and
  // suggests the first matching command in canonical command-identity order,
  // bending frozen Command Contract 3 A10, DISC-1, DISC-2, DISC-4, LIFE-2 and
  // LIFE-2a.
  const discoverable = discoverableCommands(cli, commands);
  const prefix = resolveRoutePrefix(discoverable, tokens);
  if (prefix) {
    const decision = decideBarePrefix(
      discoverable,
      prefix,
      machine,
      deadlineMilliseconds,
    );
    switch (decision.kind) {
      case "prefix-help":
        return resolveHelp(cli, commands, false, undefined, decision.prefix);
      case "refuse":
        return refused(
          cli,
          { kind: "unknown-command", closest: decision.closest },
          machine,
        );
      default: {
        const unhandled: never = decision;
        return unhandled;
      }
    }
  }
  return refuseUnmatched(cli, commands, tokens, machine);
}
export async function resolveInvocation(
  cli: string,
  commands: readonly CommandDeclaration[],
  argv: unknown,
  facts?: ResolveFacts,
) {
  if (
    !Array.isArray(argv) ||
    !argv.every((token: unknown) => typeof token === "string")
  )
    return refused(cli, { kind: "invalid" }, false);
  const {
    tokens: globalTokens,
    machine,
    navigation,
    unexpectedValue,
  } = globalSwitches(argv);
  if (unexpectedValue !== undefined)
    return refused(
      cli,
      {
        kind: "unexpected-value",
        slot: { kind: "option", name: unexpectedValue },
      },
      machine,
    );
  const deadline = splitDeadline(globalTokens);
  if (!deadline.ok) return refused(cli, { kind: "deadline" }, machine);
  const { tokens, deadlineMilliseconds } = deadline.value;
  // Accepted decision (Nathan, 8 December 2026, 07:57; ADR 0003): supersedes
  // MAG-138 decisions 21 and 22 for non-`--json` empty invocations. Without
  // `--json` or `--deadline-ms`, an interactive run with a default command
  // runs it and any other empty invocation routes to `<cli>.help`, bending
  // frozen Command Contract 3 A10, DISC-1, DISC-2, DISC-4, LIFE-2 and LIFE-2a.
  if (!tokens.length) {
    const decision = decideEmptyInvocation(
      machine,
      deadlineMilliseconds,
      facts,
    );
    switch (decision.kind) {
      case "default-command":
        return resolveCommand(cli, decision.command, [], false);
      case "empty-help":
        return resolveBuiltin(cli, commands, ["--help"], false, "--help");
      case "refuse":
        return refused(cli, { kind: "no-command" }, machine);
      default: {
        const unhandled: never = decision;
        return unhandled;
      }
    }
  }
  if (navigation.length > 1)
    return refused(cli, { kind: "navigation-conflict" }, machine);
  if (navigation.length === 1)
    return resolveNavigation(
      cli,
      commands,
      tokens,
      navigation[0],
      machine,
      deadlineMilliseconds,
    );

  const command = selectCommand(cli, commands, tokens);
  return command
    ? resolveCommand(
        cli,
        command,
        tokens.slice(command.route.length),
        machine,
        deadlineMilliseconds,
      )
    : resolveBarePrefixOrUnknown(
        cli,
        commands,
        tokens,
        machine,
        deadlineMilliseconds,
      );
}
