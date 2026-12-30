import { expect } from "bun:test";
import {
  chmodSync,
  existsSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  rmdirSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import type {
  RootedStore,
  StoreRefusalReason,
} from "../../../kernel/src/addons/state/rooted-store.ts";
import {
  ensureStore,
  storePaths,
  storeProblem,
} from "../../../kernel/src/addons/state/store.ts";
import { spawnBounded } from "../kernel-repair/swarm-process.ts";
import {
  at,
  closeArgs,
  defaultChildBound,
  expectCompleted,
  formatRecord,
  journals,
  makeWorld,
  readFramed,
  readOperations,
  supportingTest,
} from "./harness.ts";
import type { World } from "./harness.ts";

const raceMovePreload = join(
  import.meta.dir,
  "fixtures",
  "race-move-preload.ts",
);
const swapPreload = resolve(import.meta.dir, "fixtures/swap-folder-preload.ts");
const rootedFileModule = resolve(
  import.meta.dir,
  "../../../kernel/src/shared/rooted-file.ts",
);
const apply = (name: string, content = "v1") => [
  "apply",
  name,
  "--content",
  content,
  "--json",
];
const production = { SX_ENTRY: "production" } as const;
const firstCreationRounds = 20;

function sequentialTimeout(worldRuns: number, boundedMilliseconds = 0): number {
  return worldRuns * defaultChildBound + boundedMilliseconds + 10_000;
}

function downgradeToVersionOne(world: World): void {
  const settled = join(world.root, "settled");
  for (const id of readdirSync(settled))
    renameSync(join(settled, id), join(world.root, "operations", id));
  rmdirSync(settled);
  writeFileSync(join(world.root, "format"), formatRecord(journals.one));
}

function wrapFormatReads(
  store: RootedStore,
  script: readonly StoreRefusalReason[],
): { readonly wrapped: RootedStore; readonly formatReadCount: () => number } {
  let count = 0;
  const wrapped: RootedStore = {
    ...store,
    openRead(path) {
      if (path === storePaths.format) {
        const index = count;
        count += 1;
        const refusal = script[index];
        if (refusal !== undefined)
          return {
            kind: "refused",
            path,
            reason: refusal,
            message: `${path} refused (${refusal}).`,
          };
      }
      return store.openRead(path);
    },
  };
  return { wrapped, formatReadCount: () => count };
}

supportingTest(
  "AC-01: concurrent first-time state transactions on a brand-new nested state root never fail unavailable and leave a valid version 2 store",
  async () => {
    const world = makeWorld({});
    try {
      const bootstrapRoot = join(
        world.root,
        "bootstrap-direct",
        "xdg",
        "cli",
        "state",
      );
      const bootstrapped = ensureStore(bootstrapRoot);
      expect(bootstrapped.kind).toBe("ready");
      const bootstrapFormat = readFramed(
        readFileSync(join(bootstrapRoot, "format")),
      );
      expect(bootstrapFormat.records[0]?.payload.journal).toBe(journals.two);
      expect(statSync(join(bootstrapRoot, "settled")).mode & 0o777).toBe(0o700);
      expect(readdirSync(join(bootstrapRoot, "staging"))).toEqual([]);

      for (let round = 0; round < firstCreationRounds; round += 1) {
        const nestedRoot = join(
          world.root,
          `round-${String(round)}`,
          "xdg",
          "cli",
          "state",
        );
        const first = world.start(apply(`shared-${String(round)}`, "a"), {
          ...production,
          SX_ROOT: nestedRoot,
        });
        const second = world.start(apply(`shared-${String(round)}`, "b"), {
          ...production,
          SX_ROOT: nestedRoot,
        });
        const results = await Promise.all([first.done, second.done]);
        let completedCount = 0;
        for (const result of results) {
          expect(result.signal).toBeNull();
          expect(result.stderr).toBe("");
          if (result.exit === 0) {
            expectCompleted(result);
            completedCount += 1;
          } else if (result.exit === 3) {
            expect(result.result.causeCode).toBe("DOMAIN_SX_LOCK_HELD");
          } else {
            expect(result.exit).toBe(75);
            expect(result.envelope.message).toBe(
              "Admission coordination was busy; nothing started.",
            );
          }
        }
        expect(completedCount).toBeGreaterThanOrEqual(1);

        const formatBytes = readFileSync(join(nestedRoot, "format"));
        const parsedFormat = readFramed(formatBytes);
        expect(parsedFormat.torn).toBe(false);
        expect(parsedFormat.corrupt).toBe(false);
        expect(parsedFormat.records.length).toBe(1);
        expect(parsedFormat.records[0]?.kind).toBe("format");
        expect(parsedFormat.records[0]?.payload.journal).toBe(journals.two);

        const settledStats = statSync(join(nestedRoot, "settled"));
        expect(settledStats.isDirectory()).toBe(true);
        expect(settledStats.mode & 0o777).toBe(0o700);

        const leakedFormatFiles = readdirSync(
          join(nestedRoot, "staging"),
        ).filter((name) => name.startsWith("format-"));
        expect(leakedFormatFiles).toEqual([]);

        const operations = [
          ...readOperations(nestedRoot),
          ...readOperations(nestedRoot, "settled"),
        ];
        expect(operations.length).toBe(completedCount);
        for (const operation of operations) {
          expect(operation.events.torn).toBe(false);
          expect(operation.events.corrupt).toBe(false);
          expect(
            operation.events.records.some(
              (record) => record.kind === "completion",
            ),
          ).toBe(true);
        }
      }
      expect(world.count("entry production")).toBe(firstCreationRounds * 2);
    } finally {
      world.dispose();
    }
  },
  sequentialTimeout(firstCreationRounds),
);

supportingTest(
  "AC-02: ensureStore, state.report, and state.history succeed when format is upgraded between openSync and recheckTargetIdentity",
  async () => {
    const world = makeWorld({});
    try {
      expectCompleted(await world.run(apply("seed"), production));
      const [seeded] = world.cases();
      if (!seeded) throw new Error("Expected seeded operation.");
      downgradeToVersionOne(world);

      const upgrader = world.start(apply("upgrader"), {
        SX_BARRIER: "upgrade-staged",
      });
      await upgrader.reached("upgrade-staged");

      const formatPath = join(world.root, "format");
      const racerTransaction = world.start(apply("racer"), {
        ...production,
        BUN_OPTIONS: `--preload ${raceMovePreload}`,
        SX_RACE_MOVE_TRIGGER: formatPath,
        SX_RACE_BARRIER: "ensure-format-open",
      });
      const racerReport = world.start(["pending", "--json"], {
        ...production,
        BUN_OPTIONS: `--preload ${raceMovePreload}`,
        SX_RACE_MOVE_TRIGGER: formatPath,
        SX_RACE_BARRIER: "report-format-open",
      });
      const racerHistory = world.start(["history", seeded.id, "--json"], {
        ...production,
        BUN_OPTIONS: `--preload ${raceMovePreload}`,
        SX_RACE_MOVE_TRIGGER: formatPath,
        SX_RACE_BARRIER: "history-format-open",
      });

      await Promise.all([
        racerTransaction.reached("ensure-format-open"),
        racerReport.reached("report-format-open"),
        racerHistory.reached("history-format-open"),
      ]);

      upgrader.release("upgrade-staged");
      expectCompleted(await upgrader.done);

      racerReport.release("report-format-open");
      racerHistory.release("history-format-open");
      const [reportResult, historyResult] = await Promise.all([
        racerReport.done,
        racerHistory.done,
      ]);
      racerTransaction.release("ensure-format-open");
      const racerResult = await racerTransaction.done;
      expectCompleted(racerResult);
      expect(reportResult.exit).toBe(0);
      expect(at(reportResult.result.raw, "data", "unfinished")).toEqual([]);
      expect(historyResult.exit).toBe(0);
      expect(at(historyResult.result.raw, "data", "status")).toBe("completed");
      expect(world.count("entry production")).toBe(4);
    } finally {
      world.dispose();
    }
  },
  sequentialTimeout(3),
);

supportingTest(
  "AC-02 L08.a post-open move: report and history handle changed-after-open when a case moves after openSync",
  async () => {
    const world = makeWorld({ qualification: "fixture" });
    try {
      await world.killAt(apply("a"), "effect");
      await world.killAt(apply("c"), "effect");
      const crashed = [...(await world.pendingIds())].sort();
      const [reported, read] = crashed;
      if (!reported || !read || crashed.length !== 2)
        throw new Error("Expected two crashed cases.");
      for (const id of crashed)
        expectCompleted(
          await world.run(closeArgs(id, await world.revision(id))),
        );

      const live = join(world.root, "operations");
      const settled = join(world.root, "settled");
      for (const id of crashed)
        if (existsSync(join(settled, id)))
          renameSync(join(settled, id), join(live, id));

      const revision = await world.revision(read);
      const afterOpenEnv = (from: string, to: string) => ({
        BUN_OPTIONS: `--preload ${raceMovePreload}`,
        SX_RACE_MOVE_TRIGGER: join(from, "closure"),
        SX_RACE_MOVE_FROM: from,
        SX_RACE_MOVE_TO: to,
        SX_RACE_MOVE_TIMING: "after-open",
      });

      const report = await world.run(["pending", "--json"], {
        ...production,
        ...afterOpenEnv(join(live, reported), join(settled, reported)),
      });
      expect(report.exit).toBe(0);
      expect(at(report.result.raw, "data", "unfinished")).toEqual([]);
      expect(existsSync(join(settled, reported))).toBe(true);

      const history = await world.run(["history", read, "--json"], {
        ...production,
        ...afterOpenEnv(join(live, read), join(settled, read)),
      });
      expect(history.exit).toBe(0);
      expect(at(history.result.raw, "data", "status")).toBe("closed");
      expect(at(history.result.raw, "data", "journal", "revision")).toBe(
        revision,
      );
      expect(existsSync(join(settled, read))).toBe(true);
      expect(world.count("entry production")).toBe(2);
    } finally {
      world.dispose();
    }
  },
  sequentialTimeout(10),
);

supportingTest(
  "AC-03: format reads never retry non-changed-after-open refusals, cap changed-after-open retries at 2, and ensureStore preserves refusal details",
  async () => {
    const world = makeWorld({});
    try {
      const initialized = ensureStore(world.root);
      expect(initialized.kind).toBe("ready");
      if (initialized.kind !== "ready")
        throw new Error("Expected ready store.");
      const baseStore = initialized.store;

      const nonRetryableReasons: readonly Exclude<
        StoreRefusalReason,
        "changed-after-open"
      >[] = [
        "parent-step",
        "outside-root",
        "symbolic-link",
        "linked-folder",
        "not-regular",
        "not-private",
        "root-changed",
      ];
      for (const reason of nonRetryableReasons) {
        const { wrapped, formatReadCount } = wrapFormatReads(baseStore, [
          reason,
        ]);
        expect(storeProblem(wrapped)).toBe("unreadable");
        expect(formatReadCount()).toBe(1);
      }

      const recoversOnFirstRetry = wrapFormatReads(baseStore, [
        "changed-after-open",
      ]);
      expect(storeProblem(recoversOnFirstRetry.wrapped)).toBeUndefined();
      expect(recoversOnFirstRetry.formatReadCount()).toBe(2);

      const recoversAtCap = wrapFormatReads(baseStore, [
        "changed-after-open",
        "changed-after-open",
      ]);
      expect(storeProblem(recoversAtCap.wrapped)).toBeUndefined();
      expect(recoversAtCap.formatReadCount()).toBe(3);

      const exhaustsRetries = wrapFormatReads(baseStore, [
        "changed-after-open",
        "changed-after-open",
        "changed-after-open",
      ]);
      expect(storeProblem(exhaustsRetries.wrapped)).toBe("unreadable");
      expect(exhaustsRetries.formatReadCount()).toBe(3);

      const outsideFormat = join(world.base, "outside-format");
      writeFileSync(outsideFormat, formatRecord(journals.two), { mode: 0o600 });
      rmSync(join(world.root, "format"));
      symlinkSync(outsideFormat, join(world.root, "format"));
      const symlinked = ensureStore(world.root);
      expect(symlinked.kind).toBe("unavailable");
      if (symlinked.kind === "unavailable") {
        expect(symlinked.reason).toBe("symbolic-link");
        expect(symlinked.detail).toContain("symbolic link");
      }
      expect(storeProblem(baseStore)).toBe("unreadable");

      const nonPrivateRoot = join(world.base, "non-private-root");
      const createdNonPrivate = ensureStore(nonPrivateRoot);
      expect(createdNonPrivate.kind).toBe("ready");
      chmodSync(nonPrivateRoot, 0o777);
      const refusedNonPrivate = ensureStore(nonPrivateRoot);
      expect(refusedNonPrivate.kind).toBe("unavailable");
      if (refusedNonPrivate.kind === "unavailable") {
        expect(refusedNonPrivate.reason).toBe("not-private");
        expect(refusedNonPrivate.detail).toContain("not a private folder");
      }
      chmodSync(nonPrivateRoot, 0o700);

      const swappedFile = join(world.root, "staging", "public-swap.txt");
      const swappedOutside = join(world.base, "public-swap-moved.txt");
      writeFileSync(swappedFile, "payload", { mode: 0o600 });
      const publicProbe = await spawnBounded(
        [
          process.execPath,
          "-e",
          `import { readRootedFile } from ${JSON.stringify(rootedFileModule)};
const root = process.argv[1] ?? "";
console.log(JSON.stringify(readRootedFile(root, "staging/public-swap.txt", 1024)));`,
          world.root,
        ],
        {
          boundMilliseconds: 10_000,
          env: {
            ...process.env,
            BUN_OPTIONS: `--preload ${swapPreload}`,
            SX_SWAP_MODE: "after-open",
            SX_SWAP_TRIGGER: swappedFile,
            SX_SWAP_OUTSIDE: swappedOutside,
          },
        },
      );
      expect(publicProbe.exit).toBe(0);
      expect(JSON.parse(publicProbe.stdout.trim())).toEqual({
        kind: "refused",
        path: "staging/public-swap.txt",
        reason: "outside-root",
        message:
          "staging/public-swap.txt changed between open and verification. Repair: retry once nothing is replacing the path.",
      });
    } finally {
      world.dispose();
    }
  },
  sequentialTimeout(0, 10_000),
);
