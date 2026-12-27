import { describe, expect, spyOn, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import { testArea } from "../../../scripts/test-area.ts";
import { writeToolchain } from "../../support/doctor-fixture.ts";
import { ownedFolders, write } from "../../support/fixture-files.ts";
import { processWatchdog, spawnBounded } from "../../support/process.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const folder = ownedFolders();

const entryFiles = [
  "scripts/test-area.ts",
  "scripts/doctor.ts",
  "scripts/repository.ts",
  "scripts/process-runner.ts",
  "src/toolchain-resolution.ts",
] as const;

const exitHelper = `export function finishEarly(): void {
  process.exit(0);
}
`;

const oneFileExit = `import { expect, test } from "bun:test";
import { finishEarly } from "./exit-helper.ts";

test("calls helper that exits early", () => {
  finishEarly();
});

test("fails after the early exit", () => {
  expect(1).toBe(2);
});
`;

const laterFailure = `import { expect, test } from "bun:test";

test("fails in a later file", () => {
  expect(1).toBe(2);
});
`;

const passingTest = `import { expect, test } from "bun:test";

test("passes", () => {
  expect(1).toBe(1);
});
`;

const missingReport = (path: string) =>
  `bun test exited 0 but wrote no JUnit report at ${path}, so either the test run stopped before its end and later tests never ran (a test or the code under test called process.exit), or the run held no test (an empty test file or --shard). Repair: replace each process.exit call the tests reach with process.exitCode, or inject the exit so a test can replace it (run each test file alone with bun test; the one that prints no summary holds the call), or add a test; then run the tests again.`;

const unparseableReport = (path: string) =>
  `bun test exited 0 but its JUnit report at ${path} is not a complete <testsuites> report with tests and failures counts, so the test run cannot show that it reached its end. Repair: make sure no test or code under test writes to that path or calls process.exit, then run the tests again.`;

const specialReport = (path: string, kind: string) =>
  `The JUnit report path ${path} holds a ${kind}, not a regular file, so the test run left it untouched and cannot read a report there. Repair: give --reporter-outfile a path that is free or holds a regular file, make sure no test or code under test creates anything at that path, then run the tests again.`;

const malformedOutfile =
  "--reporter-outfile gives bun test no report path (its value is empty, missing or another option), so the test run cannot check a report. Repair: give the path in the same argument, as --reporter-outfile=<path>, then run the tests again.";

const emptyReport = (path: string) =>
  `bun test exited 0 but its JUnit report at ${path} counts 0 tests, so the test run proved nothing. Repair: give the run at least one test, then run the tests again.`;

const failedReport = (path: string, failures: number) =>
  `bun test exited 0 but its JUnit report at ${path} counts ${failures} failure(s), so the exit code hid failed tests. Repair: find what set the exit code to 0 after a failure (process.exit(0) or process.exitCode = 0 in a test, a hook or the code under test), remove it, then run the tests again.`;

const runFolderReport = / at \/\S*\/test-area-[^/\s]+\/junit\.xml,/;

function withRunFolderReport(text: string): string {
  return text.replace(runFolderReport, " at <run folder>/junit.xml,");
}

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

async function runAreaEntry(
  root: string,
  args: readonly string[],
  extraEnv: Readonly<Record<string, string>> = {},
) {
  const temp = folder("test-area-tmp-");
  const run = await spawnBounded(
    [process.execPath, "run", "test:area", ...args],
    {
      cwd: root,
      env: { ...process.env, TMPDIR: temp, ...extraEnv },
    },
  );
  const leftovers = readdirSync(temp).filter((name) =>
    name.startsWith("test-area-"),
  );
  return { ...run, leftovers };
}

async function capturedArea(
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

function bunReport(tests: string, failures: string): string {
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

function singleArea(
  name: string,
  extraFiles: Readonly<Record<string, string>>,
): string {
  return areaRepository(
    [{ name, folder: `tests/${name}`, holds: "folder" }],
    extraFiles,
  );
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

describe("test:area end-of-run proof", () => {
  test(
    "an area of one file that calls process.exit(0) before a failing test is refused through bun run test:area and leaves no temp folder",
    async () => {
      const root = singleArea("one", {
        "tests/one/exit-helper.ts": exitHelper,
        "tests/one/a-exit.test.ts": oneFileExit,
      });
      expect(earlyExitOutcome(await runAreaEntry(root, ["one"]))).toEqual({
        exit: 1,
        refusal: true,
        leftovers: [],
      });
    },
    processWatchdog(1),
  );

  test(
    "an area of three files where one calls process.exit(0) and another fails is refused through bun run test:area",
    async () => {
      const root = singleArea("three", {
        "tests/three/exit-helper.ts": exitHelper,
        "tests/three/a-exit.test.ts": oneFileExit,
        "tests/three/b-pass.test.ts": passingTest,
        "tests/three/c-fail.test.ts": laterFailure,
      });
      expect(earlyExitOutcome(await runAreaEntry(root, ["three"]))).toEqual({
        exit: 1,
        refusal: true,
        leftovers: [],
      });
    },
    processWatchdog(1),
  );

  test(
    "an area of four files where one calls process.exit(0) and another fails is refused through bun run test:area",
    async () => {
      const root = singleArea("four", {
        "tests/four/exit-helper.ts": exitHelper,
        "tests/four/a-exit.test.ts": oneFileExit,
        "tests/four/b-pass.test.ts": passingTest,
        "tests/four/c-pass.test.ts": passingTest,
        "tests/four/d-fail.test.ts": laterFailure,
      });
      expect(earlyExitOutcome(await runAreaEntry(root, ["four"]))).toEqual({
        exit: 1,
        refusal: true,
        leftovers: [],
      });
    },
    processWatchdog(1),
  );

  test(
    "a --bail run that hits process.exit(0) before a failing test is refused through bun run test:area",
    async () => {
      const root = singleArea("bail", {
        "tests/bail/exit-helper.ts": exitHelper,
        "tests/bail/a-exit.test.ts": oneFileExit,
      });
      expect(
        earlyExitOutcome(await runAreaEntry(root, ["bail", "--bail"])),
      ).toEqual({
        exit: 1,
        refusal: true,
        leftovers: [],
      });
    },
    processWatchdog(1),
  );

  test(
    "a clean area passes and a genuinely failing area fails with its own exit code and no end-of-run refusal",
    async () => {
      const root = areaRepository(
        [
          { name: "clean", folder: "tests/clean", holds: "folder" },
          { name: "broken", folder: "tests/broken", holds: "folder" },
        ],
        {
          "tests/clean/pass.test.ts": passingTest,
          "tests/broken/pass.test.ts": passingTest,
          "tests/broken/fail.test.ts": laterFailure,
        },
      );
      const clean = await runAreaEntry(root, ["clean"]);
      const broken = await runAreaEntry(root, ["broken"]);
      expect({
        cleanExit: clean.exit,
        cleanLeftovers: clean.leftovers,
        brokenExit: broken.exit,
        brokenRefusal: broken.stderr.includes("JUnit report"),
        brokenLeftovers: broken.leftovers,
      }).toEqual({
        cleanExit: 0,
        cleanLeftovers: [],
        brokenExit: 1,
        brokenRefusal: false,
        brokenLeftovers: [],
      });
    },
    processWatchdog(2),
  );

  test(
    "every place a test file can call process.exit with code 0 is refused, while the same file without the call passes",
    async () => {
      const exitCalls = ["process.exit(0)", "process.exit()"] as const;
      const exitPlaces = {
        "module load": (call: string) =>
          `test("passes", () => {});\n${call};\n`,
        beforeAll: (call: string) =>
          `beforeAll(() => { ${call}; });\ntest("passes", () => {});\n`,
        "a test": (call: string) =>
          `test("passes", () => {});\ntest("exits", () => { ${call}; });\n`,
        afterEach: (call: string) =>
          `afterEach(() => { ${call}; });\ntest("passes", () => {});\n`,
        afterAll: (call: string) =>
          `afterAll(() => { ${call}; });\ntest("passes", () => {});\n`,
      } as const;
      const exitingFile = (body: string) =>
        `import { afterAll, afterEach, beforeAll, test } from "bun:test";\n${body}`;

      const cases = Object.entries(exitPlaces).flatMap(([place, body]) =>
        exitCalls.map((call) => ({ place, call, body: body(call) })),
      );
      const results = [];
      for (const { place, call, body } of cases) {
        const root = singleArea("probe", {
          "tests/probe/a-first.test.ts": passingTest,
          "tests/probe/b-exits.test.ts": exitingFile(body),
        });
        results.push({
          place,
          call,
          ...(await capturedArea(root, ["probe"])),
        });
      }
      expect(results).toEqual(
        cases.map(({ place, call }) => ({
          place,
          call,
          exitCode: 1,
          stderr: `${missingReport("<run folder>/junit.xml")}\n`,
        })),
      );

      const controls = [];
      for (const [place, body] of Object.entries(exitPlaces)) {
        const root = singleArea("probe", {
          "tests/probe/a-first.test.ts": passingTest,
          "tests/probe/b-exits.test.ts": exitingFile(body("void 0")),
        });
        controls.push({
          place,
          ...(await capturedArea(root, ["probe"])),
        });
      }
      expect(controls).toEqual(
        Object.keys(exitPlaces).map((place) => ({
          place,
          exitCode: 0,
          stderr: "",
        })),
      );
    },
    processWatchdog(16),
  );

  test(
    "a caller's JUnit report decides the run when bun test exits 0: a complete report passes, and a 0-test or failing report is refused alone",
    async () => {
      const complete = await forgedRun(bunReport("1", "0"));
      const noTests = await forgedRun(bunReport("0", "0"));
      const failed = await forgedRun(bunReport("1", "1"));
      expect([complete, noTests, failed].map(({ written }) => written)).toEqual(
        [true, true, true],
      );
      expect([
        {
          exit: complete.run.exitCode,
          refusal: complete.run.stderr.includes("JUnit report"),
        },
        {
          exit: noTests.run.exitCode,
          refusal: noTests.run.stderr.includes(emptyReport(noTests.report)),
        },
        {
          exit: failed.run.exitCode,
          refusal: failed.run.stderr.includes(failedReport(failed.report, 1)),
        },
      ]).toEqual([
        { exit: 0, refusal: false },
        { exit: 1, refusal: true },
        { exit: 1, refusal: true },
      ]);
    },
    processWatchdog(3),
  );

  test(
    "a caller's JUnit report that is cut short or lacks a count is refused as not complete",
    async () => {
      const whole = bunReport("1", "0");
      const closing = whole.lastIndexOf("</testsuites>");
      const cuts = [0, 40, whole.indexOf("<testsuite "), closing, closing + 5];
      const broken: readonly (readonly [string, string])[] = [
        ...cuts.map((cut) => [`cut at ${cut}`, whole.slice(0, cut)] as const),
        [
          "no tests count",
          whole.replace(' tests="1" assertions', " assertions"),
        ],
        [
          "no failures count",
          whole.replace(
            ' failures="0" skipped="0" time="0.01">\n  <testsuite',
            ' skipped="0" time="0.01">\n  <testsuite',
          ),
        ],
        [
          "a count that is not a number",
          whole.replace(
            ' tests="1" assertions="1"',
            ' tests="one" assertions="1"',
          ),
        ],
        ["no testsuites root", whole.replaceAll("testsuites", "testsuite")],
        [
          "two testsuites roots",
          `${whole}${bunReport("1", "1").replace(/^<\?xml[^>]*\?>\s*/, "")}`,
        ],
      ];
      const results = [];
      for (const [variant, text] of broken)
        results.push({ variant, ...(await forgedRun(text)) });
      expect(
        results.map(({ variant, run, written, report }) => ({
          variant,
          written,
          exit: run.exitCode,
          refusal: run.stderr.includes(unparseableReport(report)),
        })),
      ).toEqual(
        results.map(({ variant }) => ({
          variant,
          written: true,
          exit: 1,
          refusal: true,
        })),
      );
    },
    processWatchdog(10),
  );

  test(
    "a caller's --reporter-outfile is reused for both passing and early-exit runs, and a stale file or symlink is removed before bun test starts",
    async () => {
      const reports = folder("test-area-outfile-");
      const passed = join(reports, "passed.xml");
      const stale = join(reports, "stale.xml");
      const link = join(reports, "link.xml");
      const target = join(reports, "target.xml");
      const earlier = bunReport("1", "0");
      writeFileSync(stale, earlier);
      writeFileSync(target, earlier);
      symlinkSync(target, link);

      const root = areaRepository(
        [
          { name: "clean", folder: "tests/clean", holds: "folder" },
          { name: "early", folder: "tests/early", holds: "folder" },
        ],
        {
          "tests/clean/pass.test.ts": passingTest,
          "tests/early/exit-helper.ts": exitHelper,
          "tests/early/a-exit.test.ts": oneFileExit,
        },
      );

      const passingRun = await capturedArea(root, [
        "clean",
        `--reporter-outfile=${passed}`,
      ]);
      const staleRun = await capturedArea(root, [
        "early",
        "--reporter-outfile",
        stale,
      ]);
      const linkRun = await capturedArea(root, [
        "early",
        `--reporter-outfile=${link}`,
      ]);

      expect({
        passingRun,
        passedReport:
          existsSync(passed) &&
          readFileSync(passed, "utf8").includes(
            '<testsuites name="bun test" tests="1"',
          ),
        staleRun,
        staleExists: existsSync(stale),
        linkRun,
        linkExists: lstatSync(link, { throwIfNoEntry: false }) !== undefined,
        targetKept: readFileSync(target, "utf8"),
      }).toEqual({
        passingRun: { exitCode: 0, stderr: "" },
        passedReport: true,
        staleRun: { exitCode: 1, stderr: `${missingReport(stale)}\n` },
        staleExists: false,
        linkRun: { exitCode: 1, stderr: `${missingReport(link)}\n` },
        linkExists: false,
        targetKept: earlier,
      });
    },
    processWatchdog(3),
  );

  test(
    "a malformed --reporter-outfile or a directory at the report path is refused before bun test starts",
    async () => {
      const reports = folder("test-area-bad-outfile-");
      const dirReport = join(reports, "dir");
      mkdirSync(dirReport);
      const ranMark = join(reports, "ran");
      const marking = `import { test } from "bun:test";
import { writeFileSync } from "node:fs";
test("marks that bun test ran", () => { writeFileSync(${JSON.stringify(ranMark)}, "ran"); });
`;
      const root = singleArea("mark", {
        "tests/mark/marks.test.ts": marking,
        "--bail": "kept\n",
      });

      const optionFollowed = await capturedArea(root, [
        "mark",
        "--reporter-outfile",
        "--bail",
      ]);
      const emptyValue = await capturedArea(root, [
        "mark",
        "--reporter-outfile=",
      ]);
      const directoryTarget = await capturedArea(root, [
        "mark",
        `--reporter-outfile=${dirReport}`,
      ]);

      expect({
        optionFollowed,
        emptyValue,
        directoryTarget,
        kept: readFileSync(join(root, "--bail"), "utf8"),
        dirKept: lstatSync(dirReport).isDirectory(),
        ran: existsSync(ranMark),
      }).toEqual({
        optionFollowed: { exitCode: 1, stderr: `${malformedOutfile}\n` },
        emptyValue: { exitCode: 1, stderr: `${malformedOutfile}\n` },
        directoryTarget: {
          exitCode: 1,
          stderr: `${specialReport(dirReport, "directory")}\n`,
        },
        kept: "kept\n",
        dirKept: true,
        ran: false,
      });
    },
    processWatchdog(3),
  );
});
