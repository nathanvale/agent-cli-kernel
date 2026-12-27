import { spyOn } from "bun:test";
import {
  copyFileSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { testArea } from "../../../scripts/test-area.ts";
import { writeToolchain } from "../../support/doctor-fixture.ts";
import { ownedFolders, write } from "../../support/fixture-files.ts";
import { type SignalAt, spawnBounded } from "../../support/process.ts";

const repoRoot = resolve(import.meta.dir, "../../..");

const entryFiles = [
  "scripts/test-area.ts",
  "scripts/doctor.ts",
  "scripts/repository.ts",
  "scripts/process-runner.ts",
  "src/toolchain-resolution.ts",
] as const;

export const exitHelper = `export function finishEarly(): void {
  process.exit(0);
}
`;

export const oneFileExit = `import { expect, test } from "bun:test";
import { finishEarly } from "./exit-helper.ts";

test("calls helper that exits early", () => {
  finishEarly();
});

test("fails after the early exit", () => {
  expect(1).toBe(2);
});
`;

export const laterFailure = `import { expect, test } from "bun:test";

test("fails in a later file", () => {
  expect(1).toBe(2);
});
`;

export const passingTest = `import { expect, test } from "bun:test";

test("passes", () => {
  expect(1).toBe(1);
});
`;

export const missingReport = (path: string) =>
  `bun test exited 0 but wrote no JUnit report at ${path}, so either the test run stopped before its end and later tests never ran (a test or the code under test called process.exit), or the run held no test (an empty test file or --shard). Repair: replace each process.exit call the tests reach with process.exitCode, or inject the exit so a test can replace it (run each test file alone with bun test; the one that prints no summary holds the call), or add a test; then run the tests again.`;

export const unparseableReport = (path: string) =>
  `bun test exited 0 but its JUnit report at ${path} is not a complete <testsuites> report with tests and failures counts, so the test run cannot show that it reached its end. Repair: make sure no test or code under test writes to that path or calls process.exit, then run the tests again.`;

export const specialReport = (path: string, kind: string) =>
  `The JUnit report path ${path} holds a ${kind}, not a regular file, so the test run left it untouched and cannot read a report there. Repair: give --reporter-outfile a path that is free or holds a regular file, make sure no test or code under test creates anything at that path, then run the tests again.`;

export const unreadableReportStart = (path: string) =>
  `bun test exited 0 but its JUnit report at ${path} could not be read (`;

export const unreadableReportEnd =
  "), so the test run cannot show that it reached its end. Repair: make sure the report path is readable and no test or code under test alters it, then run the tests again.\n";

export const malformedOutfile =
  "--reporter-outfile gives bun test no report path (its value is empty, missing or another option), so the test run cannot check a report. Repair: give the path in the same argument, as --reporter-outfile=<path>, then run the tests again.";

export const emptyReport = (path: string) =>
  `bun test exited 0 but its JUnit report at ${path} counts 0 tests, so the test run proved nothing. Repair: give the run at least one test, then run the tests again.`;

export const failedReport = (path: string, failures: number) =>
  `bun test exited 0 but its JUnit report at ${path} counts ${failures} failure(s), so the exit code hid failed tests. Repair: find what set the exit code to 0 after a failure (process.exit(0) or process.exitCode = 0 in a test, a hook or the code under test), remove it, then run the tests again.`;

const runFolderReport = / at \/\S*\/test-area-[^/\s]+\/junit\.xml,/;

function withRunFolderReport(text: string): string {
  return text.replace(runFolderReport, " at <run folder>/junit.xml,");
}

export function bunReport(tests: string, failures: string): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<testsuites name="bun test" tests="${tests}" assertions="1" failures="${failures}" skipped="0" time="0.01">
  <testsuite name="tests/area/forged.test.ts" file="tests/area/forged.test.ts" tests="${tests}" assertions="1" failures="${failures}" skipped="0" time="0.01">
    <testcase name="passes" classname="" time="0.001" file="tests/area/forged.test.ts" line="2" assertions="1" />
  </testsuite>
</testsuites>
`;
}

function forgedTest(reportPath: string, textPath: string): string {
  return `import { test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";

test("writes the report, then exits early", () => {
  writeFileSync(${JSON.stringify(reportPath)}, readFileSync(${JSON.stringify(textPath)}, "utf8"));
  process.exit(0);
});
`;
}

export function blockingTest(ledger: string, pidFile: string): string {
  return `import { test } from "bun:test";
import { appendFileSync, writeFileSync } from "node:fs";

test("blocks until stopped", async () => {
  writeFileSync(${JSON.stringify(pidFile)}, String(process.pid));
  appendFileSync(${JSON.stringify(ledger)}, "started\\n");
  await new Promise(() => undefined);
}, 60_000);
`;
}

export function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (Reflect.get(Object(error), "code") === "ESRCH") return false;
    throw error;
  }
}

export async function capturedArea(
  root: string,
  args: readonly string[],
): Promise<{ readonly exitCode: number; readonly stderr: string }> {
  const err: string[] = [];
  const stdout = spyOn(process.stdout, "write").mockImplementation(() => true);
  const stderr = spyOn(process.stderr, "write").mockImplementation((chunk) => {
    err.push(String(chunk));
    return true;
  });
  try {
    const exitCode = await testArea(root, args);
    return { exitCode, stderr: withRunFolderReport(err.join("")) };
  } finally {
    stdout.mockRestore();
    stderr.mockRestore();
  }
}

export function createTestAreaReportFixture() {
  const folder = ownedFolders();

  function areaRepository(
    testAreas: readonly object[],
    extraFiles: Readonly<Record<string, string>>,
  ): string {
    const root = folder("test-area-report-");
    writeToolchain(root);
    write(
      root,
      "package.json",
      JSON.stringify({
        packageManager: `bun@${Bun.version}`,
        scripts: { "test:area": "bun run scripts/test-area.ts" },
      }),
    );
    write(
      root,
      "repository.json",
      JSON.stringify({
        web: "https://github.com/owner/fixture",
        checkCommitsSince: "0123456789abcdef0123456789abcdef01234567",
        testAreas,
      }),
    );
    for (const relative of entryFiles) {
      const target = join(root, relative);
      mkdirSync(dirname(target), { recursive: true });
      copyFileSync(join(repoRoot, relative), target);
    }
    for (const [path, content] of Object.entries(extraFiles))
      write(root, path, content);
    return root;
  }

  function singleArea(
    name: string,
    extraFiles: Readonly<Record<string, string>>,
  ): string {
    return areaRepository(
      [{ name, folder: `tests/${name}`, holds: "folder" }],
      extraFiles,
    );
  }

  async function runAreaEntry(
    root: string,
    args: readonly string[],
    options: {
      readonly env?: Readonly<Record<string, string>>;
      readonly signalAt?: SignalAt;
      readonly processGroup?: boolean;
    } = {},
  ) {
    const temp = folder("test-area-tmp-");
    const run = await spawnBounded(
      [process.execPath, "run", "test:area", ...args],
      {
        cwd: root,
        env: { ...process.env, TMPDIR: temp, ...options.env },
        signalAt: options.signalAt,
        processGroup: options.processGroup === true,
      },
    );
    const leftovers = readdirSync(temp).filter((name) =>
      name.startsWith("test-area-"),
    );
    return { ...run, leftovers };
  }

  async function forgedRun(text: string) {
    const reports = folder("test-area-forged-");
    const report = join(reports, "junit.xml");
    const textFile = join(reports, "forged.txt");
    writeFileSync(textFile, text);
    const root = singleArea("forged", {
      "tests/forged/forged.test.ts": forgedTest(report, textFile),
    });
    const run = await capturedArea(root, [
      "forged",
      "--reporter=junit",
      `--reporter-outfile=${report}`,
    ]);
    return { report, run, written: readFileSync(report, "utf8") === text };
  }

  function earlyExitOutcome(run: Awaited<ReturnType<typeof runAreaEntry>>) {
    return {
      exit: run.exit,
      refusal: withRunFolderReport(run.stderr).includes(
        missingReport("<run folder>/junit.xml"),
      ),
      leftovers: run.leftovers,
    };
  }

  return {
    folder,
    areaRepository,
    singleArea,
    runAreaEntry,
    forgedRun,
    earlyExitOutcome,
  };
}
