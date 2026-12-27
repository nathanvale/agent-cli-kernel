import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { processWatchdog } from "../../support/process.ts";
import {
  blockingTest,
  bunReport,
  capturedArea,
  createTestAreaReportFixture,
  emptyReport,
  exitHelper,
  failedReport,
  laterFailure,
  malformedOutfile,
  missingReport,
  oneFileExit,
  passingTest,
  processAlive,
  specialReport,
  unparseableReport,
  unreadableReportEnd,
  unreadableReportStart,
} from "./test-area-report-fixture.ts";

const {
  folder,
  areaRepository,
  singleArea,
  runAreaEntry,
  forgedRun,
  earlyExitOutcome,
} = createTestAreaReportFixture();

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
    "an area of four files where one calls process.exit(0) and another fails fails the run through bun run test:area",
    async () => {
      const root = singleArea("four", {
        "tests/four/exit-helper.ts": exitHelper,
        "tests/four/a-exit.test.ts": oneFileExit,
        "tests/four/b-pass.test.ts": passingTest,
        "tests/four/c-pass.test.ts": passingTest,
        "tests/four/d-fail.test.ts": laterFailure,
      });
      const run = await runAreaEntry(root, ["four"]);
      expect({
        exit: run.exit,
        crashed: `${run.stdout}\n${run.stderr}`.includes(
          "worker crashed: exit code 0",
        ),
        leftovers: run.leftovers,
      }).toEqual({
        exit: 1,
        crashed: true,
        leftovers: [],
      });
    },
    processWatchdog(1),
  );

  test(
    "an area of four empty files that exits 0 without writing a JUnit report is refused through bun run test:area",
    async () => {
      const root = singleArea("four-empty", {
        "tests/four-empty/a.test.ts": "export {};\n",
        "tests/four-empty/b.test.ts": "export {};\n",
        "tests/four-empty/c.test.ts": "export {};\n",
        "tests/four-empty/d.test.ts": "export {};\n",
      });
      expect(
        earlyExitOutcome(await runAreaEntry(root, ["four-empty"])),
      ).toEqual({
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

  for (const [signal, exit] of [
    ["SIGHUP", 129],
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)
    test(
      `${signal} stops a running test:area child, removes its run folder, and exits ${exit}`,
      async () => {
        const markers = folder("test-area-signal-");
        const ledger = join(markers, "ledger");
        const pidFile = join(markers, "pid");
        const root = singleArea("slow", {
          "tests/slow/blocks.test.ts": blockingTest(ledger, pidFile),
        });
        const run = await runAreaEntry(root, ["slow"], {
          signalAt: { ledger, line: "started", signal },
          processGroup: true,
        });
        const childPid = Number(readFileSync(pidFile, "utf8").trim());
        expect({
          exit: run.exit,
          leftovers: run.leftovers,
          childAlive: processAlive(childPid),
        }).toEqual({
          exit,
          leftovers: [],
          childAlive: false,
        });
      },
      processWatchdog(1),
    );

  test(
    "a report path replaced with a symbolic link or directory during a run is refused as not a regular file",
    async () => {
      const reports = folder("test-area-post-special-");
      const target = join(reports, "target.xml");
      const link = join(reports, "link.xml");
      const dir = join(reports, "dir.xml");
      writeFileSync(target, bunReport("1", "0"));
      const root = areaRepository(
        [
          { name: "link", folder: "tests/link", holds: "folder" },
          { name: "dir", folder: "tests/dir", holds: "folder" },
        ],
        {
          "tests/link/link.test.ts": `import { test } from "bun:test";
import { symlinkSync } from "node:fs";
test("replaces the report path with a symlink", () => {
  symlinkSync(${JSON.stringify(target)}, ${JSON.stringify(link)});
  process.exit(0);
});
`,
          "tests/dir/dir.test.ts": `import { test } from "bun:test";
import { mkdirSync } from "node:fs";
test("replaces the report path with a directory", () => {
  mkdirSync(${JSON.stringify(dir)});
  process.exit(0);
});
`,
        },
      );

      const linkRun = await capturedArea(root, [
        "link",
        `--reporter-outfile=${link}`,
      ]);
      const dirRun = await capturedArea(root, [
        "dir",
        `--reporter-outfile=${dir}`,
      ]);

      expect({
        linkRun,
        linkKept: lstatSync(link).isSymbolicLink(),
        dirRun,
        dirKept: lstatSync(dir).isDirectory(),
      }).toEqual({
        linkRun: {
          exitCode: 1,
          stderr: `${specialReport(link, "symbolic link")}\n`,
        },
        linkKept: true,
        dirRun: {
          exitCode: 1,
          stderr: `${specialReport(dir, "directory")}\n`,
        },
        dirKept: true,
      });
    },
    processWatchdog(2),
  );

  test(
    "an unreadable JUnit report written during a run is refused as unreadable",
    async () => {
      const reports = folder("test-area-unreadable-");
      const report = join(reports, "junit.xml");
      const valid = join(reports, "valid.xml");
      writeFileSync(valid, bunReport("1", "0"));
      const root = singleArea("unreadable", {
        "tests/unreadable/unreadable.test.ts": `import { test } from "bun:test";
import { chmodSync, readFileSync, writeFileSync } from "node:fs";
test("writes an unreadable report", () => {
  writeFileSync(${JSON.stringify(report)}, readFileSync(${JSON.stringify(valid)}, "utf8"));
  chmodSync(${JSON.stringify(report)}, 0o000);
  process.exit(0);
});
`,
      });
      let run: Awaited<ReturnType<typeof capturedArea>>;
      try {
        run = await capturedArea(root, [
          "unreadable",
          `--reporter-outfile=${report}`,
        ]);
      } finally {
        if (existsSync(report)) chmodSync(report, 0o600);
      }

      expect({
        exitCode: run.exitCode,
        startsWithReason: run.stderr.startsWith(unreadableReportStart(report)),
        endsWithRepair: run.stderr.endsWith(unreadableReportEnd),
      }).toEqual({
        exitCode: 1,
        startsWithReason: true,
        endsWithRepair: true,
      });
    },
    processWatchdog(1),
  );
});
