import { createHash } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import type { CapabilityQualificationRow } from "../../../kernel/src/addons/state/capability-qualification-table.ts";
import { withoutRepositoryLocation } from "../../../scripts/process-runner.ts";
import { gitEnv, ownCheckout } from "../../support/git-fixture.ts";
import { stateCases } from "./cases.ts";
import type { StateCase } from "./cases.ts";

export const recordSchema = "capability-qualification-record/1";
export const reviewRecordSchema = "capability-qualification-review/1";
export const recordFolder = "tests/kernel/state/capability-qualification";
export const qualificationRunCommand =
  "SX_QUALIFICATION_SESSION=<session-id> bun run capability-qualification-run <candidate row file> <state root parent> [--entry fixture.ts|index.ts]";

export function recordPath(rowId: string): string {
  return `${recordFolder}/${rowId}.json`;
}

export function reviewRecordPath(rowId: string): string {
  return `${recordFolder}/${rowId}.review.json`;
}

export type ReviewPartEntry = {
  readonly part: string;
  readonly applied: readonly string[];
  readonly notApplied: readonly string[];
  readonly why: string;
};

export type CapabilityQualificationReviewRecord = {
  readonly schema: typeof reviewRecordSchema;
  readonly row: string;
  readonly session: string;
  readonly date: string;
  readonly sourceHash: string;
  readonly runs: Readonly<Record<RunEntry, string>>;
  readonly parts: readonly ReviewPartEntry[];
};

export const runEntries = ["fixture.ts", "index.ts"] as const;
export type RunEntry = (typeof runEntries)[number];
const ranResults = ["pass", "fail", "unproved"] as const;

export type CaseResult =
  | {
      readonly id: string;
      readonly result: (typeof ranResults)[number];
      readonly detail: string;
    }
  | {
      readonly id: string;
      readonly result: "not-runnable";
      readonly reason: string;
    };

export type CapabilityQualificationRun = {
  readonly entry: RunEntry;
  readonly session: string;
  readonly commit: string;
  readonly sourceHash: string;
  readonly started: string;
  readonly ended: string;
  readonly cases: readonly CaseResult[];
};

export type PlatformFacts = {
  readonly os: string;
  readonly release: string;
  readonly majorRelease: string;
  readonly architecture: string;
  readonly runtime: string;
  readonly distribution: string;
  readonly cLibrary: string;
  readonly container: boolean;
};

export type RecordFilesystem =
  | { readonly type: number; readonly name?: never }
  | { readonly name: string; readonly type?: never };

export type CapabilityQualificationRecord = {
  readonly schema: typeof recordSchema;
  readonly row: string;
  readonly factSource: string;
  readonly platform: PlatformFacts;
  readonly filesystem: RecordFilesystem;
  readonly primitive: string;
  readonly bootIdentitySource: {
    readonly source: string;
    readonly readable: boolean;
  };
  readonly runs: readonly CapabilityQualificationRun[];
};

const coveredFamilies = [
  ...["K02", "K03", "K06", "K07", "K08", "K11"],
  ...["O04", "O05", "O07", "O09"],
];
const coveredCases = [
  "O01.a",
  "O01.b",
  "O03.a",
  "O03.b",
  "O03.c",
  "P06.b",
  "Q02.e",
  "T04.b",
];
const needsFactOverride = ["K11.b"];

export type ClosureReviewPart = {
  readonly id: string;
  readonly summary: string;
  readonly cases: readonly string[];
};

export const closureReviewParts: readonly ClosureReviewPart[] = Object.freeze([
  {
    id: "V-22.1",
    summary: "Two closers and a new contender race to at most one closure",
    cases: ["O07.a-two-closers", "P06.b-contender-versus-closure"],
  },
  {
    id: "V-22.2",
    summary: "A live owner is never closed",
    cases: [
      "K08.a-live-writer-blocks-closure",
      "O04.b-stopped-process-still-owner",
      "K11.e-transaction-waits-for-started-effects",
    ],
  },
  {
    id: "V-22.3",
    summary: "A surviving started program is never closed",
    cases: [
      "K08.b-recorded-delegate-blocks-closure",
      "K08.c-surviving-delegate-process",
      "K11.a-delegate-same-boot-refused",
      "K11.f-record-hidden-in-torn-tail-refuses",
      "K11.g-no-append-after-torn-tail",
    ],
  },
  {
    id: "V-22.4",
    summary: "A merely old coordination lock is never closed",
    cases: ["O04.a-age-is-not-proof", "O05.a-pid-not-consulted"],
  },
  {
    id: "V-22.5",
    summary: "A closer whose read predates the owner lease refuses stale",
    cases: [
      "K06.c-stale-revision-refused",
      "K11.h-post-lease-reread-refuses-stale",
    ],
  },
  {
    id: "V-22.6",
    summary:
      "Bounded waits honour signals and deadlines, and held-lock refusals are never retryable",
    cases: [
      "O01.a-held-lock-refusal",
      "O01.b-admission-rejects-missing-stations",
      "O03.a-bounded-admission-wait",
      "O03.b-signal-during-wait",
      "O03.c-deadline-during-wait",
      "T04.b-held-lock-never-75",
    ],
  },
  {
    id: "V-42",
    summary: "Host-owned qualification, in full",
    cases: ["Q02.e-production-row-closes", "K07.a-closed-stays-closed"],
  },
]);

export function closureCoverageProblems(
  selection: readonly StateCase[] = capabilityQualificationCases(),
  parts: readonly ClosureReviewPart[] = closureReviewParts,
): readonly string[] {
  const selected = new Set(selection.map((row) => row.id));
  return parts.flatMap((part) => {
    if (part.cases.length === 0) return [`${part.id} maps to no case`];
    const missing = part.cases.filter((id) => !selected.has(id));
    return missing.length === 0
      ? []
      : [
          `${part.id} has uncovered case${missing.length === 1 ? "" : "s"}: ${missing.join(", ")}`,
        ];
  });
}

export function capabilityQualificationCases(
  cases: readonly StateCase[] = stateCases,
): readonly StateCase[] {
  return cases.filter((row) => {
    const short = row.id.slice(0, 5);
    return (
      (coveredFamilies.includes(row.id.slice(0, 3)) &&
        !needsFactOverride.includes(short)) ||
      coveredCases.includes(short)
    );
  });
}

export function caseRegistrations(source: string): readonly string[] {
  return [...source.matchAll(/caseTest\(\s*"([^"]+)"/g)].map(
    (match) => match[1] ?? "",
  );
}

export function otherEntryOnly(
  row: StateCase,
  entry: RunEntry,
): { readonly entry: RunEntry; readonly reason: string } | undefined {
  const only = row.status === "executable" ? row.onlyThrough : undefined;
  return only !== undefined && only.entry !== entry ? only : undefined;
}

export function runsThrough(row: StateCase, entry: RunEntry): boolean {
  return (
    row.status === "executable" && otherEntryOnly(row, entry) === undefined
  );
}

export function requiredCaseIds(
  entry: RunEntry,
  cases: readonly StateCase[] = stateCases,
): readonly string[] {
  return capabilityQualificationCases(cases)
    .filter((row) => runsThrough(row, entry))
    .map((row) => row.id);
}

export type SourceFile = { readonly path: string; readonly bytes: Uint8Array };

const kernelSourceFolder = "kernel/src";
const qualifiedFolders = ["addons/programs", "addons/state"] as const;
const stateSeam = "kernel/state-seam.ts";
const errorCodeHelper = "shared/error-code.ts";
const rootedAncestorsHelper = "shared/rooted-ancestors.ts";
const tableFile = "addons/state/capability-qualification-table.ts";
export const qualifiedDirectImports = [
  "kernel/capabilities.ts",
  "kernel/index.ts",
  "kernel/types.ts",
  "kernel/validation/primitives.ts",
  "kernel/validation/result.ts",
] as const;

const qualifiedExplicitPaths: ReadonlySet<string> = new Set([
  stateSeam,
  errorCodeHelper,
  rootedAncestorsHelper,
  ...qualifiedDirectImports,
]);

export function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function byText(left: string, right: string): number {
  if (left === right) return 0;
  return left < right ? -1 : 1;
}

function byPath(left: SourceFile, right: SourceFile): number {
  return byText(left.path, right.path);
}

function isQualifiedSourceFile(relativePath: string): boolean {
  if (relativePath === tableFile) return false;
  if (qualifiedExplicitPaths.has(relativePath)) return true;
  return qualifiedFolders.some((folder) => {
    const prefix = `${folder}/`;
    if (!relativePath.startsWith(prefix)) return false;
    const name = relativePath.slice(prefix.length);
    return (
      !name.includes("/") && name.endsWith(".ts") && !name.endsWith(".d.ts")
    );
  });
}

function isQualifiedRepoPath(repoPath: string): boolean {
  const prefix = `${kernelSourceFolder}/`;
  return (
    repoPath.startsWith(prefix) &&
    isQualifiedSourceFile(repoPath.slice(prefix.length))
  );
}

export function qualifiedSourceFiles(
  root: string,
  sourceFolder: string = kernelSourceFolder,
): readonly SourceFile[] {
  const sourceRoot = join(root, sourceFolder);
  const paths = [
    ...qualifiedFolders.flatMap((folder) =>
      readdirSync(join(sourceRoot, folder), { withFileTypes: true })
        .filter(
          (entry) =>
            entry.isFile() &&
            entry.name.endsWith(".ts") &&
            !entry.name.endsWith(".d.ts"),
        )
        .map((entry) => `${folder}/${entry.name}`),
    ),
    stateSeam,
    errorCodeHelper,
    rootedAncestorsHelper,
    ...qualifiedDirectImports,
  ].filter((path) => path !== tableFile);
  return paths
    .map((path) => ({ path, bytes: readFileSync(join(sourceRoot, path)) }))
    .sort(byPath);
}

export function sourceHash(files: readonly SourceFile[]): string {
  const hash = createHash("sha256");
  for (const file of [...files].sort(byPath)) {
    hash.update(`${file.path}\n${String(file.bytes.byteLength)}\n`);
    hash.update(file.bytes);
  }
  return hash.digest("hex");
}

export function own(source: unknown, key: string): unknown {
  return typeof source === "object" &&
    source !== null &&
    Object.hasOwn(source, key)
    ? Reflect.get(source, key)
    : undefined;
}

function fields(source: unknown, keys: readonly string[], where: string) {
  if (typeof source !== "object" || source === null || Array.isArray(source))
    throw new Error(`${where} is not an object`);
  const found = Object.keys(source).sort();
  const wanted = [...keys].sort();
  if (found.join(",") !== wanted.join(","))
    throw new Error(
      `${where} has fields [${found.join(", ")}], not [${wanted.join(", ")}]`,
    );
  return {
    text(key: string): string {
      const value = own(source, key);
      if (typeof value !== "string")
        throw new Error(`${where}.${key} is not text`);
      return value;
    },
    number(key: string): number {
      const value = own(source, key);
      if (typeof value !== "number" || !Number.isInteger(value))
        throw new Error(`${where}.${key} is not a whole number`);
      return value;
    },
    flag(key: string): boolean {
      const value = own(source, key);
      if (typeof value !== "boolean")
        throw new Error(`${where}.${key} is not true or false`);
      return value;
    },
    list(key: string): readonly unknown[] {
      const value = own(source, key);
      if (!Array.isArray(value))
        throw new Error(`${where}.${key} is not a list`);
      return value.map((entry: unknown) => entry);
    },
    value(key: string): unknown {
      return own(source, key);
    },
  };
}

function oneOf<T extends string>(
  value: string,
  allowed: readonly T[],
  where: string,
): T {
  const found = allowed.find((entry) => entry === value);
  if (found === undefined)
    throw new Error(`${where} is ${value}, not one of ${allowed.join(", ")}`);
  return found;
}

function shaped(value: string, pattern: RegExp, where: string): string {
  if (!pattern.test(value)) throw new Error(`${where} is malformed`);
  return value;
}

function parseCase(source: unknown, where: string): CaseResult {
  const named = own(source, "result");
  if (named === "not-runnable") {
    const entry = fields(source, ["id", "result", "reason"], where);
    return {
      id: entry.text("id"),
      result: named,
      reason: entry.text("reason"),
    };
  }
  const entry = fields(source, ["id", "result", "detail"], where);
  return {
    id: entry.text("id"),
    result: oneOf(entry.text("result"), ranResults, `${where}.result`),
    detail: entry.text("detail"),
  };
}

function parseRun(source: unknown, where: string): CapabilityQualificationRun {
  const run = fields(
    source,
    ["entry", "session", "commit", "sourceHash", "started", "ended", "cases"],
    where,
  );
  const session = run.text("session");
  if (session.trim() === "") throw new Error(`${where}.session is empty`);
  return {
    entry: oneOf(run.text("entry"), runEntries, `${where}.entry`),
    session,
    commit: shaped(run.text("commit"), /^[0-9a-f]{40}$/, `${where}.commit`),
    sourceHash: shaped(
      run.text("sourceHash"),
      /^[0-9a-f]{64}$/,
      `${where}.sourceHash`,
    ),
    started: run.text("started"),
    ended: run.text("ended"),
    cases: run
      .list("cases")
      .map((entry, index) => parseCase(entry, `${where}.cases[${index}]`)),
  };
}

function parsePlatform(source: unknown): PlatformFacts {
  const platform = fields(
    source,
    [
      ...["os", "release", "majorRelease", "architecture"],
      ...["runtime", "distribution", "cLibrary", "container"],
    ],
    "platform",
  );
  return {
    os: platform.text("os"),
    release: platform.text("release"),
    majorRelease: platform.text("majorRelease"),
    architecture: platform.text("architecture"),
    runtime: platform.text("runtime"),
    distribution: platform.text("distribution"),
    cLibrary: platform.text("cLibrary"),
    container: platform.flag("container"),
  };
}

function parseRecordFilesystem(source: unknown): RecordFilesystem {
  if (own(source, "name") !== undefined && own(source, "type") === undefined) {
    const filesystem = fields(source, ["name"], "filesystem");
    const name = filesystem.text("name");
    if (name.trim() === "") throw new Error("filesystem.name is empty");
    return { name };
  }
  const filesystem = fields(source, ["type"], "filesystem");
  return { type: filesystem.number("type") };
}

export function parseRecord(text: string): CapabilityQualificationRecord {
  const parsed: unknown = JSON.parse(text);
  const record = fields(
    parsed,
    [
      ...["schema", "row", "factSource", "platform", "filesystem"],
      ...["primitive", "bootIdentitySource", "runs"],
    ],
    "the record",
  );
  const schema = record.text("schema");
  if (schema !== recordSchema)
    throw new Error(`the schema is ${schema}, not ${recordSchema}`);
  const boot = fields(
    record.value("bootIdentitySource"),
    ["source", "readable"],
    "bootIdentitySource",
  );
  return {
    schema,
    row: record.text("row"),
    factSource: record.text("factSource"),
    platform: parsePlatform(record.value("platform")),
    filesystem: parseRecordFilesystem(record.value("filesystem")),
    primitive: record.text("primitive"),
    bootIdentitySource: {
      source: boot.text("source"),
      readable: boot.flag("readable"),
    },
    runs: record
      .list("runs")
      .map((entry, index) => parseRun(entry, `runs[${index}]`)),
  };
}

function hex(type: number): string {
  return `0x${type.toString(16).toUpperCase()}`;
}

function filesystemMismatch(
  row: CapabilityQualificationRow,
  record: CapabilityQualificationRecord,
): readonly [string, string, string] {
  switch (row.os) {
    case "linux":
      return [
        "filesystem type",
        record.filesystem.type !== undefined
          ? hex(record.filesystem.type)
          : `name ${record.filesystem.name}`,
        hex(row.filesystem.type),
      ];
    case "darwin":
      return [
        "filesystem name",
        record.filesystem.name ?? `type ${hex(record.filesystem.type)}`,
        row.filesystem.name,
      ];
  }
}

function matchProblems(
  row: CapabilityQualificationRow,
  record: CapabilityQualificationRecord,
): readonly string[] {
  const pairs: readonly (readonly [string, string, string])[] = [
    ["os", record.platform.os, row.os],
    ["majorRelease", record.platform.majorRelease, row.majorRelease],
    ["release", record.platform.release, row.observedRelease],
    filesystemMismatch(row, record),
    ["primitive", record.primitive, row.primitive],
    [
      "bootIdentitySource",
      record.bootIdentitySource.source,
      row.bootIdentitySource,
    ],
  ];
  return pairs
    .filter(([, observed, qualified]) => observed !== qualified)
    .map(([name, observed, qualified]) =>
      name === "release"
        ? `release ${observed} differs from the row's observedRelease ${qualified}`
        : `${name} ${observed} differs from the row's ${qualified}`,
    );
}

function caseProblems(
  run: CapabilityQualificationRun,
  row: StateCase,
): readonly string[] {
  const found = run.cases.filter((entry) => entry.id === row.id);
  if (row.status !== "executable") {
    if (found.length === 0)
      return [`the ${run.entry} run has no result for ${row.id}`];
    return found.every((entry) => entry.result === "unproved")
      ? []
      : [
          `${row.id} is pending in the case table, so the ${run.entry} run must record it unproved`,
        ];
  }
  const only = otherEntryOnly(row, run.entry);
  if (only !== undefined)
    return found.length > 0 &&
      found.every(
        (entry) =>
          entry.result === "not-runnable" && entry.reason === only.reason,
      )
      ? []
      : [
          `${row.id} runs only through ${only.entry}, so the ${run.entry} run must mark it not-runnable with the case table's reason`,
        ];
  if (found.length === 0)
    return [`the ${run.entry} run has no result for ${row.id}`];
  const worst = found.find((entry) => entry.result !== "pass");
  if (worst === undefined) return [];
  return worst.result === "not-runnable"
    ? [
        `${row.id} is marked not-runnable in the ${run.entry} run, but the case table runs it there`,
      ]
    : [`${row.id} is ${worst.result} in the ${run.entry} run`];
}

function repeated(values: Iterable<string>): readonly string[] {
  const seen = new Set<string>();
  const duplicates = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) duplicates.add(value);
    seen.add(value);
  }
  return [...duplicates];
}

type ChangedQualifiedFiles =
  | {
      readonly status: "found";
      readonly files: readonly [string, ...string[]];
    }
  | { readonly status: "commit-missing" }
  | { readonly status: "none-in-diff" };

function changedQualifiedFiles(
  checkoutRoot: string,
  commit: string,
  bound: GitBound,
): ChangedQualifiedFiles {
  const result = runGit(
    checkoutRoot,
    ["diff", "--name-only", "--no-renames", "-z", commit, "HEAD", "--"],
    bound.diffMilliseconds === undefined
      ? bound
      : { ...bound, milliseconds: bound.diffMilliseconds },
  );
  if (result.signalCode !== null && result.signalCode !== undefined)
    throw new Error(`git diff failed: signal ${String(result.signalCode)}`);
  if (result.exitCode !== 0) {
    const stderr = result.stderr.toString("utf8").replace(/\s+/g, " ").trim();
    if (/bad object|unknown revision/i.test(stderr))
      return { status: "commit-missing" };
    const detail = stderr !== "" ? stderr : `exit ${String(result.exitCode)}`;
    throw new Error(`git diff failed: ${detail}`);
  }
  const paths = result.stdout
    .toString("utf8")
    .split("\0")
    .filter((path) => path !== "" && isQualifiedRepoPath(path))
    .sort(byText);
  const [first, ...rest] = paths;
  return first === undefined
    ? { status: "none-in-diff" }
    : { status: "found", files: [first, ...rest] };
}

function staleSourceHashProblem(
  run: CapabilityQualificationRun,
  currentHash: string,
  checkoutRoot: string,
  bound: GitBound,
): string {
  const base = `the ${run.entry} run's sourceHash ${run.sourceHash} is not the qualified source's ${currentHash}`;
  const changed = changedQualifiedFiles(checkoutRoot, run.commit, bound);
  switch (changed.status) {
    case "found":
      return `${base}; changed qualified files: ${changed.files.join(", ")}. Repair: ${qualificationRunCommand}`;
    case "commit-missing":
      return `${base}; cannot name changed qualified files (commit ${run.commit} is not in this checkout). Repair: ${qualificationRunCommand}`;
    case "none-in-diff":
      return `${base}; cannot name changed qualified files (no qualified file changed between ${run.commit} and HEAD). Repair: ${qualificationRunCommand}`;
    default: {
      const unhandled: never = changed;
      return unhandled;
    }
  }
}

function runProblems(
  record: CapabilityQualificationRecord,
  currentHash: string,
  cases: readonly StateCase[],
  checkoutRoot: string,
  bound: GitBound,
): readonly string[] {
  const entries = record.runs.map((run) => run.entry);
  const shape =
    entries.join(",") === runEntries.join(",")
      ? []
      : [
          `the record holds runs [${entries.join(", ")}]; a row needs fixture.ts, then index.ts`,
        ];
  const covered = capabilityQualificationCases(cases);
  return [
    ...shape,
    ...record.runs.flatMap((run) => [
      ...(run.sourceHash === currentHash
        ? []
        : [staleSourceHashProblem(run, currentHash, checkoutRoot, bound)]),
      ...repeated(run.cases.map(({ id }) => id)).map(
        (id) => `the ${run.entry} run lists ${id} more than once`,
      ),
      ...covered.flatMap((row) => caseProblems(run, row)),
    ]),
  ];
}

function calendarDate(date: string): boolean {
  const parts = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  if (parts === null) return false;
  const [year, month, day] = parts.slice(1).map(Number);
  const read = new Date(Date.UTC(year ?? 0, (month ?? 0) - 1, day ?? 0));
  return read.toISOString().slice(0, 10) === date;
}

function textList(
  entries: readonly unknown[],
  where: string,
): readonly string[] {
  return entries.map((entry, index) => {
    if (typeof entry !== "string" || entry.trim() === "")
      throw new Error(`${where}[${index}] is not non-empty text`);
    return entry;
  });
}

function parseReviewPart(source: unknown, where: string): ReviewPartEntry {
  const entry = fields(source, ["part", "applied", "notApplied", "why"], where);
  const part = entry.text("part");
  if (part.trim() === "") throw new Error(`${where}.part is empty`);
  const applied = textList(entry.list("applied"), `${where}.applied`);
  const notApplied = textList(entry.list("notApplied"), `${where}.notApplied`);
  const why = entry.text("why");
  if (why.trim() === "") throw new Error(`${where}.why is empty`);
  if (applied.length === 0 && notApplied.length === 0)
    throw new Error(`${where} lists nothing in applied or notApplied`);
  return { part, applied, notApplied, why };
}

function parseReviewRuns(
  source: unknown,
  where: string,
): Readonly<Record<RunEntry, string>> {
  const entry = fields(source, runEntries, where);
  const fixture = entry.text("fixture.ts");
  const index = entry.text("index.ts");
  if (fixture.trim() === "") throw new Error(`${where}["fixture.ts"] is empty`);
  if (index.trim() === "") throw new Error(`${where}["index.ts"] is empty`);
  return { "fixture.ts": fixture, "index.ts": index };
}

export function parseReviewRecord(
  text: string,
): CapabilityQualificationReviewRecord {
  const parsed: unknown = JSON.parse(text);
  const record = fields(
    parsed,
    ["schema", "row", "session", "date", "sourceHash", "runs", "parts"],
    "the review record",
  );
  const schema = record.text("schema");
  if (schema !== reviewRecordSchema)
    throw new Error(`the schema is ${schema}, not ${reviewRecordSchema}`);
  return {
    schema,
    row: record.text("row"),
    session: record.text("session"),
    date: record.text("date"),
    sourceHash: shaped(
      record.text("sourceHash"),
      /^[0-9a-f]{64}$/,
      "the review record.sourceHash",
    ),
    runs: parseReviewRuns(record.value("runs"), "the review record.runs"),
    parts: record
      .list("parts")
      .map((entry, index) => parseReviewPart(entry, `parts[${index}]`)),
  };
}

function reviewRecordProblems(
  row: CapabilityQualificationRow,
  record: CapabilityQualificationRecord,
  review: CapabilityQualificationReviewRecord,
): readonly string[] {
  const { session, date } = row.evidence.review;
  const covered = new Set(review.parts.map((entry) => entry.part));
  return [
    ...(review.row === row.id
      ? []
      : [`the review record is for row ${review.row}`]),
    ...(session.trim() === "" || review.session === session
      ? []
      : [`the review record names session ${review.session}, not ${session}`]),
    ...(!calendarDate(date) || review.date === date
      ? []
      : [`the review record names date ${review.date}, not ${date}`]),
    ...repeated(review.parts.map(({ part }) => part)).map(
      (part) => `the review record lists ${part} more than once`,
    ),
    ...closureReviewParts
      .filter((part) => !covered.has(part.id))
      .map((part) => `the review record omits ${part.id}`),
    ...record.runs.flatMap((run) =>
      review.sourceHash === run.sourceHash
        ? []
        : [
            `the review record names sourceHash ${review.sourceHash}, not the ${run.entry} run's ${run.sourceHash}`,
          ],
    ),
    ...record.runs.flatMap((run) =>
      review.runs[run.entry] === run.session
        ? []
        : [
            `the review record names ${run.entry} run session ${review.runs[run.entry]}, not ${run.session}`,
          ],
    ),
  ];
}

function reviewProblems(
  row: CapabilityQualificationRow,
  record: CapabilityQualificationRecord,
  root: string,
  bound: GitBound,
): readonly string[] {
  const { session, date, record: citedReview } = row.evidence.review;
  const expectedReview = reviewRecordPath(row.id);
  const trimmedSession = session.trim();
  const problems: string[] = [
    ...(trimmedSession === "" ? ["the row names no reviewing session"] : []),
    ...(calendarDate(date)
      ? []
      : ["the row names no review date (YYYY-MM-DD)"]),
    ...(trimmedSession === ""
      ? []
      : record.runs
          .filter((run) => run.session.trim() === trimmedSession)
          .map(
            (run) => `the reviewing session ${session} also ran ${run.entry}`,
          )),
  ];
  if (citedReview !== expectedReview)
    return [
      ...problems,
      `the row cites review record ${citedReview}; a row cites its committed review record ${expectedReview}`,
    ];
  const committed = committedText(root, expectedReview, bound);
  if (committed === undefined)
    return [...problems, `no committed review record at ${expectedReview}`];
  try {
    return [
      ...problems,
      ...reviewRecordProblems(row, record, parseReviewRecord(committed)),
    ];
  } catch (error) {
    return [
      ...problems,
      `${expectedReview} is not a review record: ${messageOf(error)}`,
    ];
  }
}

const gitMilliseconds = 4_000;

export type GitBound = {
  readonly environment?: Readonly<Record<string, string | undefined>>;
  readonly milliseconds?: number;
  readonly diffMilliseconds?: number;
};

function runGit(
  checkoutRoot: string,
  args: readonly string[],
  bound: GitBound,
): Bun.SyncSubprocess<"pipe", "pipe"> {
  const limit = bound.milliseconds ?? gitMilliseconds;
  const subcommand = args[0] ?? "git";
  const result = Bun.spawnSync(["git", "-C", checkoutRoot, ...args], {
    env: {
      ...withoutRepositoryLocation(bound.environment ?? process.env),
      ...gitEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: limit,
    killSignal: "SIGKILL",
  });
  if (result.exitedDueToTimeout)
    throw new Error(
      `git ${subcommand} did not finish within ${String(limit)} ms`,
    );
  return result;
}

function committedText(
  checkoutRoot: string,
  path: string,
  bound: GitBound,
): string | undefined {
  const result = runGit(
    checkoutRoot,
    ["cat-file", "blob", `HEAD:${path}`],
    bound,
  );
  return result.exitCode === 0 ? result.stdout.toString("utf8") : undefined;
}

export function rowProblems(
  row: CapabilityQualificationRow,
  root: string,
  currentHash: string,
  cases: readonly StateCase[] = stateCases,
  bound: GitBound = {},
): readonly string[] {
  const expected = recordPath(row.id);
  if (row.evidence.record !== expected)
    return [
      `${row.id} cites ${row.evidence.record}; a row cites its committed capability qualification record ${expected}`,
    ];
  const checkoutRoot = ownCheckout(root);
  const committed = committedText(checkoutRoot, expected, bound);
  if (committed === undefined)
    return [
      `${row.id}: no committed capability qualification record at ${expected}`,
    ];
  let record: CapabilityQualificationRecord;
  try {
    record = parseRecord(committed);
  } catch (error) {
    return [
      `${row.id}: ${expected} is not a capability qualification record: ${messageOf(error)}`,
    ];
  }
  const problems = [
    ...(record.row === row.id ? [] : [`the record is for row ${record.row}`]),
    ...(record.factSource === "observed"
      ? []
      : [`factSource is ${record.factSource}, not observed`]),
    ...matchProblems(row, record),
    ...(record.bootIdentitySource.readable
      ? []
      : [
          "the boot identity was unreadable in the capability qualification run",
        ]),
    ...runProblems(record, currentHash, cases, checkoutRoot, bound),
    ...reviewProblems(row, record, checkoutRoot, bound),
  ];
  return problems.map((problem) => `${row.id}: ${problem}`);
}
