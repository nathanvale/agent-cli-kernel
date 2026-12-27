import { describe, expect, test } from "bun:test";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { dirname, join, resolve } from "node:path";
import {
  readRecords,
  recordFile,
  type Fault,
} from "../../../scripts/planted-faults.ts";
import { writeToolchain } from "../../support/doctor-fixture.ts";
import { ownedFolders, write } from "../../support/fixture-files.ts";
import { commit, gitEnv, gitOutput } from "../../support/git-fixture.ts";
import {
  createPlantedFaultFixture,
  expectNoLeftovers,
  guarded,
  refusalTest,
  verdicts,
} from "../../support/planted-fault-fixture.ts";
import { sample } from "../../support/planted-fault-in-process-fixture.ts";
import { processWatchdog, spawnBounded } from "../../support/process.ts";

const repoRoot = resolve(import.meta.dir, "../../..");
const guardOffVariable = "FAULT_REPLAY_LATE_FAILURE_GUARD_OFF";
const guardPreloadPath = "tests/support/late-failure-guard.ts";
const guardReplayModulePath = "scripts/late-failure-guard-replay.ts";
const folder = ownedFolders();
const { faultReplay, repositoryWithFault } = createPlantedFaultFixture();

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

function repoScript(name: string): string {
  const manifest = JSON.parse(
    readFileSync(join(repoRoot, "package.json"), "utf8"),
  ) as { readonly scripts?: Readonly<Record<string, string>> };
  const script = manifest.scripts?.[name];
  if (typeof script !== "string" || script.trim() === "")
    throw new Error(`package.json has no scripts.${name} entry.`);
  return script;
}

function copyInto(root: string, relativePath: string): void {
  const source = join(repoRoot, relativePath);
  const target = join(root, relativePath);
  mkdirSync(dirname(target), { recursive: true });
  copyFileSync(source, target);
}

function copyGuardFiles(root: string): void {
  copyInto(root, "bunfig.toml");
  copyInto(root, guardPreloadPath);
  if (existsSync(join(repoRoot, guardReplayModulePath)))
    copyInto(root, guardReplayModulePath);
}

function cleanEnv(
  extra: Readonly<Record<string, string | undefined>> = {},
): Record<string, string | undefined> {
  const base = Object.fromEntries(
    Object.entries(process.env).filter(
      ([key]) => !agentOutputQuietKeys.has(key) && key !== guardOffVariable,
    ),
  );
  return { ...base, ...extra };
}

const lateTimerTest = `import { test } from "bun:test";
test("schedules a late timer throw", () => {
  setTimeout(() => {
    throw new Error("late timer failure");
  }, 300);
});
`;

const guardProbeTests = `import { expect, test } from "bun:test";
import { appendFileSync } from "node:fs";
import { limit } from "../src/limit.ts";

appendFileSync(
  process.env.GUARD_ENV_LEDGER ?? "/dev/null",
  \`\${process.env.${guardOffVariable} ?? ""}\\n\`,
);

test("L.refuses NaN", () => {
  setTimeout(() => {
    throw new Error("late guard probe");
  }, 200).unref();
  ${refusalTest};
});
`;

describe("fault replay late failure guard control", () => {
  test(
    "fault replay turns the late failure guard off for a normal fault and deletes its lease file afterwards",
    async () => {
      const { root, id } = await repositoryWithFault({});
      copyGuardFiles(root);
      const extraFiles: Record<string, string> = {
        "bunfig.toml": readFileSync(join(repoRoot, "bunfig.toml"), "utf8"),
        [guardPreloadPath]: readFileSync(
          join(repoRoot, guardPreloadPath),
          "utf8",
        ),
        "src/limit.ts": guarded,
        "tests/limit.test.ts": guardProbeTests,
      };
      if (existsSync(join(repoRoot, guardReplayModulePath)))
        extraFiles[guardReplayModulePath] = readFileSync(
          join(repoRoot, guardReplayModulePath),
          "utf8",
        );
      commit(root, "add late failure guard and probe test", extraFiles);

      const envLedger = join(folder("guard-env-ledger-"), "ledger");
      const run = await faultReplay(root, [id], {
        env: { GUARD_ENV_LEDGER: envLedger },
      });
      const output = `${run.stdout}\n${run.stderr}`;
      expect(verdicts(run.lines), output).toEqual([`KILLED ${id}`]);
      expect(run.exit, output).toBe(0);
      expectNoLeftovers(root, run.temporary);

      const seen = readFileSync(envLedger, "utf8")
        .split("\n")
        .filter((line) => line !== "");
      expect(seen.length).toBeGreaterThanOrEqual(2);
      for (const value of seen) {
        const separator = value.indexOf(":");
        expect(separator, value).toBe(32);
        const token = value.slice(0, separator);
        const leasePath = value.slice(separator + 1);
        expect(token).toMatch(/^[0-9a-f]{32}$/);
        expect(existsSync(leasePath), `${leasePath} should be deleted`).toBe(
          false,
        );
      }
    },
    processWatchdog(3),
  );

  test(
    "fault replay keeps the late failure guard on when the fault record sets keepLateFailureGuard",
    async () => {
      const { root, killed } = await repositoryWithFault({});
      const extraFiles: Record<string, string> = {
        "bunfig.toml": readFileSync(join(repoRoot, "bunfig.toml"), "utf8"),
        [guardPreloadPath]: readFileSync(
          join(repoRoot, guardPreloadPath),
          "utf8",
        ),
        "src/limit.ts": guarded,
        "tests/limit.test.ts": guardProbeTests,
        [recordFile("guarded")]:
          `${JSON.stringify({ ...killed, id: "guarded", keepLateFailureGuard: true }, null, 2)}\n`,
      };
      if (existsSync(join(repoRoot, guardReplayModulePath)))
        extraFiles[guardReplayModulePath] = readFileSync(
          join(repoRoot, guardReplayModulePath),
          "utf8",
        );
      commit(root, "add guarded fault record", extraFiles);

      const envLedger = join(folder("guard-env-ledger-"), "ledger");
      const run = await faultReplay(root, ["guarded"], {
        env: { GUARD_ENV_LEDGER: envLedger },
      });
      const output = `${run.stdout}\n${run.stderr}`;
      expect(verdicts(run.lines), output).toEqual(["BROKEN guarded"]);
      expect(output).toContain("late guard probe");
      expect(run.exit, output).toBe(1);
      expectNoLeftovers(root, run.temporary);

      const seen = readFileSync(envLedger, "utf8")
        .split("\n")
        .filter((line) => line !== "");
      expect(seen).toEqual([]);
    },
    processWatchdog(3),
  );

  test(
    "bun run test and bun run test:area keep the late failure guard on",
    async () => {
      const root = folder("guard-normal-routes-");
      write(
        root,
        "package.json",
        JSON.stringify({
          packageManager: `bun@${Bun.version}`,
          scripts: {
            test: repoScript("test"),
            "test:area": repoScript("test:area"),
          },
        }),
      );
      write(
        root,
        "repository.json",
        JSON.stringify({
          web: "https://github.com/owner/fixture",
          checkCommitsSince: "0123456789abcdef0123456789abcdef01234567",
          testAreas: [{ name: "probe", folder: "tests", holds: "files" }],
        }),
      );
      copyGuardFiles(root);
      for (const script of [
        "scripts/test-area.ts",
        "scripts/doctor.ts",
        "scripts/repository.ts",
        "scripts/process-runner.ts",
        "src/toolchain-resolution.ts",
      ])
        copyInto(root, script);
      writeToolchain(root);
      write(root, "tests/late.test.ts", lateTimerTest);
      gitOutput(root, "init", "-q", "--initial-branch=main");
      gitOutput(root, "config", "core.hooksPath", ".githooks");

      const testRun = await spawnBounded([process.execPath, "run", "test"], {
        cwd: root,
        env: cleanEnv(gitEnv),
        processGroup: true,
      });
      const testOutput = `${testRun.stdout}\n${testRun.stderr}`;
      expect(testRun.exit, testOutput).not.toBe(0);
      expect(testOutput).toContain("late timer failure");

      const areaRun = await spawnBounded(
        [process.execPath, "run", "test:area", "probe"],
        {
          cwd: root,
          env: cleanEnv(gitEnv),
          processGroup: true,
        },
      );
      const areaOutput = `${areaRun.stdout}\n${areaRun.stderr}`;
      expect(areaRun.exit, areaOutput).not.toBe(0);
      expect(areaOutput).toContain("late timer failure");
    },
    processWatchdog(3),
  );

  test(
    "bun run test keeps the late failure guard on for every stale, missing, or forged guard-off env value",
    async () => {
      const root = folder("guard-forged-env-");
      write(
        root,
        "package.json",
        JSON.stringify({
          packageManager: `bun@${Bun.version}`,
          scripts: { test: repoScript("test") },
        }),
      );
      copyGuardFiles(root);
      write(root, "tests/late.test.ts", lateTimerTest);

      const tokenDir = folder("guard-forged-tokens-");
      const validHex = "0123456789abcdef0123456789abcdef";
      const otherHex = "fedcba9876543210fedcba9876543210";
      const wrongContentFile = join(tokenDir, "wrong-content");
      writeFileSync(wrongContentFile, otherHex);
      const targetFile = join(tokenDir, "target");
      writeFileSync(targetFile, validHex);
      const symlinkPath = join(tokenDir, "symlink");
      symlinkSync(targetFile, symlinkPath);
      const dirPath = join(tokenDir, "subdir");
      mkdirSync(dirPath);
      const badHexFile = join(tokenDir, "bad-hex");
      writeFileSync(badHexFile, "not-a-valid-hex-token");
      const relativeTokenFile = join(root, "relative-token");
      writeFileSync(relativeTokenFile, validHex);

      const cases: readonly (readonly [string, string])[] = [
        ["empty string", ""],
        ["plain flag 1", "1"],
        ["plain flag true", "true"],
        ["missing lease file", `${validHex}:${join(tokenDir, "deleted")}`],
        ["stale token in existing file", `${validHex}:${wrongContentFile}`],
        ["symlink to matching file", `${validHex}:${symlinkPath}`],
        ["directory path", `${validHex}:${dirPath}`],
        ["non-hex token matching file", `not-a-valid-hex-token:${badHexFile}`],
        ["relative path to matching file", `${validHex}:relative-token`],
      ];

      for (const [label, value] of cases) {
        const run = await spawnBounded([process.execPath, "run", "test"], {
          cwd: root,
          env: cleanEnv({ [guardOffVariable]: value }),
          processGroup: true,
        });
        const output = `${run.stdout}\n${run.stderr}`;
        expect(run.exit, `${label}:\n${output}`).not.toBe(0);
        expect(output, label).toContain("late timer failure");
      }
    },
    processWatchdog(5),
  );
});

describe("readRecords keepLateFailureGuard validation", () => {
  function recordsIn(
    files: Readonly<Record<string, string>>,
    tests: readonly string[] = ["tests/limit.test.ts"],
  ): string {
    const root = folder("guard-records-");
    for (const file of tests) write(root, file, "");
    for (const [path, content] of Object.entries(files))
      write(root, path, content);
    return root;
  }

  const guardSourcePatch = `diff --git a/${guardPreloadPath} b/${guardPreloadPath}
--- a/${guardPreloadPath}
+++ b/${guardPreloadPath}
@@ -1,3 +1,3 @@
-const lateFailureWaitMilliseconds = 1_000;
+const lateFailureWaitMilliseconds = 0;
`;

  const bunfigPreloadPatch = `diff --git a/bunfig.toml b/bunfig.toml
--- a/bunfig.toml
+++ b/bunfig.toml
@@ -1,5 +1,2 @@
 [install]
 auto = "disable"
-
-[test]
-preload = ["./tests/support/late-failure-guard.ts"]
`;

  const bunfigInstallOnlyPatch = `diff --git a/bunfig.toml b/bunfig.toml
--- a/bunfig.toml
+++ b/bunfig.toml
@@ -1,2 +1,2 @@
 [install]
-auto = "disable"
+auto = "auto"
`;

  test("refuses a fault record touching tests/support/late-failure-guard.ts without keepLateFailureGuard: true", () => {
    const root = recordsIn({
      [recordFile(sample.id)]: JSON.stringify(sample),
      [sample.patch]: guardSourcePatch,
    });

    expect(() => readRecords(root)).toThrow(
      `${recordFile(sample.id)} patches the late failure guard without keepLateFailureGuard: true. Repair: set "keepLateFailureGuard": true in ${recordFile(sample.id)} so fault replay keeps the guard on for this fault.`,
    );
  });

  test("refuses a fault record touching bunfig.toml preload without keepLateFailureGuard: true", () => {
    const root = recordsIn({
      [recordFile(sample.id)]: JSON.stringify(sample),
      [sample.patch]: bunfigPreloadPatch,
    });

    expect(() => readRecords(root)).toThrow(
      `${recordFile(sample.id)} patches the late failure guard without keepLateFailureGuard: true. Repair: set "keepLateFailureGuard": true in ${recordFile(sample.id)} so fault replay keeps the guard on for this fault.`,
    );
  });

  test("accepts a fault record touching bunfig.toml outside preload without keepLateFailureGuard", () => {
    const root = recordsIn({
      [recordFile(sample.id)]: JSON.stringify(sample),
      [sample.patch]: bunfigInstallOnlyPatch,
    });

    expect(readRecords(root)).toEqual([sample]);
  });

  test("accepts and preserves keepLateFailureGuard: true when a fault touches the guard", () => {
    const guardedRecord: Fault = { ...sample, keepLateFailureGuard: true };
    const root = recordsIn({
      [recordFile(sample.id)]: JSON.stringify(guardedRecord),
      [sample.patch]: guardSourcePatch,
    });

    expect(readRecords(root)).toEqual([guardedRecord]);
  });

  test.each([
    ["a string", "true"],
    ["a number", 1],
    ["null", null],
    ["an object", {}],
  ])("refuses non-boolean keepLateFailureGuard (%s)", (_label, badValue) => {
    const root = recordsIn({
      [recordFile(sample.id)]: JSON.stringify({
        ...sample,
        keepLateFailureGuard: badValue,
      }),
    });

    expect(() => readRecords(root)).toThrow(
      `${recordFile(sample.id)} needs a boolean keepLateFailureGuard when set. Repair: set "keepLateFailureGuard": true to keep the late failure guard on for this fault, or remove the field.`,
    );
  });
});
