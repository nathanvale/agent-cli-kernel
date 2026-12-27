import { expect, test } from "bun:test";
import { copyFileSync, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { lateFailureGuardOffVariable } from "../../../scripts/late-failure-guard-replay.ts";
import { ownedFolders, write } from "../../support/fixture-files.ts";
import { processWatchdog, spawnBounded } from "../../support/process.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const preloadRelativePath = "tests/support/late-failure-guard.ts";
const replayControlRelativePath = "scripts/late-failure-guard-replay.ts";
const folder = ownedFolders();

const agentOutputQuietKeys = new Set([
  "AGENT",
  "AI_AGENT",
  "ANTIGRAVITY_AGENT",
  "CLAUDECODE",
  "CLAUDE_CODE",
  "CLAUDE_CODE_SESSION_ID",
  "CODEX",
  "CURSOR_AGENT",
  "GEMINI_CLI",
]);

const barrierModule = `import { existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const barrierRoot = join(import.meta.dir, "..");
export const otherRunningMarker = join(barrierRoot, "other-running.marker");
export const otherSeenMarker = join(barrierRoot, "other-seen.marker");
export const failureFiredMarker = join(barrierRoot, "failure-fired.marker");
export const otherReleasedMarker = join(barrierRoot, "other-released.marker");

export function markBarrier(path: string, value: string): void {
  writeFileSync(path, value);
}

export async function waitForBarrier(
  path: string,
  boundMilliseconds: number,
): Promise<void> {
  if (existsSync(path)) return;
  const deadline = Date.now() + boundMilliseconds;
  while (!existsSync(path)) {
    if (Date.now() >= deadline)
      throw new Error(
        \`Barrier marker \${path} did not appear within \${String(boundMilliseconds)} ms.\`,
      );
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}
`;

const otherWorkerWithBarrier = `import { expect, test } from "bun:test";
import {
  failureFiredMarker,
  markBarrier,
  otherReleasedMarker,
  otherRunningMarker,
  waitForBarrier,
} from "./barrier.ts";

test(
  "keeps another worker busy until the late failure fires",
  async () => {
    markBarrier(otherRunningMarker, "running");
    await waitForBarrier(failureFiredMarker, 8_000);
    markBarrier(otherReleasedMarker, "released");
    expect(1).toBe(1);
  },
  10_000,
);
`;

const crossFileHandshakeMarkers: readonly (readonly [string, string])[] = [
  ["other-running.marker", "running"],
  ["other-seen.marker", "seen"],
  ["failure-fired.marker", "fired"],
  ["other-released.marker", "released"],
];

const failureOnlyMarkers: readonly (readonly [string, string])[] = [
  ["failure-fired.marker", "fired"],
];

function passingTest(title: string): string {
  return `import { expect, test } from "bun:test";
test(${JSON.stringify(title)}, () => {
  expect(1).toBe(1);
});
`;
}

const fastPassing = passingTest("passes quickly");

function lateTimerThrow(options: {
  readonly mode: "with-other-worker" | "last-file";
}): string {
  const handshake =
    options.mode === "with-other-worker"
      ? `await waitForBarrier(otherRunningMarker, 8_000);
  markBarrier(otherSeenMarker, "seen");`
      : "";
  return `import { test } from "bun:test";
import {
  failureFiredMarker,
  markBarrier,
  otherRunningMarker,
  otherSeenMarker,
  waitForBarrier,
} from "./barrier.ts";

test(
  "schedules a late timer throw",
  async () => {
    ${handshake}
    setTimeout(() => {
      markBarrier(failureFiredMarker, "fired");
      throw new Error("late timer failure");
    }, 300);
  },
  10_000,
);
`;
}

const lateTimerWithLaterTest = `import { expect, test } from "bun:test";
import {
  failureFiredMarker,
  markBarrier,
  waitForBarrier,
} from "./barrier.ts";

test("schedules a late timer throw", () => {
  setTimeout(() => {
    markBarrier(failureFiredMarker, "fired");
    throw new Error("late timer failure");
  }, 300);
});
test(
  "keeps the same file running",
  async () => {
    await waitForBarrier(failureFiredMarker, 8_000);
    expect(1).toBe(1);
  },
  10_000,
);
`;

const latePromiseRejection = `import { test } from "bun:test";
import {
  failureFiredMarker,
  markBarrier,
  otherRunningMarker,
  otherSeenMarker,
  waitForBarrier,
} from "./barrier.ts";

test(
  "schedules a late promise rejection",
  async () => {
    await waitForBarrier(otherRunningMarker, 8_000);
    markBarrier(otherSeenMarker, "seen");
    setTimeout(() => {
      markBarrier(failureFiredMarker, "fired");
      void Promise.reject(new Error("late promise rejection"));
    }, 300);
  },
  10_000,
);
`;

const childOnExitThrow = `import { test } from "bun:test";
import {
  failureFiredMarker,
  markBarrier,
  otherRunningMarker,
  otherSeenMarker,
  waitForBarrier,
} from "./barrier.ts";

test(
  "spawns a child whose onExit throws after the test ends",
  async () => {
    await waitForBarrier(otherRunningMarker, 8_000);
    markBarrier(otherSeenMarker, "seen");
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
          markBarrier(failureFiredMarker, "fired");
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
  },
  10_000,
);
`;

const afterAllTimerThrow = `import { afterAll, expect, test } from "bun:test";
import {
  failureFiredMarker,
  markBarrier,
  otherRunningMarker,
  otherSeenMarker,
  waitForBarrier,
} from "./barrier.ts";

afterAll(() => {
  setTimeout(() => {
    markBarrier(failureFiredMarker, "fired");
    throw new Error("late afterAll failure");
  }, 300);
});
test(
  "passes before afterAll schedules a late throw",
  async () => {
    await waitForBarrier(otherRunningMarker, 8_000);
    markBarrier(otherSeenMarker, "seen");
    expect(1).toBe(1);
  },
  10_000,
);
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

function fixtureEnv(): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) =>
        !agentOutputQuietKeys.has(key) && key !== lateFailureGuardOffVariable,
    ),
  );
}

function passedTestTitles(output: string): string[] {
  return output
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((line) => line.startsWith("(pass) "))
    .map((line) => {
      const body = line.slice("(pass) ".length);
      const timingStart = body.lastIndexOf(" [");
      return timingStart === -1 ? body : body.slice(0, timingStart);
    });
}

function expectPassedRun(output: string, titles: readonly string[]): void {
  const lines = output.replaceAll("\r\n", "\n").split("\n");
  const passed = passedTestTitles(output);
  for (const title of titles) expect(passed, output).toContain(title);
  expect(lines, output).toContain(` ${String(titles.length)} pass`);
  expect(lines, output).toContain(" 0 fail");
  expect(
    lines.some((line) => line.endsWith(" skip")),
    output,
  ).toBe(false);
}

function expectBarrierMarkers(
  run: {
    readonly root: string;
    readonly stdout: string;
    readonly stderr: string;
  },
  expected: readonly (readonly [string, string])[],
): void {
  const output = runOutput(run);
  for (const [name, value] of expected) {
    const markerPath = join(run.root, name);
    expect(existsSync(markerPath), `${name} missing.\n${output}`).toBe(true);
    expect(readFileSync(markerPath, "utf8"), output).toBe(value);
  }
}

async function runFixture(
  files: Readonly<Record<string, string>>,
  extraArgs: readonly string[] = [],
): Promise<{
  readonly stdout: string;
  readonly stderr: string;
  readonly exit: number;
  readonly root: string;
}> {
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
  copyIntoFixture(root, replayControlRelativePath);
  write(root, "tests/barrier.ts", barrierModule);
  for (const [path, content] of Object.entries(files))
    write(root, path, content);
  const run = await spawnBounded(
    [process.execPath, "run", "test", ...extraArgs],
    {
      cwd: root,
      env: fixtureEnv(),
      processGroup: true,
    },
  );
  return { ...run, root };
}

test.each([
  [
    "timer throws 300 ms after the file's only test while another file is running",
    {
      "tests/a.test.ts": lateTimerThrow({ mode: "with-other-worker" }),
      "tests/b.test.ts": otherWorkerWithBarrier,
    },
    "late timer failure",
    crossFileHandshakeMarkers,
  ],
  [
    "timer throws 300 ms after a test while a later test in the same file is running",
    {
      "tests/a.test.ts": lateTimerWithLaterTest,
      "tests/b.test.ts": fastPassing,
    },
    "late timer failure",
    failureOnlyMarkers,
  ],
  [
    "late error in the very last file with nothing else running",
    { "tests/last.test.ts": lateTimerThrow({ mode: "last-file" }) },
    "late timer failure",
    failureOnlyMarkers,
  ],
  [
    "late promise rejection after the file's only test",
    {
      "tests/a.test.ts": latePromiseRejection,
      "tests/b.test.ts": otherWorkerWithBarrier,
    },
    "late promise rejection",
    crossFileHandshakeMarkers,
  ],
  [
    "child process onExit throws after the test ends",
    {
      "tests/a.test.ts": childOnExitThrow,
      "tests/b.test.ts": otherWorkerWithBarrier,
    },
    "late child exit failure",
    crossFileHandshakeMarkers,
  ],
  [
    "a file's own afterAll starts a timer that throws",
    {
      "tests/a.test.ts": afterAllTimerThrow,
      "tests/b.test.ts": otherWorkerWithBarrier,
    },
    "late afterAll failure",
    crossFileHandshakeMarkers,
  ],
] as const)(
  "the test run fails when %s",
  async (_, files, expectedMessage, expectedMarkers) => {
    const run = await runFixture(files);
    const output = runOutput(run);
    expect(run.exit, output).not.toBe(0);
    expect(output).toContain(expectedMessage);
    expectBarrierMarkers(run, expectedMarkers);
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
      "tests/a.test.ts": passingTest("passes cleanly in control worker"),
      "tests/b.test.ts": exitCodeTest(0),
    });
    const output = runOutput(run);
    expect(run.exit, output).toBe(0);
    expectPassedRun(output, [
      "passes cleanly in control worker",
      "sets process.exitCode",
    ]);
  },
  processWatchdog(1),
);

test(
  "a clean run passes when bun test receives a per-test timeout shorter than the late failure wait",
  async () => {
    const run = await runFixture(
      {
        "tests/a.test.ts": passingTest(
          "passes under short timeout in first file",
        ),
        "tests/b.test.ts": passingTest(
          "passes under short timeout in second file",
        ),
      },
      ["--timeout=300"],
    );
    const output = runOutput(run);
    expect(run.exit, output).toBe(0);
    expectPassedRun(output, [
      "passes under short timeout in first file",
      "passes under short timeout in second file",
    ]);
  },
  processWatchdog(1),
);
