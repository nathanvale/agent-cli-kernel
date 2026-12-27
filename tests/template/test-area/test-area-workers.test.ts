import { describe, expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { lateFailureGuardOffVariable } from "../../../scripts/late-failure-guard-replay.ts";
import { processWatchdog } from "../../support/process.ts";
import {
  createTestAreaReportFixture,
  exitHelper,
  laterFailure,
  oneFileExit,
  passingTest,
} from "./test-area-report-fixture.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const guardFiles = [
  "bunfig.toml",
  "tests/support/late-failure-guard.ts",
  "scripts/late-failure-guard-replay.ts",
] as const;

const { folder, singleArea, runAreaEntry, earlyExitOutcome } =
  createTestAreaReportFixture();

function copyGuardInto(root: string): void {
  for (const relative of guardFiles) {
    const target = join(root, relative);
    mkdirSync(dirname(target), { recursive: true });
    copyFileSync(join(repoRoot, relative), target);
  }
}

function guardedArea(
  name: string,
  extraFiles: Readonly<Record<string, string>>,
): string {
  const root = singleArea(name, extraFiles);
  copyGuardInto(root);
  return root;
}

const guardEnv: Readonly<Record<string, string>> = {
  [lateFailureGuardOffVariable]: "",
};

function runOutput(run: {
  readonly stdout: string;
  readonly stderr: string;
}): string {
  return `${run.stdout}\n${run.stderr}`;
}

function unawaitedExpectFile(label: string): string {
  return `import { expect, test } from "bun:test";
test(${JSON.stringify(label)}, () => {
  void new Promise((done) => setTimeout(done, 200)).then(() => {
    expect(1).toBe(2);
  });
});
`;
}

function throwingTimerFile(label: string, message: string): string {
  return `import { test } from "bun:test";
test(${JSON.stringify(label)}, () => {
  setTimeout(() => {
    throw new Error(${JSON.stringify(message)});
  }, 200);
});
`;
}

const workerBarrierModule = `import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const barrierRoot = join(import.meta.dir, "../..");
export const failureFiredMarker = join(barrierRoot, "failure-fired.marker");
export const yieldedMarker = join(barrierRoot, "yielded.marker");
export const workerLedger = join(barrierRoot, "worker-order.log");
const allNames = ["a", "b", "c", "target"] as const;

export function markStarted(name: string): void {
  writeFileSync(join(barrierRoot, \`started-\${name}.marker\`), name);
}

export function startedCount(): number {
  return allNames.filter((name) =>
    existsSync(join(barrierRoot, \`started-\${name}.marker\`)),
  ).length;
}

export function recordOrder(name: string): void {
  appendFileSync(workerLedger, \`\${String(process.pid)}:\${name}\\n\`);
}

export function tryYield(name: string): boolean {
  try {
    writeFileSync(yieldedMarker, name, { flag: "wx" });
    return true;
  } catch (error) {
    if (Reflect.get(Object(error), "code") === "EEXIST") return false;
    throw error;
  }
}

export async function waitUntil(
  check: () => boolean,
  label: string,
  boundMilliseconds: number,
): Promise<void> {
  if (check()) return;
  const deadline = Date.now() + boundMilliseconds;
  while (!check()) {
    if (Date.now() >= deadline)
      throw new Error(
        \`Barrier \${label} did not settle within \${String(boundMilliseconds)} ms.\`,
      );
    await new Promise((done) => setTimeout(done, 10));
  }
}
`;

function holderFile(name: string): string {
  return `import { expect, test } from "bun:test";
import { existsSync } from "node:fs";
import {
  failureFiredMarker,
  markStarted,
  recordOrder,
  startedCount,
  tryYield,
  waitUntil,
} from "./barrier.ts";

test(
  "holds a worker until the last-file error fires",
  async () => {
    markStarted(${JSON.stringify(name)});
    await waitUntil(() => startedCount() >= 3, "three files started", 8_000);
    if (!tryYield(${JSON.stringify(name)}))
      await waitUntil(
        () => existsSync(failureFiredMarker),
        "late failure fired",
        8_000,
      );
    recordOrder(${JSON.stringify(name)});
    expect(1).toBe(1);
  },
  10_000,
);
`;
}

const lastFileLateError = `import { test } from "bun:test";
import { writeFileSync } from "node:fs";
import {
  failureFiredMarker,
  markStarted,
  recordOrder,
  startedCount,
  waitUntil,
} from "./barrier.ts";

test(
  "fires a late error in the last file its worker runs",
  async () => {
    markStarted("target");
    await waitUntil(() => startedCount() === 4, "all four files started", 8_000);
    recordOrder("target");
    setTimeout(() => {
      writeFileSync(failureFiredMarker, "fired");
      throw new Error("late last-file failure");
    }, 300);
  },
  10_000,
);
`;

function parseWorkerLedger(root: string): {
  readonly files: string[];
  readonly byPid: Map<string, string[]>;
} {
  const path = join(root, "worker-order.log");
  const lines = existsSync(path)
    ? readFileSync(path, "utf8").split("\n").filter(Boolean)
    : [];
  const files: string[] = [];
  const byPid = new Map<string, string[]>();
  for (const line of lines) {
    const [pid = "", name = ""] = line.split(":");
    files.push(name);
    const list = byPid.get(pid) ?? [];
    list.push(name);
    byPid.set(pid, list);
  }
  return { files, byPid };
}

function passingAreaFiles(area: string, count: number): Record<string, string> {
  return Object.fromEntries(
    Array.from({ length: count }, (_, index) => [
      `tests/${area}/file-${String(index + 1)}.test.ts`,
      passingTest,
    ]),
  );
}

describe("test:area workers with R004 and late failure guard", () => {
  test.each([
    [
      "an area of more than three files (worker path)",
      4,
      "a failing expect nobody awaited",
      unawaitedExpectFile("schedules unawaited failing expect"),
      "Expected: 2",
    ],
    [
      "an area of more than three files (worker path)",
      4,
      "a throwing timer",
      throwingTimerFile("schedules throwing timer", "late worker timer error"),
      "late worker timer error",
    ],
    [
      "an area of three files or fewer (single process)",
      2,
      "a failing expect nobody awaited",
      unawaitedExpectFile("schedules unawaited failing expect"),
      "Expected: 2",
    ],
    [
      "an area of three files or fewer (single process)",
      2,
      "a throwing timer",
      throwingTimerFile("schedules throwing timer", "late single timer error"),
      "late single timer error",
    ],
  ] as const)(
    "%s fails when %s lands after its test ended",
    async (_sizeLabel, fileCount, _kind, lateFile, expectedMessage) => {
      const files: Record<string, string> = {
        "tests/late/a-late.test.ts": lateFile,
      };
      for (let index = 2; index <= fileCount; index += 1)
        files[`tests/late/file-${String(index)}.test.ts`] = passingTest;
      const root = guardedArea("late", files);
      const run = await runAreaEntry(root, ["late"], { env: guardEnv });
      const output = runOutput(run);

      expect(run.exit, output).not.toBe(0);
      expect(output).toContain(expectedMessage);
      expect(run.leftovers).toEqual([]);
    },
    processWatchdog(1),
  );

  test(
    "an area of more than three files fails when a late error lands in the last file a worker runs",
    async () => {
      const root = guardedArea("last", {
        "tests/last/barrier.ts": workerBarrierModule,
        "tests/last/a.test.ts": holderFile("a"),
        "tests/last/b.test.ts": holderFile("b"),
        "tests/last/c.test.ts": holderFile("c"),
        "tests/last/target.test.ts": lastFileLateError,
      });
      const run = await runAreaEntry(root, ["last"], { env: guardEnv });
      const output = runOutput(run);
      const ledger = parseWorkerLedger(root);
      const targetWorker = [...ledger.byPid.values()].find((entries) =>
        entries.includes("target"),
      );

      expect(run.exit, output).not.toBe(0);
      expect(output).toContain("late last-file failure");
      expect(existsSync(join(root, "failure-fired.marker")), output).toBe(true);
      expect([...ledger.files].sort()).toEqual(["a", "b", "c", "target"]);
      expect(targetWorker?.at(-1)).toBe("target");
      expect(run.leftovers).toEqual([]);
    },
    processWatchdog(1),
  );

  test.each([
    ["more than three files", 4, "worker crashed: exit code 0"],
    ["three files or fewer", 2, "wrote no JUnit report"],
  ] as const)(
    "process.exit(0) in a test fails an area of %s",
    async (_label, fileCount, expectedMessage) => {
      const files: Record<string, string> = {
        "tests/early/exit-helper.ts": exitHelper,
        "tests/early/a-exit.test.ts": oneFileExit,
      };
      for (let index = 2; index < fileCount; index += 1)
        files[`tests/early/file-${String(index)}.test.ts`] = passingTest;
      files[`tests/early/z-fail.test.ts`] = laterFailure;
      const root = guardedArea("early", files);
      const run = await runAreaEntry(root, ["early"], { env: guardEnv });
      const output = runOutput(run);

      expect(run.exit, output).toBe(1);
      expect(output).toContain(expectedMessage);
      if (fileCount <= 3)
        expect(earlyExitOutcome(run)).toEqual({
          exit: 1,
          refusal: true,
          leftovers: [],
        });
      else expect(run.leftovers).toEqual([]);
    },
    processWatchdog(1),
  );

  test.each([1, 2, 3, 4, 5] as const)(
    "a clean area of %i files passes with every test counted",
    async (fileCount) => {
      const reports = folder("test-area-clean-report-");
      const report = join(reports, "junit.xml");
      const root = guardedArea("clean", passingAreaFiles("clean", fileCount));
      const run = await runAreaEntry(
        root,
        ["clean", `--reporter-outfile=${report}`],
        { env: guardEnv },
      );
      const output = runOutput(run);
      const xml = existsSync(report) ? readFileSync(report, "utf8") : "";

      expect(run.exit, output).toBe(0);
      expect(xml, output).toContain(
        `tests="${String(fileCount)}" assertions="${String(fileCount)}" failures="0"`,
      );
      expect(run.leftovers).toEqual([]);
    },
    processWatchdog(1),
  );
});
