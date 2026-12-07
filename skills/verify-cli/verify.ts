import { join, relative } from "node:path";
import { at, listOf, parsedJson } from "./helper/json.ts";
import { driveScenarios } from "./drive-scenarios.ts";
import type { Hooks } from "./drive-scenarios.ts";
import { runForensics } from "./forensics.ts";
import { defaultLimits, processRunner, stopExit } from "./process-runner.ts";
import type {
  Environment,
  Limits,
  ProcessRunner,
  Ran,
  Spawn,
  StopSignal,
} from "./process-runner.ts";
import {
  absoluteArgv,
  bound,
  cli,
  probeResult,
  probeArgvs,
  readIndex,
  readStepEvidence,
  sha256,
  targetArgs,
  targetCommands,
  targetLimits,
} from "./helper/place.ts";
import type { ProbeResult, VerificationRun } from "./helper/place.ts";

const kernelFaultExit = 70;
const targetFaultExit = 3;
const helperEntry = join(import.meta.dir, "helper", "cli.ts");
const undeclaredCommand = "verify-cli-undeclared-command";
const helperFlags = ["--no-install", "--no-env-file"];

export type FailureId =
  | "kernel-import"
  | "helper-no-envelope"
  | "helper-exit-mismatch"
  | "helper-usage-exit"
  | "observation-mismatch"
  | "target-not-repeatable"
  | "target-timeout"
  | "evidence-mismatch"
  | "check-internal"
  | "child-timeout"
  | "helper-output-truncated";

export type Failure = { readonly id: FailureId; readonly detail: string };

const kernelRepair =
  "Reinstall the kernel at the repository's pin, and report the fault to the kernel's owner with this line.";

const repairs: Readonly<Record<FailureId, string>> = {
  "kernel-import":
    "Run bun install --frozen-lockfile in the repository root, so agent-cli-kernel resolves from the skill folder.",
  "helper-no-envelope": kernelRepair,
  "helper-exit-mismatch": kernelRepair,
  "helper-usage-exit": kernelRepair,
  "observation-mismatch": kernelRepair,
  "target-not-repeatable":
    "Keep what changes between runs, such as a process id, out of the target's usage refusal and discovery, then run the command again.",
  "target-timeout":
    "Make the target answer its usage refusal and discovery within the limit, then run the command again.",
  "evidence-mismatch":
    "Keep this run's folder as it is for review, and launch a new run in another folder.",
  "check-internal": `Report this line to ${cli}'s owner.`,
  "child-timeout":
    "Find what held the child past its limit, then run the command again.",
  "helper-output-truncated":
    "Make the target print less in the output the helper quotes, such as its discovery and its refusals, or split the scenario, then run the command again.",
};

function targetFault(failure: Failure): boolean {
  return (
    failure.id === "target-not-repeatable" || failure.id === "target-timeout"
  );
}

export function failureLine(failure: Failure): string {
  const kind = targetFault(failure) ? "TARGET FAIL" : "RAW FAIL";
  return `${cli}: ${kind} ${failure.id}: ${failure.detail} Repair: ${repairs[failure.id]}\n`;
}

export function untrustedExit(failures: readonly Failure[]): number {
  return failures.every(targetFault) ? targetFaultExit : kernelFaultExit;
}

function firstLine(text: string) {
  return text.split("\n").find((line) => line.trim() !== "") ?? "";
}

function oneJsonLine(text: string) {
  const lines = text.split("\n");
  return lines.length === 2 && lines[1] === ""
    ? parsedJson(lines[0] ?? "")
    : undefined;
}

const fail = (id: FailureId, detail: string): Failure => ({ id, detail });

export function timeoutFailure(
  ran: Ran,
  what: string,
  milliseconds: number,
): Failure[] {
  return ran.timedOut
    ? [
        fail(
          "child-timeout",
          `${what} ran past its limit of ${String(milliseconds)} ms and was stopped.`,
        ),
      ]
    : [];
}

export async function kernelImport(
  spawn: Spawn,
  skillFolder: string,
  limits: Limits,
): Promise<Failure[]> {
  const ran = await spawn(
    [...helperFlags, "-e", 'await import("agent-cli-kernel");'],
    skillFolder,
    limits.probeMilliseconds,
  );
  const late = timeoutFailure(
    ran,
    "the kernel import",
    limits.probeMilliseconds,
  );
  if (late.length > 0) return late;
  return ran.exitCode === 0
    ? []
    : [
        fail(
          "kernel-import",
          `importing agent-cli-kernel from ${skillFolder} ${ended(ran)}: ${firstLine(ran.stderr)}`,
        ),
      ];
}

function ended(ran: Ran): string {
  return ran.signal === null
    ? `exited ${String(ran.exitCode)}`
    : `was stopped by ${ran.signal}`;
}

export function envelopeFailures(
  ran: Ran,
  what: string,
): { readonly failures: Failure[]; readonly envelope: unknown } {
  const envelope = oneJsonLine(ran.stdout);
  const said = at(envelope, "result", "exitCode");
  if (envelope === undefined || typeof said !== "number")
    return {
      failures: [
        fail(
          "helper-no-envelope",
          `${what} ${ended(ran)} without exactly one envelope on stdout. stderr: ${firstLine(ran.stderr)}`,
        ),
      ],
      envelope,
    };
  if (said !== ran.exitCode)
    return {
      failures: [
        fail(
          "helper-exit-mismatch",
          `${what}'s envelope says exit ${String(said)}, but its process ${ended(ran)}.`,
        ),
      ],
      envelope,
    };
  return { failures: [], envelope };
}

function truncationFailure(ran: Ran, what: string): Failure[] {
  return ran.truncated
    ? [
        fail(
          "helper-output-truncated",
          `${what} wrote more than the check keeps of one stream, so its envelope was cut.`,
        ),
      ]
    : [];
}

function judgedRun(ran: Ran, what: string, milliseconds: number) {
  const late = [
    ...timeoutFailure(ran, what, milliseconds),
    ...truncationFailure(ran, what),
  ];
  return late.length > 0
    ? { failures: late, envelope: undefined }
    : envelopeFailures(ran, what);
}

export async function helperProbe(
  spawn: Spawn,
  cwd: string,
  limits: Limits,
): Promise<Failure[]> {
  const ran = await spawn(
    [...helperFlags, helperEntry, undeclaredCommand, "--json"],
    cwd,
    limits.probeMilliseconds,
  );
  const judged = judgedRun(ran, "the helper's probe", limits.probeMilliseconds);
  if (judged.failures.length > 0) return judged.failures;
  return ran.exitCode === 2
    ? []
    : [
        fail(
          "helper-usage-exit",
          `the helper answered a command it does not declare with exit ${String(ran.exitCode)}, not 2.`,
        ),
      ];
}

function probeResultOf(value: unknown): ProbeResult | undefined {
  const exitCode = at(value, "exitCode");
  const stdoutBytes = at(value, "stdoutBytes");
  const stdoutSha256 = at(value, "stdoutSha256");
  const stderrSha256 = at(value, "stderrSha256");
  if (
    (exitCode !== null && typeof exitCode !== "number") ||
    typeof stdoutBytes !== "number" ||
    typeof stdoutSha256 !== "string" ||
    typeof stderrSha256 !== "string"
  )
    return undefined;
  return {
    argv: listOf(at(value, "argv")).map(String),
    exitCode,
    stdoutBytes,
    stdoutSha256,
    stderrSha256,
  };
}

export function compared(
  helper: ProbeResult | undefined,
  raw: ProbeResult,
): Failure[] {
  const where = JSON.stringify(raw.argv);
  if (helper === undefined)
    return [
      fail(
        "observation-mismatch",
        `the helper's probe returned no observation for ${where}.`,
      ),
    ];
  const fields = [
    ["exit code", helper.exitCode, raw.exitCode],
    ["stdout byte count", helper.stdoutBytes, raw.stdoutBytes],
    ["stdout hash", helper.stdoutSha256, raw.stdoutSha256],
    ["stderr hash", helper.stderrSha256, raw.stderrSha256],
  ] as const;
  return fields
    .filter(([, seen, actual]) => seen !== actual)
    .map(([field, seen, actual]) =>
      fail(
        "observation-mismatch",
        `for ${where} the helper saw ${field} ${String(seen)}, and a raw run saw ${String(actual)}.`,
      ),
    );
}

type Round =
  | { kind: "failed"; failures: Failure[] }
  | {
      kind: "seen";
      helper: readonly (ProbeResult | undefined)[];
      raw: readonly ProbeResult[];
      rawTimedOut: readonly boolean[];
    };

async function probeRound(
  spawn: Spawn,
  target: string,
  root: string,
  limits: Limits,
): Promise<Round> {
  const ran = await spawn(
    [...helperFlags, helperEntry, "probe", target, "--json"],
    root,
    limits.commandMilliseconds,
  );
  const judged = judgedRun(
    ran,
    "the helper's probe command",
    limits.commandMilliseconds,
  );
  if (judged.failures.length > 0)
    return { kind: "failed", failures: judged.failures };
  const seen = listOf(at(judged.envelope, "result", "data", "probes"));
  const raw: ProbeResult[] = [];
  const rawTimedOut: boolean[] = [];
  for (const argv of probeArgvs) {
    const ran = await spawn(
      targetArgs(target, argv),
      root,
      targetLimits.timeoutMilliseconds,
      targetLimits.outputLimitBytes,
      targetLimits.shutdownMilliseconds,
      "bytes",
    );
    raw.push(probeResult(argv, ran));
    rawTimedOut.push(ran.timedOut);
  }
  return {
    kind: "seen",
    helper: probeArgvs.map((_, index) => probeResultOf(seen[index])),
    raw,
    rawTimedOut,
  };
}

function steady(
  first: ProbeResult | undefined,
  second: ProbeResult | undefined,
): boolean {
  if (first === undefined || second === undefined) return first === second;
  return compared(first, second).length === 0;
}

function targetTimeout(index: number): Failure {
  return fail(
    "target-timeout",
    `a raw run of the target with ${JSON.stringify(probeArgvs[index])} ran past its limit of ${String(targetLimits.timeoutMilliseconds)} ms, so the helper's observation cannot be confirmed.`,
  );
}

export async function probeFailures(
  spawn: Spawn,
  target: string,
  root: string,
  limits: Limits,
): Promise<Failure[]> {
  const first = await probeRound(spawn, target, root, limits);
  if (first.kind === "failed") return first.failures;
  const mismatches = first.raw.map((raw, index) =>
    compared(first.helper[index], raw),
  );
  if (mismatches.every((found) => found.length === 0)) return [];
  const onlyTimeouts = mismatches.every(
    (found, index) => found.length === 0 || first.rawTimedOut[index] === true,
  );
  if (onlyTimeouts)
    return mismatches.flatMap((found, index) =>
      found.length > 0 ? [targetTimeout(index)] : [],
    );
  const second = await probeRound(spawn, target, root, limits);
  if (second.kind === "failed") return second.failures;
  return mismatches.flatMap((found, index) => {
    if (found.length === 0) return [];
    if (first.rawTimedOut[index] === true) return [targetTimeout(index)];
    const helperSteady = steady(first.helper[index], second.helper[index]);
    const rawSteady = steady(first.raw[index], second.raw[index]);
    if (helperSteady && rawSteady) return found;
    return [
      {
        id: "target-not-repeatable" as const,
        detail: `the target answered ${JSON.stringify(probeArgvs[index])} differently on two runs, so the helper's observation cannot be confirmed.`,
      },
    ];
  });
}

export function evidenceFailures(place: VerificationRun): Failure[] {
  const read = readIndex(place);
  if (read.kind === "missing") return [];
  if (read.kind === "unreadable")
    return [fail("evidence-mismatch", read.reason)];
  const failures: Failure[] = [];
  for (const row of read.steps) {
    const file = readStepEvidence(place, row);
    if (file.kind === "missing")
      failures.push(fail("evidence-mismatch", `${file.path} is missing.`));
    else if (file.kind === "escapes")
      failures.push(
        fail(
          "evidence-mismatch",
          `${file.path} is not a file inside the evidence folder: ${file.reason}`,
        ),
      );
    else if (file.kind === "unreadable")
      failures.push(fail("evidence-mismatch", file.reason));
    else if (sha256(file.bytes) !== row.sha256)
      failures.push(
        fail(
          "evidence-mismatch",
          `${file.path} no longer matches the hash its index row recorded.`,
        ),
      );
  }
  return failures;
}

export type Relayed = {
  readonly stream: "stdout" | "stderr";
  readonly text: string;
};

export function relayed(helper: Ran, json: boolean, self: string): Relayed {
  if (json) return { stream: "stdout", text: helper.stdout };
  const envelope = oneJsonLine(helper.stdout);
  const message = String(at(envelope, "message")).replaceAll(
    `${cli} --help`,
    () => `${self} --help`,
  );
  if (helper.exitCode !== 0) return { stream: "stderr", text: `${message}\n` };
  const data = at(envelope, "result", "data");
  return {
    stream: "stdout",
    text:
      data === null || data === undefined
        ? `${message}\n`
        : `${message}\n${JSON.stringify(data, null, 2)}\n`,
  };
}

function beforeLiteral(argv: readonly string[], after = false) {
  const literal = argv.indexOf("--") >>> 0;
  return after ? argv.slice(literal) : argv.slice(0, literal);
}

export type Checked =
  | { readonly kind: "untrusted"; readonly failures: readonly Failure[] }
  | { readonly kind: "trusted"; readonly helper: Ran };

export async function kernelFreeCheck(
  given: readonly string[],
  cwd: string,
  spawn: Spawn,
  limits: Limits = defaultLimits,
): Promise<Checked> {
  const head = beforeLiteral(given).filter((word) => word !== "--json");
  const tail = beforeLiteral(given, true);
  const argv = absoluteArgv(head.concat(tail), cwd);
  const found = bound(argv);
  const root = found.root ?? cwd;
  const first = [
    ...(await kernelImport(spawn, import.meta.dir, limits)),
    ...(await helperProbe(spawn, root, limits)),
  ];
  if (first.length > 0) return { kind: "untrusted", failures: first };
  const name = argv[0] ?? "";
  const failures: Failure[] = [];
  if (
    found.target !== undefined &&
    [...targetCommands, "launch", "drive", "report"].includes(name)
  )
    failures.push(...(await probeFailures(spawn, found.target, root, limits)));
  if (found.run !== undefined) failures.push(...evidenceFailures(found.run));
  if (failures.length > 0) return { kind: "untrusted", failures };
  const ms =
    name === "drive" ? limits.driveMilliseconds : limits.commandMilliseconds;
  const helper = await spawn(
    [
      ...helperFlags,
      helperEntry,
      ...beforeLiteral(argv),
      "--json",
      ...beforeLiteral(argv, true),
    ],
    root,
    ms,
  );
  failures.push(
    ...judgedRun(helper, `the helper's ${name} command`, ms).failures,
  );
  if (found.run !== undefined && ["drive", "cleanup"].includes(name))
    failures.push(...evidenceFailures(found.run));
  return failures.length > 0
    ? { kind: "untrusted", failures }
    : { kind: "trusted", helper };
}

export async function main(
  argv: readonly string[],
  cwd: string,
  spawnWith: (added: Environment) => Spawn,
  limits: Limits = defaultLimits,
  stopped: () => StopSignal | undefined = () => undefined,
): Promise<{ readonly exit: number; readonly writes: readonly Relayed[] }> {
  const self = `bun ${relative(cwd, import.meta.path)}`;
  if (argv[0] === "forensics") return runForensics(argv.slice(1), cwd, self);
  if (argv[0] === "drive-scenarios") {
    const ending = await guardedScenarios(argv.slice(1), cwd, self, {
      check: (words, environment) =>
        guardedCheck(words, cwd, spawnWith(environment), limits),
      stopped: () => stopped() !== undefined,
      untrustedExit,
      failureLine,
    });
    return stoppedEnding(stopped()) ?? ending;
  }
  const checked = await guardedCheck(argv, cwd, spawnWith({}), limits);
  return stoppedEnding(stopped()) ?? checkedEnding(checked, argv, self);
}

async function guardedScenarios(
  args: readonly string[],
  cwd: string,
  self: string,
  hooks: Hooks,
): Promise<Ending> {
  try {
    return await driveScenarios(args, cwd, self, hooks);
  } catch (error) {
    const failure = fail(
      "check-internal",
      `drive-scenarios threw: ${error instanceof Error ? firstLine(error.message) : String(error)}`,
    );
    return {
      exit: kernelFaultExit,
      writes: [{ stream: "stderr", text: failureLine(failure) }],
    };
  }
}

async function guardedCheck(
  argv: readonly string[],
  cwd: string,
  spawn: Spawn,
  limits: Limits,
): Promise<Checked> {
  try {
    return await kernelFreeCheck(argv, cwd, spawn, limits);
  } catch (error) {
    return {
      kind: "untrusted",
      failures: [
        fail(
          "check-internal",
          `the check threw: ${error instanceof Error ? firstLine(error.message) : String(error)}`,
        ),
      ],
    };
  }
}

type Ending = { readonly exit: number; readonly writes: readonly Relayed[] };

function stoppedEnding(signal: StopSignal | undefined): Ending | undefined {
  const stopCode = stopExit(signal);
  return stopCode === undefined
    ? undefined
    : {
        exit: stopCode,
        writes: [
          {
            stream: "stderr",
            text: `${cli}: stopped by ${String(signal)}; the helper stopped its children first.\n`,
          },
        ],
      };
}

function checkedEnding(
  checked: Checked,
  argv: readonly string[],
  self: string,
): Ending {
  if (checked.kind === "untrusted")
    return {
      exit: untrustedExit(checked.failures),
      writes: checked.failures.map((f) => ({
        stream: "stderr",
        text: failureLine(f),
      })),
    };
  return {
    exit: checked.helper.exitCode ?? kernelFaultExit,
    writes: [
      relayed(checked.helper, beforeLiteral(argv).includes("--json"), self),
    ],
  };
}

export function listenForStops(
  argv: readonly string[],
  runner: Pick<ProcessRunner, "forwardStops">,
): void {
  if (argv[0] !== "forensics") runner.forwardStops();
}

export function written(write: Relayed) {
  return new Promise<void>((done) => {
    (write.stream === "stdout" ? process.stdout : process.stderr).write(
      write.text,
      () => done(),
    );
  });
}

if (import.meta.main) {
  const runner = processRunner(process.env);
  listenForStops(process.argv.slice(2), runner);
  const { exit, writes } = await main(
    process.argv.slice(2),
    process.cwd(),
    runner.spawnWith,
    defaultLimits,
    runner.stopped,
  );
  for (const write of writes) await written(write);
  process.exit(exit);
}
