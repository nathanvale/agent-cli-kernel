import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
} from "node:fs";
import { join } from "node:path";
import {
  deadbandFloorSeconds,
  deadbandRelativeFraction,
  exceedsTimingDeadband,
  mergeTimingArtifacts,
} from "../../../scripts/planted-fault-timings-merge.ts";
import {
  mergeTimingArtifacts as reexportedMergeTimingArtifacts,
  recordsPath,
} from "../../../scripts/planted-faults.ts";
import {
  timingFile,
  timingsPath,
} from "../../../scripts/planted-fault-shards.ts";
import { ownedFolders, write } from "../../support/fixture-files.ts";
import { processWatchdog, spawnBounded } from "../../support/process.ts";

const repository = join(import.meta.dir, "../../..");
const folder = ownedFolders();

function faultRecordJson(id: string): string {
  return `${JSON.stringify(
    {
      id,
      patch: `tests/planted-faults/patches/${id}.patch`,
      testFile: "tests/example.test.ts",
      title: id,
      source: `abc1234 test ${id}`,
    },
    null,
    2,
  )}\n`;
}

function fixtureRoot(
  knownIds: readonly string[],
  recordedTimings: Readonly<Record<string, string>> = {},
): string {
  const root = folder("fault-timings-merge-");
  for (const id of knownIds)
    write(root, `${recordsPath}/${id}.json`, faultRecordJson(id));
  for (const [id, text] of Object.entries(recordedTimings))
    write(root, timingFile(id), text);
  return root;
}

describe("exceedsTimingDeadband", () => {
  test("treats a missing recorded timing as exceeding the deadband", () => {
    expect(deadbandFloorSeconds).toBe(0.5);
    expect(deadbandRelativeFraction).toBe(0.2);
    expect(exceedsTimingDeadband(0.1, undefined)).toBe(true);
    expect(exceedsTimingDeadband(1.7, undefined)).toBe(true);
  });

  test("enforces the 0.5 s floor for short recorded timings", () => {
    expect(exceedsTimingDeadband(1.4, 1.0)).toBe(false);
    expect(exceedsTimingDeadband(0.6, 1.0)).toBe(false);
    expect(exceedsTimingDeadband(1.5, 1.0)).toBe(true);
    expect(exceedsTimingDeadband(0.5, 1.0)).toBe(true);
    expect(exceedsTimingDeadband(1.2, 0.7)).toBe(true);
    expect(exceedsTimingDeadband(1.1, 0.7)).toBe(false);
  });

  test("enforces the 20 percent threshold when it exceeds 0.5 s", () => {
    expect(exceedsTimingDeadband(3.5, 3.0)).toBe(false);
    expect(exceedsTimingDeadband(3.6, 3.0)).toBe(true);
    expect(exceedsTimingDeadband(11.9, 10.0)).toBe(false);
    expect(exceedsTimingDeadband(12.0, 10.0)).toBe(true);
    expect(exceedsTimingDeadband(8.0, 10.0)).toBe(true);
    expect(exceedsTimingDeadband(8.1, 10.0)).toBe(false);
  });
});

describe("mergeTimingArtifacts", () => {
  test("is re-exported from scripts/planted-faults.ts", () => {
    expect(reexportedMergeTimingArtifacts).toBe(mergeTimingArtifacts);
  });

  test("adds missing timings and applies the deadband across multiple artifact directories", () => {
    const root = fixtureRoot(["alpha", "beta", "gamma", "delta", "epsilon"], {
      beta: "1.0\n",
      gamma: "1.0\n",
      delta: "10.0\n",
      epsilon: "10.0\n",
    });
    const shardOne = folder("fault-timings-shard-1-");
    const shardTwo = folder("fault-timings-shard-2-");
    write(shardOne, "alpha.json", "2.34\n");
    write(shardOne, "beta.json", "1.4\n");
    write(shardOne, "gamma.json", "1.5\n");
    write(shardTwo, "delta.json", "11.9\n");
    write(shardTwo, "epsilon.json", "12.0\n");

    const result = mergeTimingArtifacts(root, [shardOne, shardTwo]);

    expect(result).toEqual({
      updated: ["alpha", "epsilon", "gamma"],
      unchanged: ["beta", "delta"],
      skippedUnknown: [],
      rejected: [],
    });
    expect(readFileSync(join(root, timingFile("alpha")), "utf8")).toBe("2.3\n");
    expect(readFileSync(join(root, timingFile("beta")), "utf8")).toBe("1.0\n");
    expect(readFileSync(join(root, timingFile("gamma")), "utf8")).toBe("1.5\n");
    expect(readFileSync(join(root, timingFile("delta")), "utf8")).toBe(
      "10.0\n",
    );
    expect(readFileSync(join(root, timingFile("epsilon")), "utf8")).toBe(
      "12\n",
    );
  });

  test("skips unknown fault ids without writing files into the timings folder", () => {
    const root = fixtureRoot(["known-fault"], { "known-fault": "2.0\n" });
    const shard = folder("fault-timings-unknown-");
    write(shard, "known-fault.json", "2.1\n");
    write(shard, "deleted-fault.json", "3.4\n");

    const result = mergeTimingArtifacts(root, [shard]);

    expect(result).toEqual({
      updated: [],
      unchanged: ["known-fault"],
      skippedUnknown: ["deleted-fault"],
      rejected: [],
    });
    expect(existsSync(join(root, timingFile("deleted-fault")))).toBe(false);
  });

  test("rejects malformed, negative, zero, NaN, and invalid filenames and fails closed", () => {
    const root = fixtureRoot(["valid-fault", "a.b"]);
    const shard = folder("fault-timings-invalid-");
    write(shard, "valid-fault.json", "1.8\n");
    write(shard, "malformed.json", "{not-json\n");
    write(shard, "negative.json", "-1.2\n");
    write(shard, "zero.json", "0\n");
    write(shard, "nan.json", "NaN\n");
    write(shard, "string-value.json", '"1.5"\n');
    write(shard, "a..b.json", "1.5\n");
    write(shard, "bad name.json", "1.5\n");
    write(shard, ".hidden.json", "1.5\n");
    write(shard, "readme.txt", "1.5\n");
    mkdirSync(join(shard, "nested-dir"));
    symlinkSync(
      join(shard, "valid-fault.json"),
      join(shard, "symlink-fault.json"),
    );

    const result = mergeTimingArtifacts(root, [shard]);

    expect(result.updated).toEqual([]);
    expect(result.unchanged).toEqual([]);
    expect(result.skippedUnknown).toEqual([]);
    expect(result.rejected.length).toBe(11);
    expect(existsSync(join(root, timingFile("valid-fault")))).toBe(false);
  });

  test("rejects non-finite timings like 1e999 before writing earlier valid timings", () => {
    const root = fixtureRoot(["aaa", "zzz"]);
    const shard = folder("fault-timings-nonfinite-");
    write(shard, "aaa.json", "2.0\n");
    write(shard, "zzz.json", "1e999\n");

    const result = mergeTimingArtifacts(root, [shard]);

    expect(result.updated).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.file).toContain("zzz.json");
    expect(existsSync(join(root, timingFile("aaa")))).toBe(false);
    expect(existsSync(join(root, timingFile("zzz")))).toBe(false);
  });

  test("rejects duplicate fault ids across artifact directories and fails closed", () => {
    const root = fixtureRoot(["shared-fault", "unique-fault"]);
    const shardOne = folder("fault-timings-dup-1-");
    const shardTwo = folder("fault-timings-dup-2-");
    write(shardOne, "shared-fault.json", "1.2\n");
    write(shardOne, "unique-fault.json", "2.0\n");
    write(shardTwo, "shared-fault.json", "3.4\n");

    const result = mergeTimingArtifacts(root, [shardOne, shardTwo]);

    expect(result.updated).toEqual([]);
    expect(result.rejected).toHaveLength(1);
    expect(result.rejected[0]?.reason).toContain("Duplicate fault timing");
    expect(result.rejected[0]?.reason).toContain("shared-fault");
    expect(existsSync(join(root, timingFile("shared-fault")))).toBe(false);
    expect(existsSync(join(root, timingFile("unique-fault")))).toBe(false);
  });

  test("refuses zero, missing, unreadable, or empty artifact directories with a Repair message", () => {
    const root = fixtureRoot(["known"]);
    expect(() => mergeTimingArtifacts(root, [])).toThrow(/Repair:/);

    const missing = join(folder("fault-timings-missing-"), "does-not-exist");
    expect(() => mergeTimingArtifacts(root, [missing])).toThrow(/Repair:/);

    const empty = folder("fault-timings-empty-");
    expect(() => mergeTimingArtifacts(root, [empty])).toThrow(/Repair:/);

    const unreadable = folder("fault-timings-unreadable-");
    write(unreadable, "known.json", "1.2\n");
    chmodSync(unreadable, 0o000);
    try {
      expect(() => mergeTimingArtifacts(root, [unreadable])).toThrow(/Repair:/);
    } finally {
      chmodSync(unreadable, 0o755);
    }
  });

  test("supports dryRun without writing timing files", () => {
    const root = fixtureRoot(["dry-fault"]);
    const shard = folder("fault-timings-dry-");
    write(shard, "dry-fault.json", "2.5\n");

    const result = mergeTimingArtifacts(root, [shard], { dryRun: true });

    expect(result.updated).toEqual(["dry-fault"]);
    expect(existsSync(join(root, timingFile("dry-fault")))).toBe(false);
  });
});

describe("fault-replay merge-timings CLI", () => {
  test(
    "refuses zero or missing artifact directories with exit 1 and a Repair message",
    async () => {
      const zeroArgs = await spawnBounded(
        ["bun", "run", "fault-replay", "merge-timings"],
        { cwd: repository },
      );
      expect(zeroArgs.exit).toBe(1);
      expect(zeroArgs.stderr).toContain("Repair:");

      const missingDir = join(
        folder("fault-timings-cli-missing-"),
        "missing-dir",
      );
      const missing = await spawnBounded(
        ["bun", "run", "fault-replay", "merge-timings", missingDir],
        { cwd: repository },
      );
      expect(missing.exit).toBe(1);
      expect(missing.stderr).toContain("Repair:");
    },
    processWatchdog(2),
  );

  test(
    "accepts both bun run fault-replay merge-timings and bun run scripts/planted-faults.ts merge-timings",
    async () => {
      const shard = folder("fault-timings-cli-ok-");
      write(shard, "nonexistent-fault-id-for-cli-test.json", "1.5\n");

      const viaPackageScript = await spawnBounded(
        ["bun", "run", "fault-replay", "merge-timings", shard],
        { cwd: repository },
      );
      expect(viaPackageScript.exit).toBe(0);
      expect(viaPackageScript.stdout).toContain(timingsPath);
      expect(viaPackageScript.stdout).toContain(
        "0 updated, 0 unchanged, 1 skipped unknown",
      );

      const viaDirectScript = await spawnBounded(
        ["bun", "run", "scripts/planted-faults.ts", "merge-timings", shard],
        { cwd: repository },
      );
      expect(viaDirectScript.exit).toBe(0);
      expect(viaDirectScript.stdout).toContain(
        "0 updated, 0 unchanged, 1 skipped unknown",
      );
    },
    processWatchdog(2),
  );

  test(
    "exits 1 and prints a Repair message when any incoming timing file is rejected",
    async () => {
      const shard = folder("fault-timings-cli-bad-");
      write(shard, "bad-timing.json", "-3\n");

      const run = await spawnBounded(
        ["bun", "run", "fault-replay", "merge-timings", shard],
        { cwd: repository },
      );
      expect(run.exit).toBe(1);
      expect(run.stderr).toContain("Rejected");
      expect(run.stderr).toContain("Repair:");
    },
    processWatchdog(1),
  );
});
