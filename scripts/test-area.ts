import { type Dirent, existsSync, readdirSync } from "node:fs";
import { join } from "node:path";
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
  const run = Bun.spawn(
    [
      process.execPath,
      "test",
      ...workerOptions(options, fileCount(root, paths)),
      ...paths,
      ...options,
    ],
    { cwd: root, stdio: ["inherit", "inherit", "inherit"] },
  );
  return await run.exited;
}

if (import.meta.main)
  process.exitCode = await testArea(
    join(import.meta.dir, ".."),
    process.argv.slice(2),
  );
