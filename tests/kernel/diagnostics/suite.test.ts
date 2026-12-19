import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { diagnosticsAddon } from "../../../kernel/src/addons/diagnostics/index.ts";
import { cleanTrees, dojo, get, lines, observe, run, tree } from "./harness.ts";
import {
  expectAvailable,
  expectSuccess,
  expectTwinEqual,
  machine,
  statusOf,
} from "./support.ts";

afterAll(cleanTrees);
const read = ["read", ...machine] as const;
const timeout = 60_000;
const afterFault = { records: 3, pace: true } as const;
const suite = "nathanvale.com";

function onlyLog(dir: string) {
  const files = observe(dir).files.filter((entry) =>
    entry.name.endsWith(".jsonl"),
  );
  expect(files).toHaveLength(1);
  const [file] = files;
  if (!file) throw new Error("no log");
  return file;
}

function expectSetupRefusal(status: unknown) {
  expectAvailable(status);
  expect(get(status, "status")).toBe("available");
  expect(get(status, "sinkFailure")).toBe("setup");
  expect(get(status, "file")).toBeNull();
}

async function recordInProcess(
  state: string,
  suiteName: string | undefined,
): Promise<{ readonly runId: string; readonly status: unknown }> {
  const runId = crypto.randomUUID();
  const options =
    suiteName === undefined
      ? { cli: "dxs", environment: { XDG_STATE_HOME: state } }
      : {
          cli: "dxs",
          suite: suiteName,
          environment: { XDG_STATE_HOME: state },
        };
  const attached = diagnosticsAddon(options).attach({
    runId,
    commandIdentity: "dxs.read",
    summary: "In-process suite test.",
    signal: new AbortController().signal,
    now: () => performance.now(),
  });
  attached.capability.record("step", { suite: suiteName ?? null });
  const status = await attached.freeze(500);
  return { runId, status };
}

describe("diagnostics suite folder", () => {
  test(
    "with suite nathanvale.com the log is under $XDG_STATE_HOME/nathanvale.com/dxs/diagnostics and no my-agent-dojo folder is created",
    async () => {
      const where = tree();
      const result = await run({
        argv: read,
        tree: where,
        suite,
        script: { records: 2 },
      });
      expectSuccess(result);
      const dir = join(where.state, suite, "dxs", "diagnostics");
      const file = onlyLog(dir);
      expect(get(statusOf(result), "file")).toBe(file.path);
      expect(lines(file.path)).toHaveLength(2);
      expect(observe(join(where.state, dojo)).exists).toBe(false);
      expect(observe(join(where.state, "dxs")).exists).toBe(false);
      expect(observe(join(where.home, ".local")).exists).toBe(false);
      await expectTwinEqual(result, { argv: read, script: { records: 2 } });
    },
    timeout,
  );

  test(
    "without XDG_STATE_HOME the log is under $HOME/.local/state/<suite>/dxs/diagnostics and no my-agent-dojo folder is created",
    async () => {
      const where = tree();
      const result = await run({
        argv: read,
        tree: where,
        suite,
        xdg: false,
        script: { records: 2 },
      });
      expectSuccess(result);
      const stateRoot = join(where.home, ".local", "state");
      const dir = join(stateRoot, suite, "dxs", "diagnostics");
      const file = onlyLog(dir);
      expect(get(statusOf(result), "file")).toBe(file.path);
      expect(lines(file.path)).toHaveLength(2);
      expect(observe(join(stateRoot, dojo)).exists).toBe(false);
      expect(observe(where.state).exists).toBe(false);
    },
    timeout,
  );

  test(
    "a 128-character suite segment is accepted at the upper length boundary",
    async () => {
      const where = tree();
      const maxSuite = `s${"a".repeat(127)}`;
      const result = await run({
        argv: read,
        tree: where,
        suite: maxSuite,
        script: { records: 1 },
      });
      expectSuccess(result);
      const dir = join(where.state, maxSuite, "dxs", "diagnostics");
      const file = onlyLog(dir);
      expect(get(statusOf(result), "file")).toBe(file.path);
      expect(observe(join(where.state, dojo)).exists).toBe(false);
    },
    timeout,
  );

  for (const [label, badSuite] of [
    ["slash", "a/b"],
    ["parent-segment", ".."],
    ["dot-segment", "."],
    ["empty", ""],
    ["over-128-characters", "a".repeat(129)],
  ] as const)
    test(
      `invalid suite (${label}) gives setup refusal, no log, and creates nothing`,
      async () => {
        const where = tree();
        const result = await run({
          argv: read,
          tree: where,
          suite: badSuite,
          script: afterFault,
        });
        expectSuccess(result);
        expectSetupRefusal(statusOf(result));
        expect(observe(where.state).exists).toBe(false);
        expect(observe(join(where.home, ".local")).exists).toBe(false);
        await expectTwinEqual(result, { argv: read, script: afterFault });
      },
      timeout,
    );

  test(
    "segment class property: generated valid suites write logs and generated invalid suites refuse setup without creating folders",
    async () => {
      const validSuites = [
        "a",
        "Z",
        "0",
        "nathanvale.com",
        "suite_01-beta.v2",
        `A${"9._-z".repeat(25)}12`,
        `9${"x".repeat(127)}`,
      ];
      for (const candidate of validSuites) {
        const where = tree();
        const { runId, status } = await recordInProcess(where.state, candidate);
        const dir = join(where.state, candidate, "dxs", "diagnostics");
        const file = onlyLog(dir);
        expect(get(status, "status")).toBe("available");
        expect(get(status, "sinkFailure")).toBeNull();
        expect(get(status, "file")).toBe(file.path);
        expect(file.name).toBe(`${runId}.jsonl`);
        expect(observe(join(where.state, dojo)).exists).toBe(false);
      }

      const invalidSuites = [
        "",
        ".",
        "..",
        ".leading-dot",
        "-leading-dash",
        "_leading-underscore",
        "a/b",
        "a\\b",
        "a\0b",
        "has space",
        "has:colon",
        "has*star",
        "has?query",
        "has\nnewline",
        "non-ascii-é",
        `a${"b".repeat(128)}`,
        "z".repeat(200),
      ];
      for (const candidate of invalidSuites) {
        const where = tree();
        const { status } = await recordInProcess(where.state, candidate);
        expectSetupRefusal(status);
        expect(observe(where.state).exists).toBe(false);
      }
    },
    timeout,
  );

  test(
    "a group-writable suite folder is refused and nothing is written there",
    async () => {
      const where = tree();
      const suiteDir = join(where.state, suite);
      mkdirSync(suiteDir, { recursive: true, mode: 0o700 });
      chmodSync(where.state, 0o700);
      chmodSync(suiteDir, 0o770);
      const result = await run({
        argv: read,
        tree: where,
        suite,
        script: afterFault,
      });
      expectSuccess(result);
      expectSetupRefusal(statusOf(result));
      expect(observe(suiteDir).entries).toHaveLength(0);
      await expectTwinEqual(result, { argv: read, script: afterFault });
    },
    timeout,
  );

  test(
    "a suite folder redirected by a symlink is refused and nothing is written there",
    async () => {
      const where = tree();
      mkdirSync(where.state, { mode: 0o700 });
      chmodSync(where.state, 0o700);
      const target = join(where.root, "redirected");
      const redirected = join(target, "dxs", "diagnostics");
      mkdirSync(redirected, { recursive: true, mode: 0o700 });
      for (const path of [target, join(target, "dxs"), redirected])
        chmodSync(path, 0o700);
      symlinkSync(target, join(where.state, suite));
      const result = await run({
        argv: read,
        tree: where,
        suite,
        script: afterFault,
      });
      expectSuccess(result);
      expectSetupRefusal(statusOf(result));
      expect(observe(redirected).entries).toHaveLength(0);
      await expectTwinEqual(result, { argv: read, script: afterFault });
    },
    timeout,
  );
});
