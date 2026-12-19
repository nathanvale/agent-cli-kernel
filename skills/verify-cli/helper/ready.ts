import { join } from "node:path";
import {
  command,
  emptyInput,
  station,
  stationDefaults,
  unchangedEffects,
} from "agent-cli-kernel";
import type { commonCauses, ParsedPath } from "agent-cli-kernel";
import { callerProgramDisclosure } from "agent-cli-kernel/addons/programs";
import { causes, targetArgument, unchangedSuccess } from "./causes.ts";
import {
  at,
  evidenceBytesLimit,
  parseJson,
  readRegularFileNoFollow,
} from "./json.ts";
import type { JsonRead } from "./json.ts";
import {
  discoveryProbe,
  probeResult,
  probeArgvs,
  repositoryRoot,
  usageProbe,
} from "./place.ts";
import {
  envelopeOf,
  ownCommands,
  plainStderrMatchesCause,
  targetRunner,
} from "./target.ts";
import type { TargetRunner, Listed, Ran } from "./target.ts";

const readyIdentity = "verify-cli.ready";
const probeIdentity = "verify-cli.probe";
const quoteLimit = 300;
const usageCauses = [
  "USAGE_UNKNOWN_COMMAND" satisfies keyof typeof commonCauses,
  "USAGE_INVALID_INVOCATION" satisfies keyof typeof commonCauses,
] as const;

export function quotedLine(stderr: string): string {
  const lines = stderr.split("\n");
  const line =
    lines.find((entry) => entry.startsWith("error: ")) ??
    lines.find((entry) => entry.trim() !== "") ??
    "";
  return line.slice(0, quoteLimit);
}

export type PinSource = "packageManager" | "devEngines.packageManager";

export type PinEntry =
  | {
      readonly kind: "exact";
      readonly source: PinSource;
      readonly version: string;
    }
  | {
      readonly kind: "range";
      readonly source: "devEngines.packageManager";
      readonly range: string;
    }
  | {
      readonly kind: "invalid";
      readonly source: PinSource;
      readonly raw: string;
    };

export type ToolchainPin =
  | { readonly kind: "none" }
  | {
      readonly kind: "pinned";
      readonly entries: readonly [PinEntry, ...PinEntry[]];
    }
  | { readonly kind: "unreadable"; readonly reason: string };

export type PinMatch =
  | { readonly kind: "matched" }
  | {
      readonly kind: "failed";
      readonly detail: string;
      readonly repair: string;
    };

const numericPart = /^(?:0|[1-9][0-9]*)$/;
const prereleasePart = /^[0-9a-zA-Z-]+$/;
const digitsOnly = /^[0-9]+$/;
const rangeOperators = [">=", "<=", ">", "<", "=", "^", "~"] as const;

function isNumericPart(part: string): boolean {
  return numericPart.test(part);
}

function isWildcardPart(part: string): boolean {
  return part === "x" || part === "X" || part === "*";
}

function isPrerelease(prerelease: string): boolean {
  if (prerelease.length === 0) return false;
  return prerelease.split(".").every((part) => {
    if (part.length === 0 || !prereleasePart.test(part)) return false;
    return !digitsOnly.test(part) || isNumericPart(part);
  });
}

function isBuildMetadata(build: string): boolean {
  if (build.length === 0) return false;
  return build.split(".").every((part) => prereleasePart.test(part));
}

function isExactVersion(value: string): boolean {
  const plus = value.indexOf("+");
  const withoutBuild = plus === -1 ? value : value.slice(0, plus);
  if (plus !== -1 && !isBuildMetadata(value.slice(plus + 1))) return false;
  const dash = withoutBuild.indexOf("-");
  const core = dash === -1 ? withoutBuild : withoutBuild.slice(0, dash);
  const parts = core.split(".");
  if (parts.length !== 3 || !parts.every(isNumericPart)) return false;
  return dash === -1 || isPrerelease(withoutBuild.slice(dash + 1));
}

function isRangeCore(parts: readonly string[]): boolean {
  if (parts.length === 0 || parts.length > 3) return false;
  let seenWildcard = false;
  for (const part of parts) {
    if (isWildcardPart(part)) {
      seenWildcard = true;
      continue;
    }
    if (seenWildcard || !isNumericPart(part)) return false;
  }
  return true;
}

function isRangeVersion(token: string): boolean {
  return token.includes("-") || token.includes("+")
    ? isExactVersion(token)
    : isRangeCore(token.split("."));
}

function isRangeOperator(token: string): boolean {
  return rangeOperators.some((operator) => operator === token);
}

function stripRangeOperator(token: string): string {
  for (const operator of rangeOperators)
    if (token.startsWith(operator)) return token.slice(operator.length);
  return token;
}

function isHyphenRange(tokens: readonly string[]): boolean {
  const [low, dash, high] = tokens;
  return (
    tokens.length === 3 &&
    dash === "-" &&
    low !== undefined &&
    high !== undefined &&
    isRangeVersion(low) &&
    isRangeVersion(high)
  );
}

function isComparatorList(tokens: readonly string[]): boolean {
  let expectVersion = false;
  for (const token of tokens) {
    if (expectVersion) {
      if (!isRangeVersion(token)) return false;
      expectVersion = false;
      continue;
    }
    if (isRangeOperator(token)) {
      expectVersion = true;
      continue;
    }
    if (!isRangeVersion(stripRangeOperator(token))) return false;
  }
  return !expectVersion;
}

function isComparatorSet(branch: string): boolean {
  const trimmed = branch.trim();
  if (trimmed.length === 0) return false;
  const tokens = trimmed.split(/\s+/);
  return isHyphenRange(tokens) || isComparatorList(tokens);
}

function isSemverRange(raw: string): boolean {
  return raw.split("||").every(isComparatorSet);
}

function parseExactPinEntry(raw: string): PinEntry {
  return isExactVersion(raw)
    ? { kind: "exact", source: "packageManager", version: raw }
    : { kind: "invalid", source: "packageManager", raw };
}

function parseDevEnginePinEntry(raw: string): PinEntry {
  if (isExactVersion(raw))
    return { kind: "exact", source: "devEngines.packageManager", version: raw };
  if (isSemverRange(raw))
    return { kind: "range", source: "devEngines.packageManager", range: raw };
  return { kind: "invalid", source: "devEngines.packageManager", raw };
}

function packageManagerBun(manager: unknown): PinEntry | undefined {
  if (typeof manager !== "string" || !manager.startsWith("bun@"))
    return undefined;
  const raw = manager.slice("bun@".length);
  if (!isExactVersion(raw))
    return { kind: "invalid", source: "packageManager", raw };
  const version = raw.split("+")[0] ?? "";
  return parseExactPinEntry(version);
}

function devEnginesBun(engines: unknown): readonly PinEntry[] {
  const entries = Array.isArray(engines) ? engines : [engines];
  return entries.flatMap((entry: unknown) => {
    const version = at(entry, "version");
    return at(entry, "name") === "bun" && typeof version === "string"
      ? [parseDevEnginePinEntry(version)]
      : [];
  });
}

function readPackageJson(path: string): JsonRead {
  const file = readRegularFileNoFollow(path, evidenceBytesLimit);
  if (file.kind !== "read") return file;
  return parseJson(path, file.bytes.toString("utf8"));
}

export function toolchainBun(root: string | undefined): ToolchainPin {
  if (root === undefined) return { kind: "none" };
  const read = readPackageJson(join(root, "package.json"));
  if (read.kind === "unreadable")
    return { kind: "unreadable", reason: read.reason };
  if (read.kind === "missing") return { kind: "none" };
  const fromManager = packageManagerBun(at(read.value, "packageManager"));
  const entries = [
    ...(fromManager === undefined ? [] : [fromManager]),
    ...devEnginesBun(at(read.value, "devEngines", "packageManager")),
  ];
  const [first, ...rest] = entries;
  return first === undefined
    ? { kind: "none" }
    : { kind: "pinned", entries: [first, ...rest] };
}

function matchesPinEntry(entry: PinEntry, runningBun: string): boolean {
  switch (entry.kind) {
    case "exact":
      return entry.version === runningBun;
    case "range":
      // Platform: Bun 1.4.5 Bun.semver.satisfies returns true for invalid strings, so parse before calling.
      return Bun.semver.satisfies(runningBun, entry.range);
    case "invalid":
      return false;
    default: {
      const unhandled: never = entry;
      return unhandled;
    }
  }
}

function pinEntryDetail(entry: PinEntry): string {
  switch (entry.kind) {
    case "exact":
      return `${entry.source} ${JSON.stringify(entry.version)}`;
    case "range":
      return `${entry.source} ${JSON.stringify(entry.range)}`;
    case "invalid":
      return `invalid ${entry.source} ${JSON.stringify(entry.raw)}`;
    default: {
      const unhandled: never = entry;
      return unhandled;
    }
  }
}

function pinEntryRepair(entry: PinEntry): string {
  switch (entry.kind) {
    case "exact":
      return `switch to a Bun matching ${entry.source} ${JSON.stringify(entry.version)} or update it in package.json`;
    case "range":
      return `switch to a Bun matching ${entry.source} ${JSON.stringify(entry.range)} or update it in package.json`;
    case "invalid":
      return entry.source === "packageManager"
        ? `replace invalid ${entry.source} ${JSON.stringify(entry.raw)} in package.json with an exact version`
        : `replace invalid ${entry.source} ${JSON.stringify(entry.raw)} in package.json with an exact version or valid semver range`;
    default: {
      const unhandled: never = entry;
      return unhandled;
    }
  }
}

function formatPinRepair(failed: readonly PinEntry[]): string {
  const joined = failed.map(pinEntryRepair).join("; ");
  const head = joined.slice(0, 1).toUpperCase();
  return `${head}${joined.slice(1)}, then run ready again.`;
}

function unreadableRepair(reason: string): string {
  if (reason.endsWith(" is a symbolic link"))
    return "Replace the symbolic link at package.json with a regular file, then run ready again.";
  if (reason.endsWith(" is not a regular file"))
    return "Replace package.json with a regular file, then run ready again.";
  if (reason.includes(" is not JSON:"))
    return "Fix package.json so it is valid JSON, then run ready again.";
  if (
    reason.includes(" bytes, over ") ||
    reason.includes(" bytes while reading")
  )
    return `Keep package.json within the ${String(evidenceBytesLimit)}-byte limit, then run ready again.`;
  if (reason.includes("EACCES") || reason.includes("EPERM"))
    return "Grant read permission on package.json, then run ready again.";
  return `Fix package.json (${reason}), then run ready again.`;
}

function judgePin(pinnedBun: ToolchainPin, runningBun: string): PinMatch {
  switch (pinnedBun.kind) {
    case "none":
      return { kind: "matched" };
    case "unreadable":
      return {
        kind: "failed",
        detail: `Could not read package.json (${pinnedBun.reason}).`,
        repair: unreadableRepair(pinnedBun.reason),
      };
    case "pinned": {
      const failed = pinnedBun.entries.filter(
        (entry) => !matchesPinEntry(entry, runningBun),
      );
      if (failed.length === 0) return { kind: "matched" };
      const details = failed.map(pinEntryDetail).join(", ");
      return {
        kind: "failed",
        detail: `Running Bun ${runningBun} did not match ${details}.`,
        repair: formatPinRepair(failed),
      };
    }
    default: {
      const unhandled: never = pinnedBun;
      return unhandled;
    }
  }
}

export type Readiness =
  | { readonly kind: "not-started"; readonly message: string }
  | {
      readonly kind: "judged";
      readonly failed: readonly string[];
      readonly pin: PinMatch;
      readonly contractVersion: string | null;
      readonly commands: readonly Listed[];
    };

export function readiness(
  usage: Ran,
  discovery: Ran,
  pinnedBun: ToolchainPin,
  runningBun: string,
): Readiness {
  const envelope = envelopeOf(discovery.stdout);
  const usageAnswered = plainStderrMatchesCause(usage.stderr, usageCauses);
  if (!usageAnswered && envelope === null)
    return {
      kind: "not-started",
      message: `The target did not start: its usage probe exited ${String(usage.exitCode)}, and its discovery probe wrote no envelope. Its first error: ${quotedLine(usage.stderr)}`,
    };
  const commands = ownCommands(envelope).own;
  const pin = judgePin(pinnedBun, runningBun);
  const checks: readonly [string, boolean][] = [
    ["bun-matches-toolchain-pin", pin.kind === "matched"],
    ["usage-probe-exit", usage.exitCode === 2],
    ["usage-probe-stdout-empty", usage.stdout === ""],
    ["usage-probe-one-stderr-line", usageAnswered],
    ["discovery-exit", discovery.exitCode === 0],
    ["discovery-stderr-empty", discovery.stderr === ""],
    [
      "discovery-one-envelope",
      envelope !== null &&
        at(envelope, "result", "exitCode") === discovery.exitCode,
    ],
    ["discovery-lists-a-command", commands.length > 0],
  ];
  const version = at(envelope, "contractVersion");
  return {
    kind: "judged",
    failed: checks.filter(([, held]) => !held).map(([id]) => id),
    pin,
    contractVersion: typeof version === "string" ? version : null,
    commands,
  };
}

const readinessCheckCount = 8;

async function probesOf(
  runTarget: TargetRunner,
): Promise<{ usage: Ran; discovery: Ran }> {
  return {
    usage: await runTarget(usageProbe),
    discovery: await runTarget(discoveryProbe),
  };
}

export function readyCommand(bun: () => ParsedPath) {
  return command({
    identity: readyIdentity,
    route: ["ready"],
    summary: `Check that the target starts and answers a usage refusal and discovery as the kernel promises. ${callerProgramDisclosure}`,
    input: { ...emptyInput, arguments: [targetArgument] },
    capabilities: { programs: true },
    stations: [
      station(causes, {
        ...stationDefaults,
        commandIdentity: readyIdentity,
        causeCode: unchangedSuccess,
        trigger: "Every readiness check passed.",
        repairAction: null,
        guidance: {
          next: {
            kind: "instruction",
            text: "Launch a run for this target, or sweep it.",
          },
        },
        independentObservable: `${readyIdentity}:ready`,
      }),
      station(causes, {
        ...stationDefaults,
        commandIdentity: readyIdentity,
        causeCode: "DOMAIN_VERIFY_TARGET_START",
        trigger:
          "The target answered neither probe: no usage refusal line and no discovery envelope.",
        repairAction:
          "Read the quoted error line, repair the target or its installed kernel, then run ready again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Run the target's entry file with Bun yourself to see the whole error.",
          },
        },
        independentObservable: `${readyIdentity}:not-started`,
      }),
      station(causes, {
        ...stationDefaults,
        commandIdentity: readyIdentity,
        causeCode: "DOMAIN_VERIFY_FINDINGS",
        trigger: "The target started, and a readiness check failed.",
        repairAction:
          "Repair each check the message names (including any toolchain pin entry it names), in the target, its package.json, or its installed kernel, then run ready again.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Repair the failed checks; drive nothing until ready passes.",
          },
        },
        independentObservable: `${readyIdentity}:findings`,
      }),
    ],
    run: async (input, context) => {
      const { usage, discovery } = await probesOf(
        targetRunner(context.programs, bun(), input.target),
      );
      const judged = readiness(
        usage,
        discovery,
        toolchainBun(repositoryRoot(input.target)),
        Bun.version,
      );
      if (judged.kind === "not-started")
        return context.result(
          {
            commandIdentity: readyIdentity,
            causeCode: "DOMAIN_VERIFY_TARGET_START",
          },
          { message: judged.message, data: null, effects: unchangedEffects },
        );
      if (judged.failed.length > 0) {
        const summary = `${String(judged.failed.length)} of ${String(readinessCheckCount)} readiness checks failed: ${judged.failed.join(", ")}.`;
        const message =
          judged.pin.kind === "failed"
            ? `${summary} ${judged.pin.detail} ${judged.pin.repair}`
            : summary;
        return context.result(
          {
            commandIdentity: readyIdentity,
            causeCode: "DOMAIN_VERIFY_FINDINGS",
          },
          {
            message,
            data: null,
            effects: unchangedEffects,
          },
        );
      }
      return context.result(
        { commandIdentity: readyIdentity, causeCode: unchangedSuccess },
        {
          message: `The target is ready: ${String(readinessCheckCount)} readiness checks passed.`,
          data: {
            contractVersion: judged.contractVersion,
            commands: judged.commands.map((entry) => ({
              commandIdentity: entry.identity,
              effectClass: entry.effectClass,
            })),
          },
          effects: unchangedEffects,
        },
      );
    },
  });
}

export function probeCommand(bun: () => ParsedPath) {
  return command({
    identity: probeIdentity,
    route: ["probe"],
    summary: `Run the target's usage and discovery probes and report what the helper observed, without judging it. ${callerProgramDisclosure}`,
    input: { ...emptyInput, arguments: [targetArgument] },
    capabilities: { programs: true },
    stations: [
      station(causes, {
        ...stationDefaults,
        commandIdentity: probeIdentity,
        causeCode: unchangedSuccess,
        trigger: "Both probes ran and their observations are listed.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: `${probeIdentity}:observed`,
      }),
    ],
    run: async (input, context) => {
      const runTarget = targetRunner(context.programs, bun(), input.target);
      const probes = [];
      for (const argv of probeArgvs)
        probes.push(probeResult(argv, await runTarget(argv)));
      return context.result(
        { commandIdentity: probeIdentity, causeCode: unchangedSuccess },
        {
          message: `${String(probes.length)} probes observed.`,
          data: { probes },
          effects: unchangedEffects,
        },
      );
    },
  });
}
