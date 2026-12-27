import { expect, test } from "bun:test";
import { copyFileSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { ownedFolders, write } from "../../support/fixture-files.ts";
import { processWatchdog, spawnBounded } from "../../support/process.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const preloadRelativePath = "tests/support/late-failure-guard.ts";
const folder = ownedFolders();

const slowPassing = `import { expect, test } from "bun:test";
test("keeps another worker busy", async () => {
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect(1).toBe(1);
});
`;

const fastPassing = `import { expect, test } from "bun:test";
test("passes quickly", () => {
  expect(1).toBe(1);
});
`;

const lateTimerThrow = `import { test } from "bun:test";
test("schedules a late timer throw", () => {
  setTimeout(() => {
    throw new Error("late timer failure");
  }, 300);
});
`;

const lateTimerWithLaterTest = `import { expect, test } from "bun:test";
test("schedules a late timer throw", () => {
  setTimeout(() => {
    throw new Error("late timer failure");
  }, 300);
});
test("keeps the same file running", async () => {
  await new Promise((resolve) => setTimeout(resolve, 1_500));
  expect(1).toBe(1);
});
`;

const latePromiseRejection = `import { test } from "bun:test";
test("schedules a late promise rejection", () => {
  setTimeout(() => {
    void Promise.reject(new Error("late promise rejection"));
  }, 300);
});
`;

const childOnExitThrow = `import { test } from "bun:test";
test("spawns a child whose onExit throws after the test ends", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "-e",
      "process.stdout.write('ready'); process.stdin.resume(); process.stdin.on('end', () => {});",
    ],
    {
      stdin: "pipe",
      stdout: "pipe",
      stderr: "ignore",
      onExit() {
        throw new Error("late child exit failure");
      },
    },
  );
  const reader = child.stdout.getReader();
  const chunk = await reader.read();
  reader.releaseLock();
  if (chunk.done) throw new Error("child exited before ready");
  setTimeout(() => {
    void child.stdin.end();
  }, 100);
});
`;

const afterAllTimerThrow = `import { afterAll, expect, test } from "bun:test";
afterAll(() => {
  setTimeout(() => {
    throw new Error("late afterAll failure");
  }, 300);
});
test("passes before afterAll schedules a late throw", () => {
  expect(1).toBe(1);
});
`;

function exitCodeTest(value: number | string): string {
  return `import { expect, test } from "bun:test";
test("sets process.exitCode", () => {
  process.exitCode = ${JSON.stringify(value)};
  expect(1).toBe(1);
});
`;
}

function repoTestScript(): string {
  const manifest = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  ) as { readonly scripts?: Readonly<Record<string, string>> };
  const script = manifest.scripts?.test;
  if (typeof script !== "string" || script.trim() === "")
    throw new Error("package.json has no scripts.test entry.");
  return script;
}

function copyIntoFixture(root: string, relativePath: string): void {
  const source = join(repoRoot, relativePath);
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}

function exitCodeRefusal(code: string): string {
  return `Late failure guard: a test left process.exitCode set to ${code}. Repair: avoid setting process.exitCode in tests; fail with an assertion or throw instead.`;
}

function runOutput(run: {
  readonly stdout: string;
  readonly stderr: string;
}): string {
  return `${run.stdout}\n${run.stderr}`;
}

async function runFixture(
  files: Readonly<Record<string, string>>,
  extraArgs: readonly string[] = [],
) {
  const root = folder("late-failure-guard-");
  write(
    root,
    "package.json",
    JSON.stringify({
      packageManager: `bun@${Bun.version}`,
      scripts: { test: repoTestScript() },
    }),
  );
  copyIntoFixture(root, "bunfig.toml");
  copyIntoFixture(root, preloadRelativePath);
  for (const [path, content] of Object.entries(files))
    write(root, path, content);
  return await spawnBounded([process.execPath, "run", "test", ...extraArgs], {
    cwd: root,
    env: { ...process.env },
    processGroup: true,
  });
}

test.each([
  [
    "timer throws 300 ms after the file's only test while another file is running",
    { "tests/a.test.ts": lateTimerThrow, "tests/b.test.ts": slowPassing },
    "late timer failure",
  ],
  [
    "timer throws 300 ms after a test while a later test in the same file is running",
    {
      "tests/a.test.ts": lateTimerWithLaterTest,
      "tests/b.test.ts": fastPassing,
    },
    "late timer failure",
  ],
  [
    "late error in the very last file with nothing else running",
    { "tests/last.test.ts": lateTimerThrow },
    "late timer failure",
  ],
  [
    "late promise rejection after the file's only test",
    {
      "tests/a.test.ts": latePromiseRejection,
      "tests/b.test.ts": slowPassing,
    },
    "late promise rejection",
  ],
  [
    "child process onExit throws after the test ends",
    { "tests/a.test.ts": childOnExitThrow, "tests/b.test.ts": slowPassing },
    "late child exit failure",
  ],
  [
    "a file's own afterAll starts a timer that throws",
    { "tests/a.test.ts": afterAllTimerThrow, "tests/b.test.ts": slowPassing },
    "late afterAll failure",
  ],
] as const)(
  "the test run fails when %s",
  async (_, files, expectedMessage) => {
    const run = await runFixture(files);
    const output = runOutput(run);
    expect(run.exit, output).not.toBe(0);
    expect(output).toContain(expectedMessage);
  },
  processWatchdog(1),
);

test(
  "the test run fails when a test sets process.exitCode = 1, naming the code and a repair",
  async () => {
    const run = await runFixture({
      "tests/a.test.ts": exitCodeTest(1),
      "tests/b.test.ts": fastPassing,
    });
    const output = runOutput(run);
    expect(run.exit, output).not.toBe(0);
    expect(output).toContain(exitCodeRefusal("1"));
  },
  processWatchdog(1),
);

test(
  "the test run fails for every non-zero process.exitCode in the class and names each coerced code",
  async () => {
    const cases: readonly (readonly [number | string, string])[] = [
      [2, "2"],
      [42, "42"],
      ["7", "7"],
    ];
    const files: Record<string, string> = {};
    for (const [index, [value]] of cases.entries())
      files[`tests/code-${index}.test.ts`] = exitCodeTest(value);
    const run = await runFixture(files);
    const output = runOutput(run);
    expect(run.exit, output).not.toBe(0);
    for (const [, expected] of cases)
      expect(output).toContain(exitCodeRefusal(expected));
  },
  processWatchdog(1),
);

test(
  "the test run exits 0 for a clean control including explicit process.exitCode = 0",
  async () => {
    const run = await runFixture({
      "tests/a.test.ts": fastPassing,
      "tests/b.test.ts": exitCodeTest(0),
    });
    expect(run.exit, runOutput(run)).toBe(0);
  },
  processWatchdog(1),
);

test(
  "a clean run passes when bun test receives a per-test timeout shorter than the late failure wait",
  async () => {
    const run = await runFixture(
      {
        "tests/a.test.ts": fastPassing,
        "tests/b.test.ts": fastPassing,
      },
      ["--timeout=300"],
    );
    expect(run.exit, runOutput(run)).toBe(0);
  },
  processWatchdog(1),
);
