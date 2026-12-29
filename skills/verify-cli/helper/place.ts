import { createHash } from "node:crypto";
import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import {
  at,
  evidenceBytesLimit,
  parsedJson,
  readRealDirectory,
  readRegularFileNoFollow,
} from "./json.ts";

export const cli = "verify-cli";
export const indexSchema = "verify-index/1";
export const stepSchema = "verify-step/1";
export const scenarioSchema = "verify-scenario/1";

export const usageProbe: readonly string[] = ["--verify-cli-undeclared-option"];
export const discoveryProbe: readonly string[] = ["--discover", "--json"];
export const probeArgvs: readonly (readonly string[])[] = [
  usageProbe,
  discoveryProbe,
];

export const scenarioTimeLimit = 3_600_000;

export const targetLimits = {
  timeoutMilliseconds: 20_000,
  outputLimitBytes: 1_048_576,
  shutdownMilliseconds: 2_000,
} as const;

export function targetArgs(
  entry: string,
  argv: readonly string[],
): readonly string[] {
  return ["--no-install", entry, ...argv];
}

export type ProbeResult = {
  readonly argv: readonly string[];
  readonly exitCode: number | null;
  readonly stdoutBytes: number;
  readonly stdoutSha256: string;
  readonly stderrSha256: string;
};

export function sha256(text: string | Uint8Array): string {
  return createHash("sha256").update(text).digest("hex");
}

function withoutRunIds(stdout: string): string {
  const runId = at(parsedJson(stdout.trimEnd()), "result", "runId");
  if (typeof runId !== "string") return stdout;
  const field = `"runId":${JSON.stringify(runId)}`;
  return stdout.split(field).length === 2
    ? stdout.replace(field, () => '"runId":""')
    : stdout;
}

export function probeResult(
  argv: readonly string[],
  ran: {
    readonly exitCode: number | null;
    readonly stdout: string;
    readonly stderr: string;
  },
): ProbeResult {
  return {
    argv: [...argv],
    exitCode: ran.exitCode,
    stdoutBytes: Buffer.byteLength(ran.stdout),
    stdoutSha256: sha256(withoutRunIds(ran.stdout)),
    stderrSha256: sha256(ran.stderr),
  };
}

export function repositoryRoot(path: string): string | undefined {
  let folder = dirname(path);
  for (;;) {
    if (existsSync(join(folder, "package.json"))) return folder;
    const parent = dirname(folder);
    if (parent === folder) return undefined;
    folder = parent;
  }
}

export function physical(folder: string): string {
  let existing = folder;
  const rest: string[] = [];
  while (!existsSync(existing)) {
    const parent = dirname(existing);
    if (parent === existing) break;
    rest.unshift(basename(existing));
    existing = parent;
  }
  return join(realpathSync(existing), ...rest);
}

export function nearestAbove(
  folder: string,
  holds: (candidate: string) => boolean,
): string | undefined {
  let current = physical(folder);
  for (;;) {
    if (holds(current)) return current;
    const parent = dirname(current);
    if (parent === current) return undefined;
    current = parent;
  }
}

export function workTreeAbove(folder: string): string | undefined {
  return nearestAbove(folder, (candidate) =>
    existsSync(join(candidate, ".git")),
  );
}

export type VerificationRun = {
  readonly folder: string;
  readonly scratch: string;
  readonly evidence: string;
  readonly index: string;
  readonly state: string;
};

export function verificationRun(folder: string): VerificationRun {
  const evidence = join(folder, "evidence");
  return {
    folder,
    scratch: join(folder, "scratch"),
    evidence,
    index: join(evidence, "index.jsonl"),
    state: join(folder, "state"),
  };
}

export type RunRow = {
  readonly schema: string;
  readonly row: "run";
  readonly repository: string;
  readonly target: string;
  readonly pinnedCommit: string;
  readonly bun: string;
  readonly platform: string;
  readonly headCommit: string | null;
  readonly uncommittedPaths: number | null;
};

export type StepRow = {
  readonly row: "step";
  readonly feature: string;
  readonly step: string;
  readonly runner: "target" | "bun";
  readonly verdict: "met" | "unmet";
  readonly commandIdentity: string | null;
  readonly causeCode: string | null;
  readonly exitCode: number | null;
  readonly file: string;
  readonly sha256: string;
};

export type IndexRead =
  | { readonly kind: "missing" }
  | {
      readonly kind: "read";
      readonly run: RunRow;
      readonly steps: readonly StepRow[];
    }
  | { readonly kind: "unreadable"; readonly reason: string };

function text(value: unknown, name: string): string | undefined {
  const found = at(value, name);
  return typeof found === "string" ? found : undefined;
}

function textOrNull(value: unknown, name: string): string | null | undefined {
  const found = at(value, name);
  return typeof found === "string" || found === null ? found : undefined;
}

function countOrNull(value: unknown, name: string): number | null | undefined {
  const found = at(value, name);
  return found === null ||
    (typeof found === "number" && Number.isSafeInteger(found))
    ? found
    : undefined;
}

export function runRowOf(value: unknown): RunRow | undefined {
  const repository = text(value, "repository");
  const target = text(value, "target");
  const pinnedCommit = text(value, "pinnedCommit");
  const bun = text(value, "bun");
  const platform = text(value, "platform");
  const headCommit = textOrNull(value, "headCommit");
  const uncommittedPaths = countOrNull(value, "uncommittedPaths");
  if (
    text(value, "schema") !== indexSchema ||
    text(value, "row") !== "run" ||
    repository === undefined ||
    target === undefined ||
    pinnedCommit === undefined ||
    bun === undefined ||
    platform === undefined ||
    headCommit === undefined ||
    uncommittedPaths === undefined
  )
    return undefined;
  return {
    schema: indexSchema,
    row: "run",
    repository,
    target,
    pinnedCommit,
    bun,
    platform,
    headCommit,
    uncommittedPaths,
  };
}

export function stepRowOf(value: unknown): StepRow | undefined {
  const feature = text(value, "feature");
  const step = text(value, "step");
  const runner = text(value, "runner");
  const verdict = text(value, "verdict");
  const commandIdentity = textOrNull(value, "commandIdentity");
  const causeCode = textOrNull(value, "causeCode");
  const exitCode = countOrNull(value, "exitCode");
  const file = text(value, "file");
  const hash = text(value, "sha256");
  if (
    text(value, "row") !== "step" ||
    feature === undefined ||
    step === undefined ||
    (runner !== "target" && runner !== "bun") ||
    (verdict !== "met" && verdict !== "unmet") ||
    commandIdentity === undefined ||
    causeCode === undefined ||
    exitCode === undefined ||
    file === undefined ||
    hash === undefined
  )
    return undefined;
  return {
    row: "step",
    feature,
    step,
    runner,
    verdict,
    commandIdentity,
    causeCode,
    exitCode,
    file,
    sha256: hash,
  };
}

export function indexText(rows: readonly (RunRow | StepRow)[]): string {
  return rows.map((row) => `${JSON.stringify(row)}\n`).join("");
}

const indexBytesLimit = 16_777_216;

export function readIndex(place: VerificationRun): IndexRead {
  const evidence = readRealDirectory("Evidence folder", place.evidence);
  if (evidence.kind === "missing") return { kind: "missing" };
  if (evidence.kind === "invalid")
    return { kind: "unreadable", reason: evidence.reason };
  const file = readRegularFileNoFollow(place.index, indexBytesLimit);
  if (file.kind !== "read") return file;
  const content = file.bytes.toString("utf8");
  const lines = content.split("\n");
  if (lines.pop() !== "")
    return {
      kind: "unreadable",
      reason: `${place.index} does not end with a line feed`,
    };
  const run = runRowOf(parsedJson(lines[0] ?? ""));
  if (run === undefined)
    return {
      kind: "unreadable",
      reason: `${place.index} does not start with a run row`,
    };
  const steps: StepRow[] = [];
  for (const [number, line] of lines.slice(1).entries()) {
    const row = stepRowOf(parsedJson(line));
    if (row === undefined)
      return {
        kind: "unreadable",
        reason: `line ${String(number + 2)} of ${place.index} is not a step row`,
      };
    steps.push(row);
  }
  return { kind: "read", run, steps };
}

export type StepEvidenceRead =
  | { readonly kind: "read"; readonly path: string; readonly bytes: Buffer }
  | { readonly kind: "missing"; readonly path: string }
  | {
      readonly kind: "unreadable";
      readonly path: string;
      readonly reason: string;
    }
  | {
      readonly kind: "escapes";
      readonly path: string;
      readonly reason: string;
    };

function folderEscape(
  evidence: string,
  directories: readonly string[],
): string | undefined {
  const root = readRealDirectory("Evidence folder", evidence);
  if (root.kind !== "directory")
    return root.kind === "invalid" ? root.reason : undefined;
  let folder = evidence;
  for (const part of directories) {
    folder = join(folder, part);
    const directory = readRealDirectory("Evidence subdirectory", folder);
    if (directory.kind !== "directory")
      return directory.kind === "invalid" ? directory.reason : undefined;
  }
  return undefined;
}

function escapeReason(evidence: string, file: string): string | undefined {
  if (file.length === 0 || isAbsolute(file) || file.includes("\\"))
    return "step path must be relative inside evidence/";
  const segments = file.split("/");
  if (segments.some((part) => part === "" || part === "." || part === ".."))
    return "step path contains traversal or empty segments";
  return folderEscape(evidence, segments.slice(0, -1));
}

export function readStepEvidence(
  place: VerificationRun,
  row: StepRow,
): StepEvidenceRead {
  const path = join(place.evidence, row.file);
  const escapes = escapeReason(place.evidence, row.file);
  if (escapes !== undefined) return { kind: "escapes", path, reason: escapes };
  const file = readRegularFileNoFollow(path, evidenceBytesLimit);
  return file.kind === "read"
    ? { kind: "read", path, bytes: file.bytes }
    : { ...file, path };
}

export const targetCommands = ["ready", "probe", "sweep", "findings"];
export const runCommands = ["launch", "drive", "report", "cleanup", "pending"];

export function absoluteArgv(
  argv: readonly string[],
  cwd: string,
): readonly string[] {
  const name = argv[0] ?? "";
  if (!targetCommands.includes(name) && !runCommands.includes(name))
    return argv;
  return argv.map((word, index) =>
    index === 0 || word.startsWith("-") ? word : resolve(cwd, word),
  );
}

function positional(argv: readonly string[], index: number) {
  return argv.filter((word) => !word.startsWith("-"))[index];
}

export type Bound = {
  readonly root: string | undefined;
  readonly target: string | undefined;
  readonly run: VerificationRun | undefined;
};

const emptyBound: Bound = {
  root: undefined,
  target: undefined,
  run: undefined,
};

export function bound(argv: readonly string[]): Bound {
  const name = argv[0] ?? "";
  const first = positional(argv, 1);
  if (targetCommands.includes(name) && first !== undefined)
    return { root: repositoryRoot(first), target: first, run: undefined };
  if (name === "launch") {
    const target = positional(argv, 2);
    return {
      root: target === undefined ? undefined : repositoryRoot(target),
      target,
      run: undefined,
    };
  }
  if (!runCommands.includes(name) || first === undefined) return emptyBound;
  const place = verificationRun(first);
  const read = readIndex(place);
  if (read.kind !== "read")
    return {
      ...emptyBound,
      run: read.kind === "unreadable" ? place : undefined,
    };
  return {
    root: existsSync(read.run.repository) ? read.run.repository : undefined,
    target: ["drive", "report"].includes(name)
      ? join(read.run.repository, read.run.target)
      : undefined,
    run: place,
  };
}
