import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  readFileSync,
  realpathSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, relative, sep } from "node:path";
import { pathToFileURL } from "node:url";
import ts from "typescript";
import {
  capabilityQualificationTable,
  movedStateRoot,
} from "../../../kernel/src/addons/state/capability-qualification-table.ts";
import type {
  CapabilityQualificationRow,
  DarwinQualificationRow,
  LinuxQualificationRow,
} from "../../../kernel/src/addons/state/capability-qualification-table.ts";
import { nonCheckoutRepair } from "../../../scripts/doctor.ts";
import { ownedFolders } from "../../support/fixture-files.ts";
import { commitIn, initRepository } from "../../support/git-fixture.ts";
import {
  capabilityQualificationCases,
  closureCoverageProblems,
  closureReviewParts,
  parseReviewRecord,
  qualificationRunCommand,
  qualifiedDirectImports,
  qualifiedSourceFiles,
  recordPath,
  recordSchema,
  requiredCaseIds,
  reviewRecordPath,
  reviewRecordSchema,
  rowProblems,
  runEntries,
  sourceHash,
} from "./capability-qualification-record.ts";
import type {
  CapabilityQualificationRecord,
  CapabilityQualificationReviewRecord,
  CapabilityQualificationRun,
  CaseResult,
  RunEntry,
  SourceFile,
} from "./capability-qualification-record.ts";
import { stateCases } from "./cases.ts";
import type { StateCase } from "./cases.ts";
import { caseTest } from "./harness.ts";

const folder = ownedFolders();
const repository = join(import.meta.dir, "..", "..", "..");

caseTest("Q03.a-row-cites-capability-qualification-record", () => {
  const current = sourceHash(qualifiedSourceFiles(repository));
  expect(current).toMatch(/^[0-9a-f]{64}$/);
  for (const row of capabilityQualificationTable)
    expect({
      row: row.id,
      problems: rowProblems(row, repository, current),
    }).toEqual({ row: row.id, problems: [] });
  return Promise.resolve();
});

test("the capability qualification run covers the closure and stopped-owner cases the design names, from the case table", () => {
  const families = [
    ...["K02", "K03", "K06", "K07", "K08", "K11"],
    ...["O04", "O05", "O07", "O09"],
  ];
  const explicitCases = [
    "O01.a",
    "O01.b",
    "O03.a",
    "O03.b",
    "O03.c",
    "P06.b",
    "Q02.e",
    "T04.b",
  ];
  const expected = stateCases
    .filter(
      (row) =>
        (families.includes(row.id.slice(0, 3)) &&
          row.id.slice(0, 5) !== "K11.b") ||
        explicitCases.includes(row.id.slice(0, 5)),
    )
    .map((row) => row.id);
  const selected = capabilityQualificationCases().map((row) => row.id);
  expect(selected).toEqual(expected);
  expect(selected).toContain("K11.e-transaction-waits-for-started-effects");
  expect(selected).toContain("K11.h-post-lease-reread-refuses-stale");
  expect(selected.some((id) => id.startsWith("K04."))).toBe(false);
  expect(selected.some((id) => id.startsWith("P06.a"))).toBe(false);
  expect(selected.some((id) => id.startsWith("T04.a"))).toBe(false);
  expect(
    selected.filter((id) => id.startsWith("Q02.")).map((id) => id.slice(0, 5)),
  ).toEqual(["Q02.e"]);
});

test("every closure part in the map is covered by the capability qualification run selection", () => {
  expect(closureReviewParts.map((part) => part.id)).toEqual([
    "V-22.1",
    "V-22.2",
    "V-22.3",
    "V-22.4",
    "V-22.5",
    "V-22.6",
    "V-42",
  ]);
  expect(closureCoverageProblems()).toEqual([]);
});

test("closureCoverageProblems reports a part with no cases or an uncovered case", () => {
  const emptyPart = {
    id: "V-22.1",
    summary: "empty",
    cases: [],
  };
  expect(
    closureCoverageProblems(capabilityQualificationCases(), [emptyPart]),
  ).toEqual(["V-22.1 maps to no case"]);
  const missingPart = {
    id: "V-22.6",
    summary: "missing",
    cases: ["T04.b-held-lock-never-75"],
  };
  const withoutT04b = capabilityQualificationCases().filter(
    (row) => row.id !== "T04.b-held-lock-never-75",
  );
  expect(closureCoverageProblems(withoutT04b, [missingPart])).toEqual([
    "V-22.6 has uncovered case: T04.b-held-lock-never-75",
  ]);
});

test("each capability qualification run requires the cases the case table runs through its entry", () => {
  const covered = capabilityQualificationCases();
  for (const entry of runEntries)
    for (const row of covered)
      expect({
        id: row.id,
        entry,
        required: requiredCaseIds(entry).includes(row.id),
      }).toEqual({
        id: row.id,
        entry,
        required:
          row.status === "executable" &&
          (row.onlyThrough === undefined || row.onlyThrough.entry === entry),
      });
  expect(
    covered.filter(
      (row) =>
        row.status === "executable" && row.onlyThrough?.entry === "fixture.ts",
    ).length,
  ).toBeGreaterThan(0);
  const q02e = covered.filter((row) => row.id.startsWith("Q02.e-"));
  expect(q02e.length).toBe(1);
  for (const row of q02e) {
    expect(requiredCaseIds("index.ts")).toContain(row.id);
    expect(requiredCaseIds("fixture.ts")).not.toContain(row.id);
  }
});

test("K11.f and any later K11 case join both runs' required cases the moment the case table holds them, and K11.b never does", () => {
  const executable = {
    status: "executable",
    layer: "process",
    platform: "coordination",
    sources: "test",
    observation: "test",
    red: "test",
  } as const;
  const rows: readonly StateCase[] = [
    { ...executable, id: "K11.b-delegate-other-boot-closes" },
    { ...executable, id: "K11.f-record-hidden-in-torn-tail-refuses" },
    { ...executable, id: "K11.g-no-append-after-torn-tail" },
  ];
  for (const entry of runEntries)
    expect(requiredCaseIds(entry, rows)).toEqual([
      "K11.f-record-hidden-in-torn-tail-refuses",
      "K11.g-no-append-after-torn-tail",
    ]);
});

test("a case added to a covered family joins the capability qualification run without an edit", () => {
  const added = {
    id: "K11.a-delegate-same-boot-refused",
    status: "executable",
    layer: "process",
    platform: "coordination",
    sources: "test",
    observation: "test",
    red: "test",
  } as const;
  const notCovered = { ...added, id: "K11.b-delegate-other-boot-closes" };
  const pending = {
    id: "K11.c-torn-tail-closes",
    status: "pending",
    supplier: "T2-slice-B",
    reason: "Not built yet.",
    sources: "test",
    observation: "test",
    red: "test",
  } as const;
  const rows = [added, notCovered, pending];
  expect(capabilityQualificationCases(rows).map((row) => row.id)).toEqual([
    "K11.a-delegate-same-boot-refused",
    "K11.c-torn-tail-closes",
  ]);
  expect(requiredCaseIds("fixture.ts", rows)).toEqual([
    "K11.a-delegate-same-boot-refused",
  ]);
  expect(
    requiredCaseIds("fixture.ts", [
      added,
      notCovered,
      { ...added, id: "K11.c-torn-tail-closes" },
    ]),
  ).toEqual(["K11.a-delegate-same-boot-refused", "K11.c-torn-tail-closes"]);
});

const rowId = "linux-7-btrfs";
const current = "c".repeat(64);
const both = {
  id: "K02.a-kill-after-effect-two-later-changes",
  status: "executable",
  layer: "process",
  platform: "coordination",
  sources: "test",
  observation: "test",
  red: "test",
} as const;
const testEntryOnly = {
  ...both,
  id: "K06.e-kill-before-closure-publication",
  onlyThrough: { entry: "fixture.ts", reason: "Waits for a pause point." },
} as const;
const indexOnly = {
  ...both,
  id: "Q02.e-production-row-closes",
  onlyThrough: { entry: "index.ts", reason: "Needs the row in the table." },
} as const;
const pendingRow = {
  id: "K08.c-surviving-delegate-process",
  status: "pending",
  supplier: "T2-slice-B",
  reason: "Needs a delegated program.",
  sources: "test",
  observation: "test",
  red: "test",
} as const;
const table: readonly StateCase[] = [
  both,
  testEntryOnly,
  indexOnly,
  pendingRow,
];

function resultsFor(entry: RunEntry): readonly CaseResult[] {
  return table.map((entryRow): CaseResult => {
    if (entryRow.status === "pending")
      return { id: entryRow.id, result: "unproved", detail: "pending" };
    const only = entryRow.onlyThrough;
    return only !== undefined && only.entry !== entry
      ? { id: entryRow.id, result: "not-runnable", reason: only.reason }
      : { id: entryRow.id, result: "pass", detail: "passed" };
  });
}

function changed(
  entry: RunEntry,
  id: string,
  result: CaseResult | undefined,
): readonly CaseResult[] {
  return resultsFor(entry).flatMap((each) =>
    each.id !== id ? [each] : result === undefined ? [] : [result],
  );
}

function row(
  changes: Partial<LinuxQualificationRow> = {},
): LinuxQualificationRow {
  return {
    id: rowId,
    os: "linux",
    majorRelease: "7",
    observedRelease: "7.2.12-orbstack-00394-gbecdd6130068",
    filesystem: { name: "btrfs", type: 0x9123683e },
    primitive: "linux flock(LOCK_EX|LOCK_NB) through libc.so.6",
    bootIdentitySource: "/proc/sys/kernel/random/boot_id",
    processIdentity: "boot identity only",
    namespace: "non-root in a container",
    delegatedWriters: "closure after a delegate start needs another boot",
    failureCases: [movedStateRoot],
    evidence: {
      record: recordPath(rowId),
      review: {
        session: "local_review-session",
        date: "2026-11-20",
        record: reviewRecordPath(rowId),
      },
    },
    ...changes,
  };
}

function reviewRecord(
  changes: Partial<CapabilityQualificationReviewRecord> = {},
): CapabilityQualificationReviewRecord {
  return {
    schema: reviewRecordSchema,
    row: rowId,
    session: "local_review-session",
    date: "2026-11-20",
    sourceHash: current,
    runs: {
      "fixture.ts": "local_fixture-run-session",
      "index.ts": "local_index-run-session",
    },
    parts: closureReviewParts.map((part) => ({
      part: part.id,
      applied: part.cases,
      notApplied:
        part.id === "V-22.1"
          ? ["reclaim-only controls (reclaim unavailable)"]
          : [],
      why: `${part.summary}: verified against the committed record.`,
    })),
    ...changes,
  };
}

function run(
  entry: CapabilityQualificationRun["entry"],
  changes: Partial<CapabilityQualificationRun> = {},
): CapabilityQualificationRun {
  return {
    entry,
    session:
      entry === "fixture.ts"
        ? "local_fixture-run-session"
        : "local_index-run-session",
    commit: "a".repeat(40),
    sourceHash: current,
    started: "2026-11-20T01:00:00.000Z",
    ended: "2026-11-20T01:05:00.000Z",
    cases: resultsFor(entry),
    ...changes,
  };
}

function record(
  changes: Partial<CapabilityQualificationRecord> = {},
): CapabilityQualificationRecord {
  return {
    schema: recordSchema,
    row: rowId,
    factSource: "observed",
    platform: {
      os: "linux",
      release: "7.2.12-orbstack-00394-gbecdd6130068",
      majorRelease: "7",
      architecture: "arm64",
      runtime: "bun 1.4.4",
      distribution: "Debian GNU/Linux 13 (trixie)",
      cLibrary: "glibc 2.41",
      container: true,
    },
    filesystem: { type: 0x9123683e },
    primitive: "linux flock(LOCK_EX|LOCK_NB) through libc.so.6",
    bootIdentitySource: {
      source: "/proc/sys/kernel/random/boot_id",
      readable: true,
    },
    runs: [run("fixture.ts"), run("index.ts")],
    ...changes,
  };
}

function committedRoot(
  text: string | undefined,
  reviewText: string | null = `${JSON.stringify(reviewRecord(), null, 2)}\n`,
): string {
  const root = folder("c3-record-");
  initRepository(root);
  commitIn(root, "the record under test", {
    ...(text === undefined ? {} : { [recordPath(rowId)]: text }),
    ...(reviewText === null ? {} : { [reviewRecordPath(rowId)]: reviewText }),
  });
  return root;
}

function problemsFor(
  cited: CapabilityQualificationRow,
  committed: CapabilityQualificationRecord | undefined,
  cases: readonly StateCase[] = table,
  committedReview: CapabilityQualificationReviewRecord | null = reviewRecord(),
): readonly string[] {
  const text =
    committed === undefined
      ? undefined
      : `${JSON.stringify(committed, null, 2)}\n`;
  const reviewText =
    committedReview === null
      ? null
      : `${JSON.stringify(committedReview, null, 2)}\n`;
  return rowProblems(cited, committedRoot(text, reviewText), current, cases);
}

test("Q03.a accepts a row whose record holds both runs, every required case passed, on the current source", () => {
  expect(problemsFor(row(), record())).toEqual([]);
});

test("Q03.a refuses a row with no capability qualification record", () => {
  expect(problemsFor(row(), undefined)).toEqual([
    `${rowId}: no committed capability qualification record at ${recordPath(rowId)}`,
  ]);
});

test("Q03.a refuses a record that is only in the working tree, and accepts it once committed", () => {
  const root = committedRoot(undefined);
  const text = `${JSON.stringify(record(), null, 2)}\n`;
  const path = join(root, recordPath(rowId));
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
  expect(rowProblems(row(), root, current, table)).toEqual([
    `${rowId}: no committed capability qualification record at ${recordPath(rowId)}`,
  ]);
  commitIn(root, "commit the record", { [recordPath(rowId)]: text });
  expect(rowProblems(row(), root, current, table)).toEqual([]);
});

test("Q03.a reads the committed record, not a changed working copy", () => {
  const root = committedRoot(`${JSON.stringify(record(), null, 2)}\n`);
  writeFileSync(
    join(root, recordPath(rowId)),
    JSON.stringify(record({ factSource: "overridden" })),
  );
  expect(rowProblems(row(), root, current, table)).toEqual([]);
  const failing = committedRoot(
    `${JSON.stringify(record({ factSource: "overridden" }), null, 2)}\n`,
  );
  writeFileSync(
    join(failing, recordPath(rowId)),
    `${JSON.stringify(record(), null, 2)}\n`,
  );
  expect(rowProblems(row(), failing, current, table)).toEqual([
    `${rowId}: factSource is overridden, not observed`,
  ]);
});

test("Q03.a refuses a row that cites a hosted run link", () => {
  const link = "https://github.com/nathanvale/agent-cli-kernel/actions/runs/1";
  const cited = row({ evidence: { ...row().evidence, record: link } });
  expect(problemsFor(cited, record())).toEqual([
    `${rowId} cites ${link}; a row cites its committed capability qualification record ${recordPath(rowId)}`,
  ]);
});

test("Q03.a refuses a record whose factSource is not observed", () => {
  expect(problemsFor(row(), record({ factSource: "overridden" }))).toEqual([
    `${rowId}: factSource is overridden, not observed`,
  ]);
});

test("Q03.a refuses a record made for another row", () => {
  expect(problemsFor(row(), record({ row: "linux-7-ext4" }))).toEqual([
    `${rowId}: the record is for row linux-7-ext4`,
  ]);
});

const mismatches: readonly (readonly [
  string,
  CapabilityQualificationRecord,
  string,
])[] = [
  [
    "os",
    record({ platform: { ...record().platform, os: "darwin" } }),
    "os darwin differs from the row's linux",
  ],
  [
    "majorRelease",
    record({ platform: { ...record().platform, majorRelease: "6" } }),
    "majorRelease 6 differs from the row's 7",
  ],
  [
    "observedRelease",
    record({ platform: { ...record().platform, release: "7.3.1" } }),
    "release 7.3.1 differs from the row's observedRelease 7.2.12-orbstack-00394-gbecdd6130068",
  ],
  [
    "filesystem",
    record({ filesystem: { type: 0xef53 } }),
    "filesystem type 0xEF53 differs from the row's 0x9123683E",
  ],
  [
    "primitive",
    record({ primitive: "darwin O_EXLOCK at open" }),
    "primitive darwin O_EXLOCK at open differs from the row's linux flock(LOCK_EX|LOCK_NB) through libc.so.6",
  ],
  [
    "bootIdentitySource",
    record({
      bootIdentitySource: { source: "/proc/self/boot", readable: true },
    }),
    "bootIdentitySource /proc/self/boot differs from the row's /proc/sys/kernel/random/boot_id",
  ],
];

for (const [field, committed, problem] of mismatches)
  test(`Q03.a refuses a record whose ${field} does not match the row`, () => {
    expect(problemsFor(row(), committed)).toEqual([`${rowId}: ${problem}`]);
  });

test("Q03.a refuses a record whose boot identity was unreadable", () => {
  const committed = record({
    bootIdentitySource: { ...record().bootIdentitySource, readable: false },
  });
  expect(problemsFor(row(), committed)).toEqual([
    `${rowId}: the boot identity was unreadable in the capability qualification run`,
  ]);
});

function problemsWithRun(
  entry: RunEntry,
  cases: readonly CaseResult[],
): readonly string[] {
  const runs = runEntries.map((each) =>
    each === entry ? run(each, { cases }) : run(each),
  );
  return problemsFor(row(), record({ runs }));
}

test("Q03.a refuses a record with a failed required case", () => {
  expect(
    problemsWithRun(
      "index.ts",
      changed("index.ts", both.id, {
        id: both.id,
        result: "fail",
        detail: "failed",
      }),
    ),
  ).toEqual([`${rowId}: ${both.id} is fail in the index.ts run`]);
});

test("Q03.a refuses a record whose required case is unproved", () => {
  expect(
    problemsWithRun(
      "fixture.ts",
      changed("fixture.ts", both.id, {
        id: both.id,
        result: "unproved",
        detail: "UNPROVED on darwin: fail-closed control only",
      }),
    ),
  ).toEqual([`${rowId}: ${both.id} is unproved in the fixture.ts run`]);
});

test("Q03.a refuses a second run missing a case it can run", () => {
  expect(
    problemsWithRun("index.ts", changed("index.ts", both.id, undefined)),
  ).toEqual([`${rowId}: the index.ts run has no result for ${both.id}`]);
});

test("Q03.a refuses a second run with no Q02.e result", () => {
  expect(
    problemsWithRun("index.ts", changed("index.ts", indexOnly.id, undefined)),
  ).toEqual([`${rowId}: the index.ts run has no result for ${indexOnly.id}`]);
});

test("Q03.a refuses a run that marks a case not-runnable when the case table runs it there", () => {
  expect(
    problemsWithRun(
      "index.ts",
      changed("index.ts", both.id, {
        id: both.id,
        result: "not-runnable",
        reason: "Claimed without the case table.",
      }),
    ),
  ).toEqual([
    `${rowId}: ${both.id} is marked not-runnable in the index.ts run, but the case table runs it there`,
  ]);
});

const unmarked: readonly (readonly [
  string,
  RunEntry,
  string,
  CaseResult | undefined,
])[] = [
  [
    "passes a test-entry-only case through index.ts",
    "index.ts",
    testEntryOnly.id,
    { id: testEntryOnly.id, result: "pass", detail: "passed" },
  ],
  [
    "leaves out a test-entry-only case",
    "index.ts",
    testEntryOnly.id,
    undefined,
  ],
  [
    "marks a test-entry-only case not-runnable with a reason the case table does not give",
    "index.ts",
    testEntryOnly.id,
    {
      id: testEntryOnly.id,
      result: "not-runnable",
      reason: "Waits for something else.",
    },
  ],
  [
    "passes Q02.e through the test entry",
    "fixture.ts",
    indexOnly.id,
    { id: indexOnly.id, result: "pass", detail: "passed" },
  ],
];

for (const [shape, entry, id, result] of unmarked)
  test(`Q03.a refuses a run that ${shape}`, () => {
    const only = table.find((each) => each.id === id);
    const through =
      only?.status === "executable" ? only.onlyThrough?.entry : undefined;
    expect(problemsWithRun(entry, changed(entry, id, result))).toEqual([
      `${rowId}: ${id} runs only through ${through ?? ""}, so the ${entry} run must mark it not-runnable with the case table's reason`,
    ]);
  });

const unreadable: readonly (readonly [string, string, string])[] = [
  [
    "another schema",
    JSON.stringify({
      ...record(),
      schema: "capability-qualification-record/2",
    }),
    "the schema is capability-qualification-record/2, not capability-qualification-record/1",
  ],
  [
    "an extra field",
    JSON.stringify({ ...record(), hostname: "pilot" }),
    "the record has fields [bootIdentitySource, factSource, filesystem, hostname, platform, primitive, row, runs, schema], not [bootIdentitySource, factSource, filesystem, platform, primitive, row, runs, schema]",
  ],
  [
    "a not-runnable case with no reason field",
    JSON.stringify({
      ...record(),
      runs: [
        {
          ...run("fixture.ts"),
          cases: [
            {
              id: indexOnly.id,
              result: "not-runnable",
            },
          ],
        },
        run("index.ts"),
      ],
    }),
    "runs[0].cases[0] has fields [id, result], not [id, reason, result]",
  ],
  [
    "a not-runnable case that also carries a detail",
    JSON.stringify({
      ...record(),
      runs: [
        {
          ...run("fixture.ts"),
          cases: [
            {
              id: indexOnly.id,
              result: "not-runnable",
              reason: indexOnly.onlyThrough.reason,
              detail: "runs only through index.ts",
            },
          ],
        },
        run("index.ts"),
      ],
    }),
    "runs[0].cases[0] has fields [detail, id, reason, result], not [id, reason, result]",
  ],
  [
    "a malformed sourceHash",
    JSON.stringify({
      ...record(),
      runs: [
        run("fixture.ts", { sourceHash: "c".repeat(63) }),
        run("index.ts"),
      ],
    }),
    "runs[0].sourceHash is malformed",
  ],
  [
    "a short commit",
    JSON.stringify({
      ...record(),
      runs: [run("fixture.ts", { commit: "abc1234" }), run("index.ts")],
    }),
    "runs[0].commit is malformed",
  ],
];

for (const [shape, text, why] of unreadable)
  test(`Q03.a refuses a record with ${shape}`, () => {
    const root = committedRoot(text);
    expect(rowProblems(row(), root, current, table)).toEqual([
      `${rowId}: ${recordPath(rowId)} is not a capability qualification record: ${why}`,
    ]);
  });

test("Q03.a requires K11.f in both runs once the case table holds it", () => {
  const k11f = {
    ...both,
    id: "K11.f-record-hidden-in-torn-tail-refuses",
  } as const;
  const withK11f = [...table, k11f];
  expect(problemsFor(row(), record(), withK11f)).toEqual([
    `${rowId}: the fixture.ts run has no result for ${k11f.id}`,
    `${rowId}: the index.ts run has no result for ${k11f.id}`,
  ]);
  const passed = { id: k11f.id, result: "pass", detail: "passed" } as const;
  const runs = runEntries.map((entry) =>
    run(entry, { cases: [...resultsFor(entry), passed] }),
  );
  expect(problemsFor(row(), record({ runs }), withK11f)).toEqual([]);
});

test("Q03.a refuses a record missing a required case", () => {
  expect(
    problemsWithRun("fixture.ts", changed("fixture.ts", both.id, undefined)),
  ).toEqual([`${rowId}: the fixture.ts run has no result for ${both.id}`]);
});

test("Q03.a refuses a record with one capability qualification run only", () => {
  expect(problemsFor(row(), record({ runs: [run("fixture.ts")] }))).toEqual([
    `${rowId}: the record holds runs [fixture.ts]; a row needs fixture.ts, then index.ts`,
  ]);
});

test("Q03.a refuses a record whose sourceHash is stale", () => {
  const stale = "d".repeat(64);
  const old = run("index.ts", { sourceHash: stale });
  expect(
    problemsFor(row(), record({ runs: [run("fixture.ts"), old] })),
  ).toEqual([
    `${rowId}: the index.ts run's sourceHash ${stale} is not the qualified source's ${current}; cannot name changed qualified files (commit ${old.commit} is not in this checkout). Repair: ${qualificationRunCommand}`,
    `${rowId}: the review record names sourceHash ${current}, not the index.ts run's ${stale}`,
  ]);
});

function staleRepository(
  prefix: string,
  baseFiles: Record<string, string | null>,
  headFiles: Record<string, string | null>,
  staleHash: string,
): { readonly root: string; readonly baseSha: string } {
  const root = folder(prefix);
  initRepository(root);
  const base = commitIn(root, "base qualified source", baseFiles);
  const staleRuns = [
    run("fixture.ts", { commit: base.sha, sourceHash: staleHash }),
    run("index.ts", { commit: base.sha, sourceHash: staleHash }),
  ];
  commitIn(root, "head after qualification run", {
    ...headFiles,
    [recordPath(rowId)]:
      `${JSON.stringify(record({ runs: staleRuns }), null, 2)}\n`,
    [reviewRecordPath(rowId)]:
      `${JSON.stringify(reviewRecord({ sourceHash: staleHash }), null, 2)}\n`,
  });
  return { root, baseSha: base.sha };
}

test("Q03.a names changed qualified files and the requalify command when a record is stale", () => {
  const stale = "d".repeat(64);
  const { root } = staleRepository(
    "c3-stale-",
    {
      "kernel/src/addons/state/journal.ts": "export const version = 1;\n",
      "README.md": "v1\n",
    },
    {
      "kernel/src/addons/state/journal.ts": "export const version = 2;\n",
      "README.md": "v2\n",
    },
    stale,
  );
  expect(rowProblems(row(), root, current, table)).toEqual([
    `${rowId}: the fixture.ts run's sourceHash ${stale} is not the qualified source's ${current}; changed qualified files: kernel/src/addons/state/journal.ts. Repair: ${qualificationRunCommand}`,
    `${rowId}: the index.ts run's sourceHash ${stale} is not the qualified source's ${current}; changed qualified files: kernel/src/addons/state/journal.ts. Repair: ${qualificationRunCommand}`,
  ]);
}, 60_000);

test("Q03.a names only changed qualified files across qualified and excluded path classes", () => {
  const qualifiedSamples = [
    "kernel/src/addons/state/journal.ts",
    "kernel/src/addons/programs/run.ts",
    "kernel/src/kernel/state-seam.ts",
    "kernel/src/shared/error-code.ts",
    "kernel/src/shared/rooted-ancestors.ts",
    ...qualifiedDirectImports.map((path) => `kernel/src/${path}`),
  ];
  const nonQualifiedSamples = [
    "kernel/src/addons/state/capability-qualification-table.ts",
    "kernel/src/addons/state/types.d.ts",
    "kernel/src/addons/state/nested/inner.ts",
    "kernel/src/addons/state/GLOSSARY.md",
    "kernel/src/addons/menu/index.ts",
    "README.md",
  ];
  const initialTree: Record<string, string> = Object.fromEntries([
    ...qualifiedSamples.map((path): readonly [string, string] => [
      path,
      "export const v = 1;\n",
    ]),
    ...nonQualifiedSamples.map((path): readonly [string, string] => [
      path,
      "v1\n",
    ]),
  ]);
  const stale = "d".repeat(64);
  const cases: readonly (readonly [
    string,
    Record<string, string | null>,
    readonly string[],
  ])[] = [
    ...qualifiedSamples.map(
      (
        path,
      ): readonly [
        string,
        Record<string, string | null>,
        readonly string[],
      ] => [
        `single qualified ${path}`,
        {
          [path]: "export const v = 2;\n",
          "kernel/src/addons/state/capability-qualification-table.ts": "v2\n",
          "README.md": "v2\n",
        },
        [path],
      ],
    ),
    [
      "multiple qualified files sorted and non-qualified ignored",
      {
        "kernel/src/shared/error-code.ts": "export const v = 2;\n",
        "kernel/src/addons/programs/run.ts": "export const v = 2;\n",
        "kernel/src/addons/state/journal.ts": null,
        "kernel/src/addons/state/types.d.ts": "v2\n",
        "kernel/src/addons/state/nested/inner.ts": "v2\n",
        "kernel/src/addons/menu/index.ts": "v2\n",
      },
      [
        "kernel/src/addons/programs/run.ts",
        "kernel/src/addons/state/journal.ts",
        "kernel/src/shared/error-code.ts",
      ],
    ],
  ];
  for (const [label, diffChanges, expectedFiles] of cases) {
    const { root } = staleRepository(
      "c3-stale-class-",
      initialTree,
      diffChanges,
      stale,
    );
    expect({
      label,
      problems: rowProblems(row(), root, current, table),
    }).toEqual({
      label,
      problems: [
        `${rowId}: the fixture.ts run's sourceHash ${stale} is not the qualified source's ${current}; changed qualified files: ${expectedFiles.join(", ")}. Repair: ${qualificationRunCommand}`,
        `${rowId}: the index.ts run's sourceHash ${stale} is not the qualified source's ${current}; changed qualified files: ${expectedFiles.join(", ")}. Repair: ${qualificationRunCommand}`,
      ],
    });
  }
}, 180_000);

test("Q03.a says it cannot name changed files and still gives the requalify command when diff names no qualified file", () => {
  const stale = "d".repeat(64);
  const { root, baseSha } = staleRepository(
    "c3-stale-uncommitted-",
    {
      "kernel/src/addons/state/journal.ts": "export const v = 1;\n",
      "README.md": "v1\n",
    },
    { "README.md": "v2\n" },
    stale,
  );
  expect(rowProblems(row(), root, current, table)).toEqual([
    `${rowId}: the fixture.ts run's sourceHash ${stale} is not the qualified source's ${current}; cannot name changed qualified files (no qualified file changed between ${baseSha} and HEAD). Repair: ${qualificationRunCommand}`,
    `${rowId}: the index.ts run's sourceHash ${stale} is not the qualified source's ${current}; cannot name changed qualified files (no qualified file changed between ${baseSha} and HEAD). Repair: ${qualificationRunCommand}`,
  ]);
}, 60_000);

test("Q03.a fails with the checkout Repair line outside a git checkout", () => {
  const plain = folder("c3-no-git-");
  expect(() => rowProblems(row(), plain, current, table)).toThrow(
    `${plain} is not a git checkout, so this test cannot read tracked files or history. ${nonCheckoutRepair}`,
  );
});

test("Q03.a reports an unexpected git diff failure instead of reading it as a missing commit", () => {
  const stale = "d".repeat(64);
  const { root } = staleRepository(
    "c3-stale-diff-error-",
    { "kernel/src/addons/state/journal.ts": "export const v = 1;\n" },
    { "kernel/src/addons/state/journal.ts": "export const v = 2;\n" },
    stale,
  );
  const realGit = Bun.which("git");
  if (realGit === null) throw new Error("git is not on PATH");
  const bin = folder("c3-stub-git-diff-fail-");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "diff" ]; then\n    echo "fatal: corrupt object" >&2\n    exit 128\n  fi\ndone\nexec "${realGit}" "$@"\n`,
    { mode: 0o755 },
  );
  expect(() =>
    rowProblems(row(), root, current, table, {
      environment: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      },
    }),
  ).toThrow("git diff failed: fatal: corrupt object");
}, 60_000);

test("Q03.a bounds its stale-file git diff below a test's own timeout", () => {
  const stale = "d".repeat(64);
  const { root } = staleRepository(
    "c3-stale-timeout-",
    { "kernel/src/addons/state/journal.ts": "export const v = 1;\n" },
    { "kernel/src/addons/state/journal.ts": "export const v = 2;\n" },
    stale,
  );
  const realGit = Bun.which("git");
  if (realGit === null) throw new Error("git is not on PATH");
  const bin = folder("c3-stub-git-diff-");
  writeFileSync(
    join(bin, "git"),
    `#!/bin/sh\nfor arg in "$@"; do\n  if [ "$arg" = "diff" ]; then\n    exec sleep 5\n  fi\ndone\nexec "${realGit}" "$@"\n`,
    { mode: 0o755 },
  );
  const started = performance.now();
  expect(() =>
    rowProblems(row(), root, current, table, {
      environment: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH ?? ""}`,
      },
      diffMilliseconds: 300,
    }),
  ).toThrow("git diff did not finish within 300 ms");
  expect(performance.now() - started).toBeLessThan(1_500);
}, 60_000);

test("qualificationRunCommand matches the documented command in capability-qualification README", () => {
  const readme = readFileSync(
    join(repository, "tests/kernel/state/capability-qualification/README.md"),
    "utf8",
  );
  expect(readme).toContain(qualificationRunCommand);
});

const review = row().evidence.review;
const reviewGaps: readonly (readonly [
  string,
  CapabilityQualificationRow["evidence"]["review"],
  string,
])[] = [
  ["reviewing session", { ...review, session: " " }, "no reviewing session"],
  ["date", { ...review, date: "soon" }, "no review date (YYYY-MM-DD)"],
  [
    "real date",
    { ...review, date: "2026-02-30" },
    "no review date (YYYY-MM-DD)",
  ],
  [
    "real date in a common year",
    { ...review, date: "2026-02-29" },
    "no review date (YYYY-MM-DD)",
  ],
  [
    "real month",
    { ...review, date: "2026-13-01" },
    "no review date (YYYY-MM-DD)",
  ],
];

test("Q03.a bounds its git read below a test's own timeout", () => {
  const root = committedRoot(`${JSON.stringify(record(), null, 2)}\n`);
  const bin = folder("c3-stub-git-");
  writeFileSync(join(bin, "git"), "#!/bin/sh\nexec sleep 5\n", {
    mode: 0o755,
  });
  const started = performance.now();
  expect(() =>
    rowProblems(row(), root, current, table, {
      environment: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
      milliseconds: 300,
    }),
  ).toThrow("git cat-file did not finish within 300 ms");
  expect(performance.now() - started).toBeLessThan(1_500);
});

test("Q03.a accepts a review on a leap day", () => {
  const cited = row({
    evidence: { ...row().evidence, review: { ...review, date: "2028-02-29" } },
  });
  expect(
    problemsFor(cited, record(), table, reviewRecord({ date: "2028-02-29" })),
  ).toEqual([]);
});

test("Q03.a refuses a row with no committed review record", () => {
  expect(problemsFor(row(), record(), table, null)).toEqual([
    `${rowId}: no committed review record at ${reviewRecordPath(rowId)}`,
  ]);
});

test("Q03.a refuses a row citing the wrong review record path", () => {
  const wrong = "https://github.com/nathanvale/agent-cli-kernel/pull/1";
  const cited = row({
    evidence: { ...row().evidence, review: { ...review, record: wrong } },
  });
  expect(problemsFor(cited, record())).toEqual([
    `${rowId}: the row cites review record ${wrong}; a row cites its committed review record ${reviewRecordPath(rowId)}`,
  ]);
});

test("Q03.a refuses a review record that omits a closure part", () => {
  const incomplete = reviewRecord({
    parts: reviewRecord().parts.filter((entry) => entry.part !== "V-22.6"),
  });
  expect(problemsFor(row(), record(), table, incomplete)).toEqual([
    `${rowId}: the review record omits V-22.6`,
  ]);
});

test("Q03.a refuses a review record that omits V-42", () => {
  const incomplete = reviewRecord({
    parts: reviewRecord().parts.filter((entry) => entry.part !== "V-42"),
  });
  expect(problemsFor(row(), record(), table, incomplete)).toEqual([
    `${rowId}: the review record omits V-42`,
  ]);
});

test("Q03.a refuses a row whose reviewing session also ran fixture.ts or index.ts", () => {
  const sameAsFixture = row({
    evidence: {
      ...row().evidence,
      review: { ...review, session: "local_fixture-run-session" },
    },
  });
  expect(
    problemsFor(
      sameAsFixture,
      record(),
      table,
      reviewRecord({ session: "local_fixture-run-session" }),
    ),
  ).toEqual([
    `${rowId}: the reviewing session local_fixture-run-session also ran fixture.ts`,
  ]);
  const sameAsIndex = row({
    evidence: {
      ...row().evidence,
      review: { ...review, session: "local_index-run-session" },
    },
  });
  expect(
    problemsFor(
      sameAsIndex,
      record(),
      table,
      reviewRecord({ session: "local_index-run-session" }),
    ),
  ).toEqual([
    `${rowId}: the reviewing session local_index-run-session also ran index.ts`,
  ]);
});

test("Q03.a refuses a review record whose row, session or date disagrees with the row", () => {
  expect(
    problemsFor(row(), record(), table, reviewRecord({ row: "linux-7-ext4" })),
  ).toEqual([`${rowId}: the review record is for row linux-7-ext4`]);
  expect(
    problemsFor(
      row(),
      record(),
      table,
      reviewRecord({ session: "another-review-session" }),
    ),
  ).toEqual([
    `${rowId}: the review record names session another-review-session, not local_review-session`,
  ]);
  expect(
    problemsFor(row(), record(), table, reviewRecord({ date: "2026-11-21" })),
  ).toEqual([
    `${rowId}: the review record names date 2026-11-21, not 2026-11-20`,
  ]);
});

test("Q03.a refuses a review record whose sourceHash or run sessions differ from the row's current runs", () => {
  const staleHash = "0".repeat(64);
  expect(
    problemsFor(
      row(),
      record(),
      table,
      reviewRecord({ sourceHash: staleHash }),
    ),
  ).toEqual([
    `${rowId}: the review record names sourceHash ${staleHash}, not the fixture.ts run's ${current}`,
    `${rowId}: the review record names sourceHash ${staleHash}, not the index.ts run's ${current}`,
  ]);
  expect(
    problemsFor(
      row(),
      record(),
      table,
      reviewRecord({
        runs: {
          "fixture.ts": "stale-fixture-session",
          "index.ts": "local_index-run-session",
        },
      }),
    ),
  ).toEqual([
    `${rowId}: the review record names fixture.ts run session stale-fixture-session, not local_fixture-run-session`,
  ]);
  expect(
    problemsFor(
      row(),
      record(),
      table,
      reviewRecord({
        runs: {
          "fixture.ts": "local_fixture-run-session",
          "index.ts": "stale-index-session",
        },
      }),
    ),
  ).toEqual([
    `${rowId}: the review record names index.ts run session stale-index-session, not local_index-run-session`,
  ]);
  expect(problemsFor(row(), record(), table, reviewRecord())).toEqual([]);
});

test("Q03.a refuses a review record with a repeated part or unreadable shape", () => {
  const first = reviewRecord().parts[0];
  if (first === undefined) throw new Error("No review part.");
  expect(
    problemsFor(
      row(),
      record(),
      table,
      reviewRecord({ parts: [...reviewRecord().parts, first] }),
    ),
  ).toEqual([`${rowId}: the review record lists ${first.part} more than once`]);
  const root = committedRoot(
    `${JSON.stringify(record(), null, 2)}\n`,
    `${JSON.stringify({ ...reviewRecord(), schema: "capability-qualification-review/2" })}\n`,
  );
  expect(rowProblems(row(), root, current, table)).toEqual([
    `${rowId}: ${reviewRecordPath(rowId)} is not a review record: the schema is capability-qualification-review/2, not ${reviewRecordSchema}`,
  ]);
  expect(() =>
    parseReviewRecord(
      JSON.stringify({
        ...reviewRecord(),
        parts: [{ part: "V-42", applied: [], notApplied: [], why: "checked" }],
      }),
    ),
  ).toThrow(new Error("parts[0] lists nothing in applied or notApplied"));
  expect(() =>
    parseReviewRecord(
      JSON.stringify({
        ...reviewRecord(),
        parts: [
          { part: " ", applied: ["Q02.e"], notApplied: [], why: "checked" },
        ],
      }),
    ),
  ).toThrow(new Error("parts[0].part is empty"));
  expect(() =>
    parseReviewRecord(
      JSON.stringify({
        ...reviewRecord(),
        parts: [{ part: "V-42", applied: ["Q02.e"], notApplied: [], why: " " }],
      }),
    ),
  ).toThrow(new Error("parts[0].why is empty"));
  expect(() =>
    parseReviewRecord(
      JSON.stringify({
        ...reviewRecord(),
        parts: [{ part: "V-42", applied: [" "], notApplied: [], why: "ok" }],
      }),
    ),
  ).toThrow(new Error("parts[0].applied[0] is not non-empty text"));
});

test("parseReviewRecord refuses a review record missing sourceHash", () => {
  const withoutSourceHash = Object.fromEntries(
    Object.entries(reviewRecord()).filter(([key]) => key !== "sourceHash"),
  );
  expect(() => parseReviewRecord(JSON.stringify(withoutSourceHash))).toThrow(
    new Error(
      "the review record has fields [date, parts, row, runs, schema, session], not [date, parts, row, runs, schema, session, sourceHash]",
    ),
  );
});

test("parseReviewRecord refuses a review record missing runs", () => {
  const withoutRuns = Object.fromEntries(
    Object.entries(reviewRecord()).filter(([key]) => key !== "runs"),
  );
  expect(() => parseReviewRecord(JSON.stringify(withoutRuns))).toThrow(
    new Error(
      "the review record has fields [date, parts, row, schema, session, sourceHash], not [date, parts, row, runs, schema, session, sourceHash]",
    ),
  );
});

test("parseReviewRecord refuses a review record whose runs keys are not fixture.ts and index.ts", () => {
  expect(() =>
    parseReviewRecord(
      JSON.stringify({
        ...reviewRecord(),
        runs: { "fixture.ts": "local_fixture-run-session" },
      }),
    ),
  ).toThrow(
    new Error(
      "the review record.runs has fields [fixture.ts], not [fixture.ts, index.ts]",
    ),
  );
  expect(() =>
    parseReviewRecord(
      JSON.stringify({
        ...reviewRecord(),
        runs: {
          "fixture.ts": "local_fixture-run-session",
          "index.ts": "local_index-run-session",
          "other.ts": "local_other-run-session",
        },
      }),
    ),
  ).toThrow(
    new Error(
      "the review record.runs has fields [fixture.ts, index.ts, other.ts], not [fixture.ts, index.ts]",
    ),
  );
});

test("parseReviewRecord refuses a review record with an empty run session", () => {
  expect(() =>
    parseReviewRecord(
      JSON.stringify({
        ...reviewRecord(),
        runs: {
          "fixture.ts": " ",
          "index.ts": "local_index-run-session",
        },
      }),
    ),
  ).toThrow(new Error('the review record.runs["fixture.ts"] is empty'));
  expect(() =>
    parseReviewRecord(
      JSON.stringify({
        ...reviewRecord(),
        runs: {
          "fixture.ts": "local_fixture-run-session",
          "index.ts": " ",
        },
      }),
    ),
  ).toThrow(new Error('the review record.runs["index.ts"] is empty'));
});

test("parseReviewRecord refuses a review record whose sourceHash is not 64 lowercase hex", () => {
  expect(() =>
    parseReviewRecord(
      JSON.stringify({
        ...reviewRecord(),
        sourceHash: "A".repeat(64),
      }),
    ),
  ).toThrow(new Error("the review record.sourceHash is malformed"));
  expect(() =>
    parseReviewRecord(
      JSON.stringify({
        ...reviewRecord(),
        sourceHash: "a".repeat(63),
      }),
    ),
  ).toThrow(new Error("the review record.sourceHash is malformed"));
});

test("Q03.a refuses a record whose run session is empty", () => {
  const root = committedRoot(
    `${JSON.stringify(
      record({ runs: [run("fixture.ts", { session: " " }), run("index.ts")] }),
      null,
      2,
    )}\n`,
  );
  expect(rowProblems(row(), root, current, table)).toEqual([
    `${rowId}: ${recordPath(rowId)} is not a capability qualification record: runs[0].session is empty`,
  ]);
});

const pendingResults: readonly (readonly [
  string,
  CaseResult | undefined,
  string,
])[] = [
  [
    "passed",
    { id: pendingRow.id, result: "pass", detail: "passed" },
    `${pendingRow.id} is pending in the case table, so the fixture.ts run must record it unproved`,
  ],
  [
    "left out",
    undefined,
    `the fixture.ts run has no result for ${pendingRow.id}`,
  ],
  [
    "failed",
    { id: pendingRow.id, result: "fail", detail: "failed" },
    `${pendingRow.id} is pending in the case table, so the fixture.ts run must record it unproved`,
  ],
];

for (const [how, result, problem] of pendingResults)
  test(`Q03.a refuses a pending covered case ${how} rather than recorded unproved`, () => {
    expect(
      problemsWithRun(
        "fixture.ts",
        changed("fixture.ts", pendingRow.id, result),
      ),
    ).toEqual([`${rowId}: ${problem}`]);
  });

for (const [name, gap, problem] of reviewGaps)
  test(`Q03.a refuses a row that names no ${name}`, () => {
    const cited = row({ evidence: { ...row().evidence, review: gap } });
    expect(problemsFor(cited, record())).toEqual([
      `${rowId}: the row names ${problem}`,
    ]);
  });

function layout(root: string, files: Readonly<Record<string, string>>): void {
  for (const [path, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), text);
  }
}

const relativeSource = {
  "addons/state/install.ts": "install\n",
  "addons/state/capability-qualification-table.ts": "table\n",
  "addons/state/DESIGN.md": "design\n",
  "addons/programs/index.ts": "programs\n",
  "kernel/capabilities.ts": "capabilities\n",
  "kernel/index.ts": "kernel\n",
  "kernel/state-seam.ts": "seam\n",
  "kernel/types.ts": "types\n",
  "kernel/validation/primitives.ts": "primitives\n",
  "kernel/validation/result.ts": "result\n",
  "shared/error-code.ts": "error-code\n",
  "shared/rooted-ancestors.ts": "rooted-ancestors\n",
} as const;

function sourceTreeUnder(
  sourceFolder: string,
  files: Readonly<Record<string, string>>,
): Readonly<Record<string, string>> {
  return Object.fromEntries(
    Object.entries(files).map(([path, text]) => [
      `${sourceFolder}/${path}`,
      text,
    ]),
  );
}

const scratchSource = sourceTreeUnder("kernel/src", relativeSource);

test("sourceHash covers the state and programs add-on files and the state seam, and leaves out the capability qualification table", () => {
  const root = folder("c3-source-");
  layout(root, scratchSource);
  const files = qualifiedSourceFiles(root);
  expect(files.map((file) => file.path)).toEqual([
    "addons/programs/index.ts",
    "addons/state/install.ts",
    "kernel/capabilities.ts",
    "kernel/index.ts",
    "kernel/state-seam.ts",
    "kernel/types.ts",
    "kernel/validation/primitives.ts",
    "kernel/validation/result.ts",
    "shared/error-code.ts",
    "shared/rooted-ancestors.ts",
  ]);
  const expected = createHash("sha256");
  for (const file of files) {
    expected.update(`${file.path}\n${String(file.bytes.byteLength)}\n`);
    expected.update(file.bytes);
  }
  expect(sourceHash(files)).toBe(expected.digest("hex"));
});

test("sourceHash covers shared/error-code.ts and shared/rooted-ancestors.ts and changes when either changes", () => {
  const paths = qualifiedSourceFiles(repository).map((file) => file.path);
  expect(paths).toContain("shared/error-code.ts");
  expect(paths).toContain("shared/rooted-ancestors.ts");
  const root = folder("c3-source-");
  layout(root, scratchSource);
  const before = sourceHash(qualifiedSourceFiles(root));
  layout(root, { "kernel/src/shared/error-code.ts": "error-code-changed\n" });
  expect(sourceHash(qualifiedSourceFiles(root))).not.toBe(before);
  const rootTwo = folder("c3-source-");
  layout(rootTwo, scratchSource);
  const beforeTwo = sourceHash(qualifiedSourceFiles(rootTwo));
  layout(rootTwo, {
    "kernel/src/shared/rooted-ancestors.ts": "rooted-ancestors-changed\n",
  });
  expect(sourceHash(qualifiedSourceFiles(rootTwo))).not.toBe(beforeTwo);
});

test("sourceHash takes each file path from the kernel source folder, not the repository root", () => {
  const underKernelSrc = folder("c3-source-");
  layout(underKernelSrc, sourceTreeUnder("kernel/src", relativeSource));
  const underSrc = folder("c3-source-");
  layout(underSrc, sourceTreeUnder("src", relativeSource));

  const fromKernelSrc = qualifiedSourceFiles(underKernelSrc);
  const fromSrc = qualifiedSourceFiles(underSrc, "src");
  expect(fromKernelSrc.map((file) => file.path)).toEqual([
    "addons/programs/index.ts",
    "addons/state/install.ts",
    "kernel/capabilities.ts",
    "kernel/index.ts",
    "kernel/state-seam.ts",
    "kernel/types.ts",
    "kernel/validation/primitives.ts",
    "kernel/validation/result.ts",
    "shared/error-code.ts",
    "shared/rooted-ancestors.ts",
  ]);
  expect(fromSrc.map((file) => file.path)).toEqual(
    fromKernelSrc.map((file) => file.path),
  );
  const before = sourceHash(fromKernelSrc);
  expect(sourceHash(fromSrc)).toBe(before);

  const byteEdits = [
    ["src/addons/state/install.ts", "instalm\n"],
    ["src/addons/programs/index.ts", "programz\n"],
    ["src/kernel/state-seam.ts", "seak\n"],
    ["src/shared/error-code.ts", "error-codf\n"],
    ["src/shared/rooted-ancestors.ts", "rooted-ancestorz\n"],
  ] as const;
  for (const [path, text] of byteEdits) {
    const edited = folder("c3-source-");
    layout(edited, { ...sourceTreeUnder("src", relativeSource), [path]: text });
    expect(sourceHash(qualifiedSourceFiles(edited, "src"))).not.toBe(before);
  }

  const renamed = folder("c3-source-");
  const { "addons/state/install.ts": installBytes, ...rest } = relativeSource;
  layout(
    renamed,
    sourceTreeUnder("src", { ...rest, "addons/state/other.ts": installBytes }),
  );
  expect(sourceHash(qualifiedSourceFiles(renamed, "src"))).not.toBe(before);
});

test("sourceHash changes when a qualified file changes by one byte", () => {
  const root = folder("c3-source-");
  layout(root, scratchSource);
  const before = sourceHash(qualifiedSourceFiles(root));
  layout(root, { "kernel/src/addons/state/install.ts": "instalm\n" });
  expect(sourceHash(qualifiedSourceFiles(root))).not.toBe(before);
});

test("sourceHash changes when kernel/src/kernel/index.ts changes by one byte in a fixture copy", () => {
  const root = folder("c3-source-");
  layout(root, scratchSource);
  const before = sourceHash(qualifiedSourceFiles(root));
  layout(root, { "kernel/src/kernel/index.ts": "kernem\n" });
  expect(sourceHash(qualifiedSourceFiles(root))).not.toBe(before);
});

test("sourceHash does not change when the capability qualification table changes", () => {
  const root = folder("c3-source-");
  layout(root, scratchSource);
  const before = sourceHash(qualifiedSourceFiles(root));
  layout(root, {
    "kernel/src/addons/state/capability-qualification-table.ts": "rows\n",
  });
  expect(sourceHash(qualifiedSourceFiles(root))).toBe(before);
});

test("qualifiedSourceFiles leaves .d.ts files out of the hashed source list", () => {
  const root = folder("c3-source-");
  layout(root, scratchSource);
  const before = qualifiedSourceFiles(root);
  layout(root, {
    "kernel/src/addons/state/helper.d.ts":
      "export declare const secret: number;\n",
  });
  const after = qualifiedSourceFiles(root);
  expect(after.map((file) => file.path)).toEqual(
    before.map((file) => file.path),
  );
  expect(sourceHash(after)).toBe(sourceHash(before));
});

test("sourceHash is stable across file listing order", () => {
  const root = folder("c3-source-");
  layout(root, scratchSource);
  const files = qualifiedSourceFiles(root);
  expect(sourceHash([...files].reverse())).toBe(sourceHash(files));
});

test("sourceHash frames each file by its path and length", () => {
  const seam = "kernel/state-seam.ts";
  const neighbour = "kernel/state-seam.tt";
  const split = [
    { path: seam, bytes: Buffer.from("a") },
    { path: neighbour, bytes: Buffer.from("b") },
  ];
  const joined = [{ path: seam, bytes: Buffer.from(`a${neighbour}\nb`) }];
  const unframed = (files: typeof split) =>
    files.map((file) => `${file.path}\n${file.bytes.toString()}`).join("");
  expect(unframed(joined)).toBe(unframed(split));
  expect(sourceHash(joined)).not.toBe(sourceHash(split));
});

const excludedTableFile = "addons/state/capability-qualification-table.ts";
const allowedBuiltins: ReadonlySet<string> = new Set([
  "bun:ffi",
  "node:async_hooks",
  "node:crypto",
  "node:fs",
  "node:os",
  "node:path",
]);

function repositoryCompilerOptions(): ts.CompilerOptions {
  const configPath = join(repository, "tsconfig.json");
  const read = ts.readConfigFile(configPath, (path) => ts.sys.readFile(path));
  if (read.error !== undefined)
    throw new Error(
      ts.flattenDiagnosticMessageText(read.error.messageText, "\n"),
    );
  const parsed = ts.parseJsonConfigFileContent(
    read.config,
    ts.sys,
    repository,
    undefined,
    configPath,
  );
  return parsed.options;
}

const compilerOptions = repositoryCompilerOptions();

type DirectImport =
  | { readonly kind: "resolved"; readonly path: string }
  | { readonly kind: "refused"; readonly line: number; readonly form: string };

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

const refusedIdentifiers: ReadonlySet<string> = new Set([
  "require",
  "eval",
  "Function",
  "Worker",
  "SharedWorker",
  "module",
  "globalThis",
  "global",
  "self",
]);
const allowedBunMembers: ReadonlySet<string> = new Set(["spawn"]);

function outerWrappedExpression(node: ts.Expression): ts.Expression {
  let current = node;
  for (;;) {
    const parent = current.parent;
    if (ts.isParenthesizedExpression(parent) && parent.expression === current) {
      current = parent;
      continue;
    }
    if (ts.isNonNullExpression(parent) && parent.expression === current) {
      current = parent;
      continue;
    }
    if (ts.isAsExpression(parent) && parent.expression === current) {
      current = parent;
      continue;
    }
    if (ts.isSatisfiesExpression(parent) && parent.expression === current) {
      current = parent;
      continue;
    }
    return current;
  }
}

function isImportMeta(node: ts.Node): boolean {
  return (
    ts.isMetaProperty(node) &&
    node.keywordToken === ts.SyntaxKind.ImportKeyword &&
    node.name.text === "meta"
  );
}

function isNonExpressionName(node: ts.Identifier, parent: ts.Node): boolean {
  if (ts.isPropertyAccessExpression(parent)) return parent.name === node;
  if (ts.isPropertyAssignment(parent)) return parent.name === node;
  if (ts.isPropertySignature(parent)) return parent.name === node;
  if (ts.isPropertyDeclaration(parent)) return parent.name === node;
  if (ts.isMethodDeclaration(parent)) return parent.name === node;
  if (ts.isMethodSignature(parent)) return parent.name === node;
  if (ts.isGetAccessorDeclaration(parent)) return parent.name === node;
  if (ts.isSetAccessorDeclaration(parent)) return parent.name === node;
  if (ts.isEnumMember(parent)) return parent.name === node;
  if (ts.isVariableDeclaration(parent)) return parent.name === node;
  if (ts.isParameter(parent)) return parent.name === node;
  if (ts.isFunctionDeclaration(parent)) return parent.name === node;
  if (ts.isFunctionExpression(parent)) return parent.name === node;
  if (ts.isClassDeclaration(parent)) return parent.name === node;
  if (ts.isClassExpression(parent)) return parent.name === node;
  if (ts.isInterfaceDeclaration(parent)) return parent.name === node;
  if (ts.isTypeAliasDeclaration(parent)) return parent.name === node;
  if (ts.isEnumDeclaration(parent)) return parent.name === node;
  if (ts.isModuleDeclaration(parent)) return parent.name === node;
  if (ts.isTypeParameterDeclaration(parent)) return parent.name === node;
  if (ts.isBindingElement(parent))
    return parent.name === node || parent.propertyName === node;
  if (ts.isImportClause(parent)) return parent.name === node;
  if (ts.isNamespaceImport(parent)) return parent.name === node;
  if (ts.isImportSpecifier(parent))
    return parent.name === node || parent.propertyName === node;
  if (ts.isExportSpecifier(parent))
    return parent.name === node || parent.propertyName === node;
  if (ts.isNamespaceExport(parent)) return parent.name === node;
  if (ts.isImportEqualsDeclaration(parent)) return parent.name === node;
  if (ts.isLabeledStatement(parent)) return parent.label === node;
  if (ts.isBreakOrContinueStatement(parent)) return parent.label === node;
  if (ts.isMetaProperty(parent)) return parent.name === node;
  if (ts.isImportAttribute(parent)) return parent.name === node;
  return false;
}

function isExpressionReference(node: ts.Identifier): boolean {
  const parent = node.parent;
  if (isNonExpressionName(node, parent)) return false;
  for (let current: ts.Node | undefined = parent; current !== undefined; ) {
    if (ts.isTypeNode(current)) return false;
    current = current.parent;
  }
  return true;
}

function refusedBunReference(
  node: ts.Identifier,
  source: ts.SourceFile,
): string | undefined {
  const outer = outerWrappedExpression(node);
  const parent = outer.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === outer) {
    if (allowedBunMembers.has(parent.name.text)) return undefined;
    return `Bun.${parent.name.text}`;
  }
  if (ts.isElementAccessExpression(parent) && parent.expression === outer)
    return `Bun[${parent.argumentExpression.getText(source)}]`;
  return "Bun";
}

function refusedProcessReference(
  node: ts.Identifier,
  source: ts.SourceFile,
): string | undefined {
  const outer = outerWrappedExpression(node);
  const parent = outer.parent;
  if (ts.isPropertyAccessExpression(parent) && parent.expression === outer) {
    if (parent.name.text === "getBuiltinModule")
      return "process.getBuiltinModule";
    return undefined;
  }
  if (ts.isElementAccessExpression(parent) && parent.expression === outer)
    return `process[${parent.argumentExpression.getText(source)}]`;
  return "process";
}

function directKernelImports(
  file: SourceFile,
  root: string,
): readonly DirectImport[] {
  const source = ts.createSourceFile(
    file.path,
    Buffer.from(file.bytes).toString("utf8"),
    ts.ScriptTarget.Latest,
    true,
    ts.ScriptKind.TS,
  );
  const specifiers: { readonly specifier: string; readonly line: number }[] =
    [];
  const refused = new Map<
    string,
    { readonly line: number; readonly form: string }
  >();
  const recordRefusal = (node: ts.Node, form: string): void => {
    const line = lineOf(source, node);
    refused.set(`${String(line)}:${form}`, { line, form });
  };
  function visit(node: ts.Node): void {
    if (ts.isImportDeclaration(node)) {
      if (ts.isStringLiteral(node.moduleSpecifier))
        specifiers.push({
          specifier: node.moduleSpecifier.text,
          line: lineOf(source, node),
        });
      else recordRefusal(node, node.getText(source));
    } else if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier !== undefined
    ) {
      if (ts.isStringLiteral(node.moduleSpecifier))
        specifiers.push({
          specifier: node.moduleSpecifier.text,
          line: lineOf(source, node),
        });
      else recordRefusal(node, node.getText(source));
    } else if (ts.isImportTypeNode(node)) {
      if (
        ts.isLiteralTypeNode(node.argument) &&
        ts.isStringLiteral(node.argument.literal)
      )
        specifiers.push({
          specifier: node.argument.literal.text,
          line: lineOf(source, node),
        });
      else recordRefusal(node, node.getText(source));
    } else if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference)
    ) {
      recordRefusal(node, `import = ${node.moduleReference.getText(source)}`);
    } else if (
      ts.isCallExpression(node) &&
      node.expression.kind === ts.SyntaxKind.ImportKeyword
    ) {
      const [first] = node.arguments;
      if (first !== undefined && ts.isStringLiteralLike(first))
        specifiers.push({
          specifier: first.text,
          line: lineOf(source, node),
        });
      else
        recordRefusal(
          node,
          `import(${first === undefined ? "" : first.getText(source)})`,
        );
    } else if (isImportMeta(node)) {
      recordRefusal(node, "import.meta");
    } else if (ts.isIdentifier(node) && isExpressionReference(node)) {
      if (refusedIdentifiers.has(node.text)) recordRefusal(node, node.text);
      else if (node.text === "Bun") {
        const form = refusedBunReference(node, source);
        if (form !== undefined) recordRefusal(node, form);
      } else if (node.text === "process") {
        const form = refusedProcessReference(node, source);
        if (form !== undefined) recordRefusal(node, form);
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  const realRoot = realpathSync(root);
  const realKernelSrc = realpathSync(join(root, "kernel", "src"));
  const containingFile = join(realKernelSrc, file.path);
  const resolvedPaths = new Set<string>();
  for (const { specifier, line } of specifiers) {
    if (allowedBuiltins.has(specifier)) continue;
    if (!specifier.startsWith("./") && !specifier.startsWith("../")) {
      const form = `disallowed specifier "${specifier}"`;
      refused.set(`${String(line)}:${form}`, { line, form });
      continue;
    }
    const resolution = ts.resolveModuleName(
      specifier,
      containingFile,
      compilerOptions,
      ts.sys,
    );
    if (resolution.resolvedModule === undefined) {
      const form = `unresolved specifier "${specifier}"`;
      refused.set(`${String(line)}:${form}`, { line, form });
      continue;
    }
    const realTarget = realpathSync(resolution.resolvedModule.resolvedFileName);
    const inside = relative(realKernelSrc, realTarget).split(sep).join("/");
    if (inside === "" || inside.startsWith("..") || isAbsolute(inside)) {
      const outside = relative(realRoot, realTarget).split(sep).join("/");
      const form = `outside kernel/src: ${outside}`;
      refused.set(`${String(line)}:${form}`, { line, form });
      continue;
    }
    if (resolution.resolvedModule.extension !== ".ts") {
      const form = `non-.ts target: ${inside} (${resolution.resolvedModule.extension})`;
      refused.set(`${String(line)}:${form}`, { line, form });
      continue;
    }
    if (!specifier.endsWith(".ts")) {
      const form = `non-.ts specifier "${specifier}"`;
      refused.set(`${String(line)}:${form}`, { line, form });
      continue;
    }
    if (inside === excludedTableFile) continue;
    resolvedPaths.add(inside);
  }
  return [
    ...[...resolvedPaths]
      .sort()
      .map((path): DirectImport => ({ kind: "resolved", path })),
    ...[...refused.values()]
      .sort((left, right) =>
        left.line !== right.line
          ? left.line - right.line
          : left.form < right.form
            ? -1
            : left.form > right.form
              ? 1
              : 0,
      )
      .map(({ line, form }): DirectImport => ({ kind: "refused", line, form })),
  ];
}

function unlistedDirectImports(
  files: readonly SourceFile[],
  root: string,
  checked: readonly SourceFile[] = files,
): readonly string[] {
  const covered = new Set(files.map((file) => file.path));
  const missing: string[] = [];
  for (const file of checked)
    for (const outcome of directKernelImports(file, root))
      if (outcome.kind === "refused")
        missing.push(`${file.path}:${String(outcome.line)}: ${outcome.form}`);
      else if (!covered.has(outcome.path))
        missing.push(`${file.path} -> ${outcome.path}`);
  return missing;
}

const expectedCoreFiles = [
  "addons/state/install.ts",
  "addons/state/store.ts",
  "kernel/state-seam.ts",
] as const;

test("qualifiedSourceFiles covers every kernel source file a qualified file imports directly", () => {
  const directImportSet: ReadonlySet<string> = new Set(qualifiedDirectImports);
  const files = qualifiedSourceFiles(repository);
  const coreFiles = files.filter((file) => !directImportSet.has(file.path));
  const corePaths = coreFiles.map((file) => file.path);
  for (const expectedPath of expectedCoreFiles)
    expect(corePaths).toContain(expectedPath);
  const scannedImports = coreFiles.flatMap((file) =>
    directKernelImports(file, repository),
  );
  expect(scannedImports.length).toBeGreaterThan(0);
  expect(unlistedDirectImports(files, repository, coreFiles)).toEqual([]);
});

test("direct-import check reports a qualified file that directly imports an unlisted kernel source file", () => {
  const root = folder("c3-source-");
  layout(root, {
    ...directImportFixtureFiles,
    "kernel/src/addons/state/install.ts":
      'import { recordRuntime } from "../../kernel/runtime.ts";\nexport const x = recordRuntime;\n',
  });
  const directImportSet: ReadonlySet<string> = new Set(qualifiedDirectImports);
  const files = qualifiedSourceFiles(root);
  const coreFiles = files.filter((file) => !directImportSet.has(file.path));
  expect(unlistedDirectImports(files, root, coreFiles)).toEqual([
    "addons/state/install.ts -> kernel/runtime.ts",
  ]);
});

const directImportFixtureFiles: Readonly<Record<string, string>> = {
  ...scratchSource,
  "kernel/src/kernel/runtime.ts":
    "export const recordRuntime = 1;\nexport const runtimeOf = 2;\nexport type Runtime = number;\n",
  "kernel/src/shared/rooted-file-entry.ts":
    "export const readRootedFile = 1;\n",
  "kernel/config/kernel/kernel-declaration.json": "{}\n",
  "kernel/src/addons/state/framing.ts": "export const v = 'FROM_TS';\n",
  "kernel/src/addons/state/framing.js": "export const v = 'FROM_JS';\n",
  "kernel/src/addons/state/plain.js": "export const plain = 1;\n",
  "kernel/src/addons/state/helper.d.ts":
    "export declare const secret: number;\n",
  "kernel/src/addons/state/helper.js": "export const secret = 100;\n",
  "kernel/src/addons/state/data.json": '{"ok":true}\n',
  "kernel/src/addons/state/extra.mjs": "export const extra = 1;\n",
  "outside.ts": "export const escaped = 1;\n",
};

type RefusedDirectImportCase = {
  readonly label: string;
  readonly filePath: string;
  readonly setup?: (root: string) => void;
  readonly content: (root: string) => string;
  readonly expected: (root: string) => readonly string[];
};

const refusedDirectImportCases: readonly RefusedDirectImportCase[] = [
  {
    label:
      "relative path leaving and re-entering kernel/src from kernel/state-seam.ts",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'import { recordRuntime } from "../../src/kernel/runtime.ts";\nexport const x = recordRuntime;\n',
    expected: () => ["kernel/state-seam.ts -> kernel/runtime.ts"],
  },
  {
    label:
      "relative path leaving and re-entering kernel/src from addons/state/install.ts",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      'import { readRootedFile } from "../../../src/shared/rooted-file-entry.ts";\nexport const x = readRootedFile;\n',
    expected: () => ["addons/state/install.ts -> shared/rooted-file-entry.ts"],
  },
  {
    label: "relative path leaving kernel/src",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      'import declaration from "../../../config/kernel/kernel-declaration.json";\nexport const x = declaration;\n',
    expected: () => [
      "addons/state/install.ts:1: outside kernel/src: kernel/config/kernel/kernel-declaration.json",
    ],
  },
  {
    label: "symlink inside kernel/src escaping outside kernel/src",
    filePath: "kernel/src/addons/state/install.ts",
    setup: (root) => {
      symlinkSync(
        join(root, "outside.ts"),
        join(root, "kernel/src/addons/state/escape.ts"),
      );
    },
    content: () =>
      'import { escaped } from "./escape.ts";\nexport const x = escaped;\n',
    expected: () => [
      "addons/state/install.ts:1: outside kernel/src: outside.ts",
    ],
  },
  {
    label: "relative path that fails to resolve",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'import { missing } from "./does-not-exist.ts";\nexport const x = missing;\n',
    expected: () => [
      'kernel/state-seam.ts:1: unresolved specifier "./does-not-exist.ts"',
    ],
  },
  {
    label: ".d.ts and .js pair via .js specifier",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      'import { secret } from "./helper.js";\nexport const x = secret;\n',
    expected: () => [
      "addons/state/install.ts:1: non-.ts target: addons/state/helper.d.ts (.d.ts)",
    ],
  },
  {
    label: ".d.ts and .js pair via extensionless specifier",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      'import { secret } from "./helper";\nexport const x = secret;\n',
    expected: () => [
      "addons/state/install.ts:1: non-.ts target: addons/state/helper.d.ts (.d.ts)",
    ],
  },
  {
    label: ".js file inside kernel/src",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      'import { plain } from "./plain.js";\nexport const x = plain;\n',
    expected: () => [
      "addons/state/install.ts:1: non-.ts target: addons/state/plain.js (.js)",
    ],
  },
  {
    label: ".js specifier resolving to a sibling .ts file",
    filePath: "kernel/src/addons/state/install.ts",
    content: () => 'import { v } from "./framing.js";\nexport const x = v;\n',
    expected: () => [
      'addons/state/install.ts:1: non-.ts specifier "./framing.js"',
    ],
  },
  {
    label: ".json file inside kernel/src",
    filePath: "kernel/src/addons/state/install.ts",
    content: () => 'import data from "./data.json";\nexport const x = data;\n',
    expected: () => [
      "addons/state/install.ts:1: non-.ts target: addons/state/data.json (.json)",
    ],
  },
  {
    label: ".mjs file inside kernel/src",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      'import { extra } from "./extra.mjs";\nexport const x = extra;\n',
    expected: () => [
      "addons/state/install.ts:1: non-.ts target: addons/state/extra.mjs (.mjs)",
    ],
  },
  {
    label: "dynamic import with a no-substitution template literal",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      "export async function load() { return import(`./runtime.ts`); }\n",
    expected: () => ["kernel/state-seam.ts -> kernel/runtime.ts"],
  },
  {
    label: "dynamic import with a non-literal argument",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      "export async function load(path: string) { return import(path); }\n",
    expected: () => ["kernel/state-seam.ts:1: import(path)"],
  },
  {
    label: "dynamic import with a substituted template literal",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      "export async function load(name: string) { return import(`./${name}.ts`); }\n",
    expected: () => ["kernel/state-seam.ts:1: import(`./${name}.ts`)"],
  },
  {
    label: "type-position import() of an unlisted file",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () => 'export type R = import("./runtime.ts").Runtime;\n',
    expected: () => ["kernel/state-seam.ts -> kernel/runtime.ts"],
  },
  {
    label: "type-position import() with a non-literal argument",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () => "export type R<T extends string> = import(T).Runtime;\n",
    expected: () => ["kernel/state-seam.ts:1: import(T).Runtime"],
  },
  {
    label: "package self-import with subpath",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      'import { readRootedFile } from "agent-cli-kernel/rooted-file";\nexport const x = readRootedFile;\n',
    expected: () => [
      'addons/state/install.ts:1: disallowed specifier "agent-cli-kernel/rooted-file"',
    ],
  },
  {
    label: "bare package self-import",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      'import { contractFor } from "agent-cli-kernel";\nexport const x = contractFor;\n',
    expected: () => [
      'addons/state/install.ts:1: disallowed specifier "agent-cli-kernel"',
    ],
  },
  {
    label: "package self-import with query",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      'import { contractFor } from "agent-cli-kernel?query=1";\nexport const x = contractFor;\n',
    expected: () => [
      'addons/state/install.ts:1: disallowed specifier "agent-cli-kernel?query=1"',
    ],
  },
  {
    label: "unlisted built-in specifier",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'import { createRequire } from "node:module";\nexport const x = createRequire;\n',
    expected: () => [
      'kernel/state-seam.ts:1: disallowed specifier "node:module"',
    ],
  },
  {
    label: "absolute path static import",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: (root) => {
      const target = join(realpathSync(root), "kernel/src/kernel/runtime.ts");
      return `import * as r from "${target}";\nexport const x = r;\n`;
    },
    expected: (root) => {
      const target = join(realpathSync(root), "kernel/src/kernel/runtime.ts");
      return [`kernel/state-seam.ts:1: disallowed specifier "${target}"`];
    },
  },
  {
    label: "absolute path re-export",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: (root) => {
      const target = join(realpathSync(root), "kernel/src/kernel/runtime.ts");
      return `export * from "${target}";\n`;
    },
    expected: (root) => {
      const target = join(realpathSync(root), "kernel/src/kernel/runtime.ts");
      return [`kernel/state-seam.ts:1: disallowed specifier "${target}"`];
    },
  },
  {
    label: "absolute path dynamic import",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: (root) => {
      const target = join(realpathSync(root), "kernel/src/kernel/runtime.ts");
      return `export async function load() { return import("${target}"); }\n`;
    },
    expected: (root) => {
      const target = join(realpathSync(root), "kernel/src/kernel/runtime.ts");
      return [`kernel/state-seam.ts:1: disallowed specifier "${target}"`];
    },
  },
  {
    label: "file URL dynamic import",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: (root) => {
      const url = pathToFileURL(
        join(realpathSync(root), "kernel/src/kernel/runtime.ts"),
      ).href;
      return `export async function load() { return import("${url}"); }\n`;
    },
    expected: (root) => {
      const url = pathToFileURL(
        join(realpathSync(root), "kernel/src/kernel/runtime.ts"),
      ).href;
      return [`kernel/state-seam.ts:1: disallowed specifier "${url}"`];
    },
  },
  {
    label: "subpath import starting with #",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () => 'import { x } from "#runtime";\nexport const y = x;\n',
    expected: () => ['kernel/state-seam.ts:1: disallowed specifier "#runtime"'],
  },
  {
    label: "import = require declaration",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'import runtime = require("./runtime.ts");\nexport const x = runtime;\n',
    expected: () => [
      'kernel/state-seam.ts:1: import = require("./runtime.ts")',
    ],
  },
  {
    label: "require direct call",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return require("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: require"],
  },
  {
    label: "require alias",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { const fn = require; return fn("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: require"],
  },
  {
    label: "require.call",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return require.call(null, "./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: require"],
  },
  {
    label: "indirect (0, require) call",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return (0, require)("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: require"],
  },
  {
    label: "non-null wrapped require!",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return require!("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: require"],
  },
  {
    label: "as-cast wrapped require",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return (require as typeof require)("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: require"],
  },
  {
    label: "satisfies wrapped require",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () => "export const x = require satisfies unknown;\n",
    expected: () => ["kernel/state-seam.ts:1: require"],
  },
  {
    label: "expression typeof require",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () => "export const t = typeof require;\n",
    expected: () => ["kernel/state-seam.ts:1: require"],
  },
  {
    label: "shorthand property referencing require",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () => "export const box = { require };\n",
    expected: () => ["kernel/state-seam.ts:1: require"],
  },
  {
    label: "direct eval",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      "export async function load() { return await eval('import(\"./runtime.ts\")'); }\n",
    expected: () => ["kernel/state-seam.ts:1: eval"],
  },
  {
    label: "indirect (0, eval)",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      "export async function load() { return await (0, eval)('import(\"../../kernel/runtime.ts\")'); }\n",
    expected: () => ["addons/state/install.ts:1: eval"],
  },
  {
    label: "new Function",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return new Function("p", "return import(p)")("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: Function"],
  },
  {
    label: "new Worker",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return new Worker("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: Worker"],
  },
  {
    label: "new Worker with import.meta.url",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      'export function load() { return new Worker(new URL("../../kernel/runtime.ts", import.meta.url)); }\n',
    expected: () => [
      "addons/state/install.ts:1: Worker",
      "addons/state/install.ts:1: import.meta",
    ],
  },
  {
    label: "new SharedWorker",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return new SharedWorker("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: SharedWorker"],
  },
  {
    label: "module.require call",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'declare const module: { require: (id: string) => unknown };\nexport function load() { return module.require("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:2: module"],
  },
  {
    label: "module.require alias",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'declare const module: { require: (id: string) => unknown };\nexport function load() { const r = module.require; return r("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:2: module"],
  },
  {
    label: "import.meta.require call",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return import.meta.require("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: import.meta"],
  },
  {
    label: "import.meta.resolve call",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return import.meta.resolve("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: import.meta"],
  },
  {
    label: "import.meta.resolveSync call",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      'export function load() { return import.meta.resolveSync("../../kernel/runtime.ts"); }\n',
    expected: () => ["addons/state/install.ts:1: import.meta"],
  },
  {
    label: "import.meta.require alias",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { const fn = import.meta.require; return fn("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: import.meta"],
  },
  {
    label: "destructured import.meta",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { const { require: fn } = import.meta; return fn("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: import.meta"],
  },
  {
    label: "aliased import.meta",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { const m = import.meta; return m.require("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: import.meta"],
  },
  {
    label: "import.meta.require.call",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return import.meta.require.call(null, "./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: import.meta"],
  },
  {
    label: "Reflect.apply on import.meta.require",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return Reflect.apply(import.meta.require, import.meta, ["./runtime.ts"]); }\n',
    expected: () => ["kernel/state-seam.ts:1: import.meta"],
  },
  {
    label: "computed member on import.meta",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return import.meta["req" + "uire"]("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: import.meta"],
  },
  {
    label: "non-null wrapped import.meta.require",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return import.meta.require!("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: import.meta"],
  },
  {
    label: "as-cast wrapped import.meta.require",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return (import.meta.require as (id: string) => unknown)("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: import.meta"],
  },
  {
    label: "Bun.resolveSync call",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return Bun.resolveSync("./runtime.ts", "."); }\n',
    expected: () => ["kernel/state-seam.ts:1: Bun.resolveSync"],
  },
  {
    label: "Bun.resolveSync with import.meta.dir",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return Bun.resolveSync("./runtime.ts", import.meta.dir); }\n',
    expected: () => [
      "kernel/state-seam.ts:1: Bun.resolveSync",
      "kernel/state-seam.ts:1: import.meta",
    ],
  },
  {
    label: "Bun bracket string lookup",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return Bun["resolveSync"]("./runtime.ts", "."); }\n',
    expected: () => ['kernel/state-seam.ts:1: Bun["resolveSync"]'],
  },
  {
    label: "Bun computed element access",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      "export function load(k: string) { return (Bun as Record<string, unknown>)[k]; }\n",
    expected: () => ["kernel/state-seam.ts:1: Bun[k]"],
  },
  {
    label: "bare Bun alias",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () => "export const b = Bun;\n",
    expected: () => ["kernel/state-seam.ts:1: Bun"],
  },
  {
    label: "destructured Bun",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () => "export const { resolveSync } = Bun;\n",
    expected: () => ["kernel/state-seam.ts:1: Bun"],
  },
  {
    label: "process.getBuiltinModule call",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { const { createRequire: mk } = process.getBuiltinModule("node:module"); return mk(".")("./runtime.ts"); }\n',
    expected: () => ["kernel/state-seam.ts:1: process.getBuiltinModule"],
  },
  {
    label: "process.getBuiltinModule with import.meta.url",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { const mk = process.getBuiltinModule("node:module").createRequire; return mk(import.meta.url)("./runtime.ts"); }\n',
    expected: () => [
      "kernel/state-seam.ts:1: import.meta",
      "kernel/state-seam.ts:1: process.getBuiltinModule",
    ],
  },
  {
    label: "parenthesised (process).getBuiltinModule",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return (process).getBuiltinModule("node:module"); }\n',
    expected: () => ["kernel/state-seam.ts:1: process.getBuiltinModule"],
  },
  {
    label: "non-null wrapped process!.getBuiltinModule",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return process!.getBuiltinModule("node:module"); }\n',
    expected: () => ["kernel/state-seam.ts:1: process.getBuiltinModule"],
  },
  {
    label: "as-cast wrapped (process as typeof process).getBuiltinModule",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return (process as typeof process).getBuiltinModule("node:module"); }\n',
    expected: () => ["kernel/state-seam.ts:1: process.getBuiltinModule"],
  },
  {
    label:
      "satisfies wrapped (process satisfies typeof process).getBuiltinModule",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return (process satisfies typeof process).getBuiltinModule("node:module"); }\n',
    expected: () => ["kernel/state-seam.ts:1: process.getBuiltinModule"],
  },
  {
    label: "process bracket string lookup",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return process["getBuiltinModule"]("node:module"); }\n',
    expected: () => ['kernel/state-seam.ts:1: process["getBuiltinModule"]'],
  },
  {
    label: "process computed element access",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      "export function load(k: string) { return (process as unknown as Record<string, unknown>)[k]; }\n",
    expected: () => ["kernel/state-seam.ts:1: process[k]"],
  },
  {
    label: "destructured process",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () => "export const { getBuiltinModule } = process;\n",
    expected: () => ["kernel/state-seam.ts:1: process"],
  },
  {
    label: "aliased process",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () => "export const p = process;\n",
    expected: () => ["kernel/state-seam.ts:1: process"],
  },
  {
    label: "globalThis.eval call",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      "export async function load() { return await globalThis.eval('import(\"../../kernel/runtime.ts\")'); }\n",
    expected: () => ["addons/state/install.ts:1: globalThis"],
  },
  {
    label: "global.process.getBuiltinModule call",
    filePath: "kernel/src/kernel/state-seam.ts",
    content: () =>
      'export function load() { return global.process.getBuiltinModule("node:module"); }\n',
    expected: () => ["kernel/state-seam.ts:1: global"],
  },
  {
    label: "new self.Worker call",
    filePath: "kernel/src/addons/state/install.ts",
    content: () =>
      'export function load() { return new self.Worker("../../kernel/runtime.ts"); }\n',
    expected: () => ["addons/state/install.ts:1: self"],
  },
];

for (const {
  label,
  filePath,
  setup,
  content,
  expected,
} of refusedDirectImportCases)
  test(`direct-import check refuses ${label}`, () => {
    const root = folder("c3-source-");
    layout(root, {
      ...directImportFixtureFiles,
      [filePath]: content(root),
    });
    setup?.(root);
    const directImportSet: ReadonlySet<string> = new Set(
      qualifiedDirectImports,
    );
    const files = qualifiedSourceFiles(root);
    const coreFiles = files.filter((file) => !directImportSet.has(file.path));
    expect(unlistedDirectImports(files, root, coreFiles)).toEqual(
      expected(root),
    );
  });

const admittedDirectImportCases: readonly (readonly [
  string,
  string,
  readonly DirectImport[],
])[] = [
  [
    "static import",
    'import { contractFor } from "../../kernel/index.ts";\nexport const x = contractFor;\n',
    [{ kind: "resolved", path: "kernel/index.ts" }],
  ],
  [
    "type-only import",
    'import type { Kernel } from "../../kernel/index.ts";\nexport type K = Kernel;\n',
    [{ kind: "resolved", path: "kernel/index.ts" }],
  ],
  [
    "export ... from",
    'export { contractFor } from "../../kernel/index.ts";\n',
    [{ kind: "resolved", path: "kernel/index.ts" }],
  ],
  [
    "side-effect import",
    'import "../../kernel/index.ts";\n',
    [{ kind: "resolved", path: "kernel/index.ts" }],
  ],
  [
    "dynamic import",
    'export async function load() { return import("../../kernel/index.ts"); }\n',
    [{ kind: "resolved", path: "kernel/index.ts" }],
  ],
  [
    "dynamic import with no-substitution template literal",
    "export async function load() { return import(`../../kernel/index.ts`); }\n",
    [{ kind: "resolved", path: "kernel/index.ts" }],
  ],
  [
    "type-position import()",
    'export type K = import("../../kernel/index.ts").Kernel;\n',
    [{ kind: "resolved", path: "kernel/index.ts" }],
  ],
  [
    "allowlisted built-ins",
    'import { join } from "node:path";\nimport { dlopen } from "bun:ffi";\nexport const refs = [join, dlopen];\n',
    [],
  ],
  [
    "allowlisted Bun.spawn and wrapped forms",
    "export const refs = [Bun.spawn, (Bun).spawn, Bun!.spawn, (Bun as typeof Bun).spawn, (Bun satisfies typeof Bun).spawn];\n",
    [],
  ],
  [
    "allowlisted process properties",
    "export const refs = [process.platform, process.pid, process.kill, process.getuid?.()];\n",
    [],
  ],
  [
    "type-position typeof and property names",
    "export type R = typeof require;\nexport type F = Function;\nexport const obj = { module: 1, require: 2 };\n",
    [],
  ],
];

for (const [label, content, expectedImports] of admittedDirectImportCases)
  test(`direct-import check admits ${label} of a listed file`, () => {
    const root = folder("c3-source-");
    layout(root, {
      ...directImportFixtureFiles,
      "kernel/src/addons/state/install.ts": content,
    });
    const directImportSet: ReadonlySet<string> = new Set(
      qualifiedDirectImports,
    );
    const files = qualifiedSourceFiles(root);
    const coreFiles = files.filter((file) => !directImportSet.has(file.path));
    const installFile = coreFiles.find(
      (file) => file.path === "addons/state/install.ts",
    );
    expect(installFile).toBeDefined();
    if (installFile !== undefined)
      expect(directKernelImports(installFile, root)).toEqual(expectedImports);
    expect(unlistedDirectImports(files, root, coreFiles)).toEqual([]);
  });

test("Q03.a refuses a run that lists a case twice, even when one entry passes", () => {
  const cases = [
    { id: both.id, result: "pass", detail: "passed" } as const,
    ...changed("index.ts", both.id, {
      id: both.id,
      result: "fail",
      detail: "failed",
    }),
  ];
  expect(
    problemsFor(
      row(),
      record({ runs: [run("fixture.ts"), run("index.ts", { cases })] }),
    ),
  ).toEqual([
    `${rowId}: the index.ts run lists ${both.id} more than once`,
    `${rowId}: ${both.id} is fail in the index.ts run`,
  ]);
});

const shapes: readonly (readonly [string, unknown, string])[] = [
  ["a list for the record", [], "the record is not an object"],
  [
    "a number for the os",
    { ...record(), platform: { ...record().platform, os: 7 } },
    "platform.os is not text",
  ],
  [
    "text for the filesystem type",
    { ...record(), filesystem: { type: "btrfs" } },
    "filesystem.type is not a whole number",
  ],
  [
    "text for the container flag",
    { ...record(), platform: { ...record().platform, container: "yes" } },
    "platform.container is not true or false",
  ],
  [
    "text for the runs",
    { ...record(), runs: "two" },
    "the record.runs is not a list",
  ],
  [
    "an unknown entry",
    {
      ...record(),
      runs: [{ ...run("fixture.ts"), entry: "main.ts" }, run("index.ts")],
    },
    "runs[0].entry is main.ts, not one of fixture.ts, index.ts",
  ],
  [
    "an unknown result",
    {
      ...record(),
      runs: [
        {
          ...run("fixture.ts"),
          cases: [{ id: both.id, result: "skipped", detail: "x" }],
        },
        run("index.ts"),
      ],
    },
    "runs[0].cases[0].result is skipped, not one of pass, fail, unproved",
  ],
];

for (const [shape, committed, why] of shapes)
  test(`Q03.a refuses a record with ${shape}`, () => {
    const root = committedRoot(JSON.stringify(committed));
    expect(rowProblems(row(), root, current, table)).toEqual([
      `${rowId}: ${recordPath(rowId)} is not a capability qualification record: ${why}`,
    ]);
  });

const darwinRowId = "darwin-27-apfs";

function darwinRow(
  changes: Partial<DarwinQualificationRow> = {},
): DarwinQualificationRow {
  return {
    id: darwinRowId,
    os: "darwin",
    majorRelease: "27",
    observedRelease: "27.2.0",
    filesystem: { name: "apfs" },
    primitive: "darwin O_EXLOCK at open",
    bootIdentitySource: "sysctl kern.bootsessionuuid",
    processIdentity: "boot identity only",
    namespace: "non-root host",
    delegatedWriters: "closure after a delegate start needs another boot",
    failureCases: [movedStateRoot],
    evidence: {
      record: recordPath(darwinRowId),
      review: {
        session: "local_review-session",
        date: "2026-12-04",
        record: reviewRecordPath(darwinRowId),
      },
    },
    ...changes,
  };
}

function darwinRecord(
  changes: Partial<CapabilityQualificationRecord> = {},
): CapabilityQualificationRecord {
  return {
    schema: recordSchema,
    row: darwinRowId,
    factSource: "observed",
    platform: {
      os: "darwin",
      release: "27.2.0",
      majorRelease: "27",
      architecture: "arm64",
      runtime: "bun 1.4.4",
      distribution: "Darwin",
      cLibrary: "not read off Linux",
      container: false,
    },
    filesystem: { name: "apfs" },
    primitive: "darwin O_EXLOCK at open",
    bootIdentitySource: {
      source: "sysctl kern.bootsessionuuid",
      readable: true,
    },
    runs: [run("fixture.ts"), run("index.ts")],
    ...changes,
  };
}

function darwinProblemsFor(
  cited: DarwinQualificationRow,
  committed: CapabilityQualificationRecord,
): readonly string[] {
  const root = folder("c3-darwin-record-");
  initRepository(root);
  commitIn(root, "darwin record", {
    [recordPath(darwinRowId)]: `${JSON.stringify(committed, null, 2)}\n`,
    [reviewRecordPath(darwinRowId)]: `${JSON.stringify(
      reviewRecord({ row: darwinRowId, date: "2026-12-04" }),
      null,
      2,
    )}\n`,
  });
  return rowProblems(cited, root, current, table);
}

test("Q03.a accepts a Darwin row whose record matches filesystem name and sysctl boot identity source", () => {
  expect(darwinProblemsFor(darwinRow(), darwinRecord())).toEqual([]);
});

test("Q03.a refuses a Darwin record whose filesystem name does not match the row", () => {
  expect(
    darwinProblemsFor(
      darwinRow(),
      darwinRecord({ filesystem: { name: "nfs" } }),
    ),
  ).toEqual([
    `${darwinRowId}: filesystem name nfs differs from the row's apfs`,
  ]);
});

test("Q03.a refuses a Darwin row whose record carries a numeric filesystem type", () => {
  expect(
    darwinProblemsFor(darwinRow(), darwinRecord({ filesystem: { type: 24 } })),
  ).toEqual([
    `${darwinRowId}: filesystem name type 0x18 differs from the row's apfs`,
  ]);
});

test("Q03.a refuses a Linux row whose record carries a filesystem name instead of type", () => {
  expect(problemsFor(row(), record({ filesystem: { name: "btrfs" } }))).toEqual(
    [`${rowId}: filesystem type name btrfs differs from the row's 0x9123683E`],
  );
});

test("Q03.a refuses a record with an empty filesystem name or both name and type", () => {
  const emptyNameRoot = committedRoot(
    JSON.stringify({ ...record(), filesystem: { name: "  " } }),
  );
  expect(rowProblems(row(), emptyNameRoot, current, table)).toEqual([
    `${rowId}: ${recordPath(rowId)} is not a capability qualification record: filesystem.name is empty`,
  ]);
  const bothFieldsRoot = committedRoot(
    JSON.stringify({ ...record(), filesystem: { name: "btrfs", type: 24 } }),
  );
  expect(rowProblems(row(), bothFieldsRoot, current, table)).toEqual([
    `${rowId}: ${recordPath(rowId)} is not a capability qualification record: filesystem has fields [name, type], not [type]`,
  ]);
});
