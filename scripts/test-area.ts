import {
  type Dirent,
  existsSync,
  lstatSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { doctor } from "./doctor.ts";
import { readRepository, type TestArea } from "./repository.ts";

const testAreaWorkers = 3;

// Platform: under --parallel, bun test acts on --bail only between files, so a
// run that bails keeps one worker and stops at the failing test.
const optionsThatSetWorkers = ["--parallel", "--bail"];

// Platform: --parallel turns on --isolate, and an isolated bun test file drops
// an error thrown after its own test has ended.
const optionsThatSetIsolation = ["--isolate", "--no-isolate"];

function givesAny(
  options: readonly string[],
  names: readonly string[],
): boolean {
  return options.some((option) =>
    names.some((name) => option === name || option.startsWith(`${name}=`)),
  );
}

// Platform: bun test loses an error thrown after the last file a worker runs has
// ended. With no more files than workers, that can be any file, so a small area
// runs in one process. A larger area can still lose one from up to three files.
function workerOptions(options: readonly string[], files: number): string[] {
  if (files <= testAreaWorkers) return [];
  if (givesAny(options, optionsThatSetWorkers)) return [];
  const workers = `--parallel=${testAreaWorkers}`;
  return givesAny(options, optionsThatSetIsolation)
    ? [workers]
    : [workers, "--no-isolate"];
}

function isTest(name: string): boolean {
  return name.endsWith(".test.ts");
}

function testCount(directory: string): number {
  if (!existsSync(directory)) return 0;
  return readdirSync(directory, {
    recursive: true,
    withFileTypes: true,
  }).filter((entry) => entry.isFile() && isTest(entry.name)).length;
}

function fileCount(root: string, paths: readonly string[]): number {
  return paths
    .map((path) => (isTest(path) ? 1 : testCount(join(root, path))))
    .reduce((total, count) => total + count, 0);
}

function entries(directory: string): Dirent[] {
  return existsSync(directory)
    ? readdirSync(directory, { withFileTypes: true })
    : [];
}

// Platform: bun test reads a path without a ./ prefix as a substring filter, so
// "tests/kernel/state" would also run state-seam.test.ts.
function testFiles(root: string, directory: string): string[] {
  return entries(join(root, directory))
    .filter((entry) => entry.isFile() && isTest(entry.name))
    .map((entry) => `./${directory}/${entry.name}`);
}

function pathsOf(root: string, { holds, folder }: TestArea): string[] {
  if (holds === "files") return testFiles(root, folder);
  return testCount(join(root, folder)) > 0 ? [`./${folder}`] : [];
}

type Candidate = {
  readonly name: string;
  readonly folder: string;
  readonly paths: string[];
};

function subfolderAreas(root: string, { folder }: TestArea): Candidate[] {
  return entries(join(root, folder))
    .filter(
      (entry) =>
        entry.isDirectory() && testCount(join(root, folder, entry.name)) > 0,
    )
    .map((entry) => {
      const subfolder = `${folder}/${entry.name}`;

      return { name: entry.name, folder: subfolder, paths: [`./${subfolder}`] };
    });
}

function runnable(root: string, area: TestArea): Candidate[] {
  const own = {
    name: area.name,
    folder: area.folder,
    paths: pathsOf(root, area),
  };
  return [own, ...(area.subfolders ? subfolderAreas(root, area) : [])].filter(
    (candidate) => candidate.paths.length > 0,
  );
}

function areas(root: string): {
  known: Map<string, string[]>;
  empty: string[];
  shared: string[];
} {
  const declared = readRepository(root).testAreas.map((area) => ({
    area,
    entries: runnable(root, area),
  }));
  const candidates = declared.flatMap(({ entries }) => entries);
  const folders = Map.groupBy(candidates, (candidate) => candidate.name);

  return {
    known: new Map(
      candidates.map((candidate) => [candidate.name, candidate.paths]),
    ),
    empty: declared
      .filter(({ entries }) => entries.length === 0)
      .map(({ area }) => `${area.name} (${area.folder})`),
    shared: [...folders].flatMap(([name, named]) =>
      named.length > 1
        ? [`${name} (${named.map((candidate) => candidate.folder).join(", ")})`]
        : [],
    ),
  };
}

const stopSignals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
type StopSignal = (typeof stopSignals)[number];
const stopGraceMilliseconds = 2_000;

function signalExitCode(signal: StopSignal): number {
  return 128 + constants.signals[signal];
}

async function runTestCommand(
  root: string,
  argv: readonly string[],
  reportPath: string,
  runFolder: string | undefined,
): Promise<{
  readonly exitCode: number;
  readonly reportRefusal: string | undefined;
}> {
  const state: { stoppedBy?: StopSignal } = {};
  let run: ReturnType<typeof Bun.spawn> | undefined;
  let escalation: ReturnType<typeof setTimeout> | undefined;

  const stopChild = (signal: StopSignal) => {
    if (run === undefined) return;
    run.kill(signal);
    escalation ??= setTimeout(() => {
      run?.kill("SIGKILL");
    }, stopGraceMilliseconds);
    escalation.unref();
  };

  const listeners = stopSignals.map((signal) => {
    const onSignal = () => {
      state.stoppedBy ??= signal;
      stopChild(state.stoppedBy);
    };
    process.on(signal, onSignal);
    return [signal, onSignal] as const;
  });

  try {
    if (state.stoppedBy !== undefined)
      return {
        exitCode: signalExitCode(state.stoppedBy),
        reportRefusal: undefined,
      };
    run = Bun.spawn([...argv], {
      cwd: root,
      env: { ...process.env },
      stdio: ["inherit", "inherit", "inherit"],
    });
    const exitCode = await run.exited;
    if (state.stoppedBy !== undefined)
      return {
        exitCode: signalExitCode(state.stoppedBy),
        reportRefusal: undefined,
      };
    return {
      exitCode,
      reportRefusal:
        exitCode === 0 ? testAreaReportRefusal(reportPath) : undefined,
    };
  } finally {
    clearTimeout(escalation);
    for (const [signal, onSignal] of listeners) process.off(signal, onSignal);
    if (runFolder !== undefined)
      rmSync(runFolder, { recursive: true, force: true });
  }
}

export async function testArea(
  root: string,
  args: readonly string[],
): Promise<number> {
  const { known, empty, shared } = areas(root);
  const [area, ...options] = args;
  const paths = area === undefined ? undefined : known.get(area);

  if (empty.length > 0) {
    process.stderr.write(
      `repository.json has test areas with no test file: ${empty.join(", ")}. Repair: restore their tests, or remove them from testAreas.\n`,
    );
    return 1;
  }
  if (shared.length > 0) {
    process.stderr.write(
      `repository.json gives one test area name to several folders: ${shared.join("; ")}. Repair: rename an area in testAreas, or a subfolder.\n`,
    );
    return 1;
  }
  if (paths === undefined) {
    const valid = [...known.keys()].sort().join(", ");
    process.stderr.write(
      `Usage: bun run test:area <area> [bun test options]. ${area === undefined ? "No area given" : `Unknown area "${area}"`}. Valid areas: ${valid}.\n`,
    );
    return 2;
  }
  if (!(await doctor(root))) return 1;
  const callerReport = outfileOf(options);
  const callerRefusal = prepareCallerReport(callerReport, root);
  if (callerRefusal !== undefined) {
    process.stderr.write(`${callerRefusal}\n`);
    return 1;
  }
  let runFolder: string | undefined;
  let reportPath: string;
  if (callerReport === undefined) {
    runFolder = realpathSync(mkdtempSync(join(tmpdir(), "test-area-")));
    reportPath = join(runFolder, "junit.xml");
  } else {
    reportPath = resolve(root, callerReport);
  }
  const { exitCode, reportRefusal } = await runTestCommand(
    root,
    [
      process.execPath,
      "test",
      ...workerOptions(options, fileCount(root, paths)),
      ...paths,
      ...options,
      "--reporter=junit",
      `--reporter-outfile=${reportPath}`,
    ],
    reportPath,
    runFolder,
  );
  if (reportRefusal !== undefined) {
    process.stderr.write(`${reportRefusal}\n`);
    return 1;
  }
  return exitCode;
}

const reportRefusals = {
  missing: (path: string) =>
    `bun test exited 0 but wrote no JUnit report at ${path}, so either the test run stopped before its end and later tests never ran (a test or the code under test called process.exit), or the run held no test (an empty test file or --shard). Repair: replace each process.exit call the tests reach with process.exitCode, or inject the exit so a test can replace it (run each test file alone with bun test; the one that prints no summary holds the call), or add a test; then run the tests again.`,
  unparseable: (path: string) =>
    `bun test exited 0 but its JUnit report at ${path} is not a complete <testsuites> report with tests and failures counts, so the test run cannot show that it reached its end. Repair: make sure no test or code under test writes to that path or calls process.exit, then run the tests again.`,
  unreadable: (path: string, reason: string) =>
    `bun test exited 0 but its JUnit report at ${path} could not be read (${reason}), so the test run cannot show that it reached its end. Repair: make sure the report path is readable and no test or code under test alters it, then run the tests again.`,
  special: (path: string, kind: string) =>
    `The JUnit report path ${path} holds a ${kind}, not a regular file, so the test run left it untouched and cannot read a report there. Repair: give --reporter-outfile a path that is free or holds a regular file, make sure no test or code under test creates anything at that path, then run the tests again.`,
  malformed: () =>
    `--reporter-outfile gives bun test no report path (its value is empty, missing or another option), so the test run cannot check a report. Repair: give the path in the same argument, as --reporter-outfile=<path>, then run the tests again.`,
  empty: (path: string) =>
    `bun test exited 0 but its JUnit report at ${path} counts 0 tests, so the test run proved nothing. Repair: give the run at least one test, then run the tests again.`,
  failed: (path: string, failures: number) =>
    `bun test exited 0 but its JUnit report at ${path} counts ${failures} failure(s), so the exit code hid failed tests. Repair: find what set the exit code to 0 after a failure (process.exit(0) or process.exitCode = 0 in a test, a hook or the code under test), remove it, then run the tests again.`,
};

const reportPattern =
  /^(?:<\?xml\b[^>]*\?>\s*)?<testsuites\b([^>]*)>([\s\S]*)<\/testsuites>$/;
const outfilePattern = /^--reporter-outfile(?:=([\s\S]*))?$/;

type ReportEntryKind =
  | "regular file"
  | "symbolic link"
  | "directory"
  | "FIFO"
  | "socket"
  | "device";

function reportCount(attributes: string, name: string): number {
  return Number(new RegExp(`\\s${name}="(\\d+)"`).exec(attributes)?.[1]);
}

function outfileOf(args: readonly string[]): string | undefined {
  const at = args.findLastIndex((arg) => outfilePattern.test(arg));
  if (at < 0) return undefined;
  const next = args[at + 1] ?? "";
  const inline = outfilePattern.exec(args[at] ?? "")?.[1];
  return inline ?? (next.startsWith("-") ? "" : next);
}

function reportEntryKind(path: string): ReportEntryKind | undefined {
  const stats = lstatSync(path, { throwIfNoEntry: false });
  if (stats === undefined) return undefined;
  if (stats.isFile()) return "regular file";
  if (stats.isSymbolicLink()) return "symbolic link";
  if (stats.isDirectory()) return "directory";
  if (stats.isFIFO()) return "FIFO";
  if (stats.isSocket()) return "socket";
  return "device";
}

function prepareCallerReport(
  path: string | undefined,
  root: string,
): string | undefined {
  if (path === undefined) return undefined;
  if (path === "") return reportRefusals.malformed();
  const target = resolve(root, path);
  const kind = reportEntryKind(target);
  if (kind === "regular file" || kind === "symbolic link") rmSync(target);
  else if (kind !== undefined) return reportRefusals.special(target, kind);
  return undefined;
}

function reportAttributes(text: string): string | undefined {
  const match = reportPattern.exec(text.trim());
  if (match === null || match[2]?.includes("</testsuites>")) return undefined;
  return match[1];
}

// Platform: Bun JUnit reports open with one <testsuites> root; this repository carries no XML parser, so this reads only that root.
function countedRefusal(path: string, text: string): string | undefined {
  const attributes = reportAttributes(text);
  if (attributes === undefined) return reportRefusals.unparseable(path);
  const tests = reportCount(attributes, "tests");
  const failures = reportCount(attributes, "failures");
  if (!Number.isSafeInteger(tests) || !Number.isSafeInteger(failures))
    return reportRefusals.unparseable(path);
  if (tests === 0) return reportRefusals.empty(path);
  if (failures > 0) return reportRefusals.failed(path, failures);
  return undefined;
}

function testAreaReportRefusal(path: string): string | undefined {
  const kind = reportEntryKind(path);
  if (kind === undefined) return reportRefusals.missing(path);
  if (kind !== "regular file") return reportRefusals.special(path, kind);
  try {
    return countedRefusal(path, readFileSync(path, "utf8"));
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return reportRefusals.unreadable(path, reason);
  }
}

if (import.meta.main)
  process.exitCode = await testArea(
    join(import.meta.dir, ".."),
    process.argv.slice(2),
  );
