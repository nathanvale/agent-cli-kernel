import { expect } from "bun:test";
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { stateAddon } from "../../../kernel/src/addons/state/index.ts";
import {
  command,
  commonCauses,
  contractFor,
  emptyInput,
  runInProcess,
  station,
} from "../../../kernel/src/kernel/index.ts";
import type { CauseTable } from "../../../kernel/src/kernel/index.ts";
import { readRootedFile } from "../../../kernel/src/shared/rooted-file.ts";
import { spawnBounded } from "../kernel-repair/swarm-process.ts";
import {
  at,
  closeArgs,
  defaultChildBound,
  expectCompleted,
  formatRecord,
  journals,
  json,
  makeWorld,
  only,
  str,
  supportingTest,
} from "./harness.ts";
import type { Run, World } from "./harness.ts";

const specimen = join(import.meta.dir, "fixtures", "specimen.ts");
const swapPreload = join(import.meta.dir, "fixtures", "swap-folder-preload.ts");
const apply = (name: string) => ["apply", name, "--content", "v1", "--json"];
const boundedMilliseconds = 30_000;
const fifoLeaves = ["format", "intent", "events", "closure"] as const;
type FifoLeaf = (typeof fifoLeaves)[number];
const production = { SX_ENTRY: "production" } as const;
const emptyEffects = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

function sequentialTimeout(worldRuns: number, boundedRuns = 0): number {
  return (
    worldRuns * defaultChildBound + boundedRuns * boundedMilliseconds + 10_000
  );
}

async function within(
  body: (world: World) => Promise<void>,
  options: { readonly qualification?: "fixture" } = {
    qualification: "fixture",
  },
): Promise<void> {
  const world = makeWorld(options);
  try {
    await body(world);
  } finally {
    world.dispose();
  }
}

async function unresolvedCase(world: World): Promise<string> {
  await world.killAt(apply("a"), "effect");
  return only(world);
}

async function closedCase(world: World): Promise<string> {
  const id = await unresolvedCase(world);
  expectCompleted(await world.run(closeArgs(id, await world.revision(id))));
  return id;
}

function linkFolderOutside(
  world: World,
  folderPath: string,
  name: string,
): string {
  const outsideParent = join(world.base, "outside");
  mkdirSync(outsideParent, { recursive: true, mode: 0o700 });
  const outside = join(outsideParent, name);
  renameSync(folderPath, outside);
  symlinkSync(outside, folderPath);
  return outside;
}

function expectExactRefusal(
  run: Run,
  causeCode: string,
  message: string,
): void {
  expect(run.result.outcome).toBe("refused");
  expect(run.result.causeCode).toBe(causeCode);
  expect(run.envelope.message).toBe(message);
}

async function runBoundedSpecimen(
  world: World,
  argv: readonly string[],
  extra: Readonly<Record<string, string>> = {},
): Promise<{
  readonly exit: number;
  readonly outcome: string;
  readonly causeCode: string;
  readonly message: string;
}> {
  const run = await spawnBounded([process.execPath, specimen, ...argv], {
    env: world.env(extra),
    boundMilliseconds: boundedMilliseconds,
    processGroup: true,
  });
  const parsed: unknown = JSON.parse(run.stdout);
  const envelope = json(parsed);
  const result = at(envelope, "result");
  return {
    exit: run.exit,
    outcome: str(at(result, "outcome")),
    causeCode: str(at(result, "causeCode")),
    message: str(at(envelope, "message")),
  };
}

function leafPath(world: World, id: string, leaf: FifoLeaf): string {
  return leaf === "format"
    ? join(world.root, "format")
    : join(world.root, "operations", id, leaf);
}

async function makeFifo(path: string): Promise<void> {
  const made = await spawnBounded(["mkfifo", path], {
    boundMilliseconds: boundedMilliseconds,
  });
  expect(made.exit).toBe(0);
}

const inProcessCauses = {
  ...commonCauses,
  SCHEMA_SX_STATE_UNREADABLE: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "schema",
    exitCode: 4,
    retryable: false,
    guidance: "handoff",
  },
} as const satisfies CauseTable;

const inProcessStationWords = {
  retryDelayPolicy: { kind: "none" },
  reachability: "required",
  unreachableRationale: null,
} as const;

async function runInProcessState(
  root: string,
  argv: readonly string[],
): Promise<{
  readonly outcome: string;
  readonly causeCode: string;
  readonly message: string;
}> {
  const state = stateAddon({ root, report: "pending" });
  const pending = command({
    identity: "sx.pending",
    route: ["pending"],
    summary: "Report unresolved cases",
    input: emptyInput,
    capabilities: {},
    stations: [
      station(inProcessCauses, {
        ...inProcessStationWords,
        commandIdentity: "sx.pending" as const,
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "The journal was read completely.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "sx.pending:read",
      }),
      station(inProcessCauses, {
        ...inProcessStationWords,
        commandIdentity: "sx.pending" as const,
        causeCode: "SCHEMA_SX_STATE_UNREADABLE",
        trigger: "The journal is missing, unreadable or corrupt.",
        repairAction: "Inspect the journal.",
        guidance: {
          handoff: {
            owner: "operator",
            reason: "Unfinished work cannot be established.",
            inspect: [{ kind: "instruction", text: "Inspect the journal." }],
          },
        },
        independentObservable: "sx.pending:unreadable",
      }),
    ],
    run(_input, context) {
      const report = state.report();
      return report.ok
        ? context.result(
            { commandIdentity: "sx.pending", causeCode: "SUCCESS_UNCHANGED" },
            {
              message: "Unresolved cases listed.",
              data: {
                unfinished: report.unfinished.map((entry) => ({
                  ...entry,
                  effects: [...entry.effects],
                })),
              },
              effects: emptyEffects,
            },
          )
        : context.result(
            {
              commandIdentity: "sx.pending",
              causeCode: "SCHEMA_SX_STATE_UNREADABLE",
            },
            {
              message: `The journal is ${report.reason}.`,
              data: null,
              effects: emptyEffects,
            },
          );
    },
  });
  const contract = contractFor({
    cli: "sx-in-process",
    installedAddons: ["state"],
    causes: inProcessCauses,
    commands: [pending],
    state: state.descriptor,
  });
  const entry = runInProcess(contract, {
    emergencyRecord: state.emergencyRecord,
  });
  const run = await entry(argv);
  if (run.kind !== "envelope")
    throw new Error(`Expected envelope result, got ${run.kind}.`);
  return {
    outcome: run.envelope.result.outcome,
    causeCode: run.envelope.result.causeCode,
    message: run.envelope.message,
  };
}

supportingTest(
  "journal ownership: a linked case folder is refused on pending, history, apply, and close, and writes no closure outside the journal root",
  () =>
    within(async (world) => {
      const id = await unresolvedCase(world);
      const revision = await world.revision(id);
      const outside = linkFolderOutside(
        world,
        join(world.root, "operations", id),
        id,
      );
      expectExactRefusal(
        await world.run(["pending", "--json"]),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      expectExactRefusal(
        await world.history(id),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      expectExactRefusal(
        await world.run(apply("b")),
        "DOMAIN_SX_UNAVAILABLE",
        "State unavailable: store-corrupt.",
      );
      expectExactRefusal(
        await world.run(closeArgs(id, revision)),
        "DOMAIN_SX_UNAVAILABLE",
        "State unavailable: store-corrupt.",
      );
      expectExactRefusal(
        await world.run(["pending", "--json"], production),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      const inProcess = await runInProcessState(world.root, ["pending"]);
      expect(inProcess).toEqual({
        outcome: "refused",
        causeCode: "SCHEMA_SX_STATE_UNREADABLE",
        message: "The journal is corrupt.",
      });
      expect(existsSync(join(outside, "closure"))).toBe(false);
      expect(world.noteLedger("b")).toBe(0);
    }),
  sequentialTimeout(7),
);

supportingTest(
  "journal ownership: a linked case folder under settled/ is refused on history",
  () =>
    within(async (world) => {
      const id = await closedCase(world);
      const live = join(world.root, "operations", id);
      const settled = join(world.root, "settled", id);
      if (existsSync(live)) renameSync(live, settled);
      linkFolderOutside(world, settled, `settled-${id}`);
      expectExactRefusal(
        await world.history(id),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      expectExactRefusal(
        await world.run(["history", id, "--json"], production),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
    }),
  sequentialTimeout(5),
);

supportingTest(
  "journal ownership: a non-private case folder is refused on pending, history, and apply",
  () =>
    within(async (world) => {
      const id = await unresolvedCase(world);
      chmodSync(join(world.root, "operations", id), 0o775);
      expectExactRefusal(
        await world.run(["pending", "--json"]),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      expectExactRefusal(
        await world.history(id),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      expectExactRefusal(
        await world.run(apply("b")),
        "DOMAIN_SX_UNAVAILABLE",
        "State unavailable: store-corrupt.",
      );
      expect(world.noteLedger("b")).toBe(0);
    }),
  sequentialTimeout(5),
);

for (const leaf of fifoLeaves) {
  supportingTest(
    `journal ownership: a FIFO at ${leaf} is refused without blocking through fixture.ts and index.ts`,
    () =>
      within(async (world) => {
        const id = await closedCase(world);
        const path = leafPath(world, id, leaf);
        rmSync(path, { force: true });
        await makeFifo(path);
        const pending = await runBoundedSpecimen(world, ["pending", "--json"]);
        expect(pending.outcome).toBe("refused");
        expect(pending.causeCode).toBe("SCHEMA_SX_STATE_UNREADABLE");
        expect(pending.message).toBe("The journal is unreadable.");
        const prodPending = await runBoundedSpecimen(
          world,
          ["pending", "--json"],
          production,
        );
        expect(prodPending.outcome).toBe("refused");
        expect(prodPending.causeCode).toBe("SCHEMA_SX_STATE_UNREADABLE");
        expect(prodPending.message).toBe("The journal is unreadable.");
        const history = await runBoundedSpecimen(
          world,
          ["history", id, "--json"],
          production,
        );
        expect(history.outcome).toBe("refused");
        expect(history.causeCode).toBe("SCHEMA_SX_STATE_UNREADABLE");
        expect(history.message).toBe("The journal is unreadable.");
        const admitted = await runBoundedSpecimen(
          world,
          apply("b"),
          production,
        );
        expect(admitted.outcome).toBe("refused");
        expect(admitted.causeCode).toBe("DOMAIN_SX_UNAVAILABLE");
        expect(admitted.message).toBe(
          leaf === "format"
            ? "State unavailable: store."
            : "State unavailable: store-unreadable.",
        );
        expect(world.noteLedger("b")).toBe(0);
      }),
    sequentialTimeout(3, 5),
  );
}

supportingTest(
  "journal ownership: a stray non-directory entry in operations/ is skipped and the journal stays usable",
  () =>
    within(async (world) => {
      expectCompleted(await world.run(apply("a")));
      writeFileSync(join(world.root, "operations", ".DS_Store"), "finder");
      writeFileSync(join(world.root, "operations", "README.tmp"), "stray");
      const pending = await world.run(["pending", "--json"], production);
      expect(pending.exit).toBe(0);
      expect(at(pending.result.raw, "data", "unfinished")).toEqual([]);
      expectCompleted(await world.run(apply("b"), production));
      expect(world.noteLedger("b")).toBe(1);
    }),
  sequentialTimeout(4),
);

supportingTest(
  "journal ownership: a misnamed folder in operations/ is refused and the refusal names it",
  () =>
    within(async (world) => {
      expectCompleted(await world.run(apply("a")));
      mkdirSync(join(world.root, "operations", "stray-folder"), {
        mode: 0o700,
      });
      const pending = await world.run(["pending", "--json"], production);
      expect(pending.result.outcome).toBe("refused");
      expect(pending.result.causeCode).toBe("SCHEMA_SX_STATE_UNREADABLE");
      expect(pending.envelope.message).toContain("stray-folder");
      const admitted = await world.run(apply("b"), production);
      expect(admitted.result.outcome).toBe("refused");
      expect(admitted.result.causeCode).toBe("DOMAIN_SX_UNAVAILABLE");
      expect(world.noteLedger("b")).toBe(0);
    }),
  sequentialTimeout(4),
);

supportingTest(
  "journal ownership: an unresolved case is never skipped alongside a stray entry",
  () =>
    within(async (world) => {
      const id = await unresolvedCase(world);
      writeFileSync(join(world.root, "operations", ".DS_Store"), "finder");
      expect(await world.pendingIds()).toEqual([id]);
      const blocked = await world.run(apply("a"), production);
      expect(blocked.result.outcome).toBe("refused");
      expect(blocked.result.causeCode).toBe("DOMAIN_SX_UNRESOLVED");
      expect(world.noteLedger("a")).toBe(1);
    }),
  sequentialTimeout(4),
);

supportingTest(
  "journal ownership: post-open recheck refuses a case folder swapped for a link between check and open on read",
  () =>
    within(async (world) => {
      const id = await closedCase(world);
      const caseFolder = join(world.root, "operations", id);
      const outside = join(world.base, "outside", `swap-${id}`);
      mkdirSync(join(world.base, "outside"), { recursive: true, mode: 0o700 });
      const pending = await runBoundedSpecimen(world, ["pending", "--json"], {
        ...production,
        BUN_OPTIONS: `--preload ${swapPreload}`,
        SX_SWAP_MODE: "before-open",
        SX_SWAP_TRIGGER: join(caseFolder, "intent"),
        SX_SWAP_FOLDER: caseFolder,
        SX_SWAP_OUTSIDE: outside,
      });
      expect(pending.outcome).toBe("refused");
      expect(pending.causeCode).toBe("SCHEMA_SX_STATE_UNREADABLE");
      expect(pending.message).toBe("The journal is unreadable.");
    }),
  sequentialTimeout(3, 2),
);

supportingTest(
  "journal ownership: post-open recheck refuses a journal file whose inode changes after open on read",
  () =>
    within(async (world) => {
      const id = await closedCase(world);
      const intentPath = join(world.root, "operations", id, "intent");
      const outside = join(world.base, "outside", `inode-${id}`);
      mkdirSync(join(world.base, "outside"), { recursive: true, mode: 0o700 });
      const pending = await runBoundedSpecimen(world, ["pending", "--json"], {
        ...production,
        BUN_OPTIONS: `--preload ${swapPreload}`,
        SX_SWAP_MODE: "after-open",
        SX_SWAP_TRIGGER: intentPath,
        SX_SWAP_OUTSIDE: outside,
      });
      expect(pending.outcome).toBe("refused");
      expect(pending.causeCode).toBe("SCHEMA_SX_STATE_UNREADABLE");
      expect(pending.message).toBe("The journal is unreadable.");
    }),
  sequentialTimeout(3, 2),
);

supportingTest(
  "journal ownership: closed case swapped after closure opens to an empty external folder or dangling link is refused, never read as unresolved",
  () =>
    within(async (world) => {
      for (const mode of [
        "after-open-empty-link",
        "after-open-dangling-link",
      ] as const) {
        const sub = makeWorld({ qualification: "fixture" });
        try {
          const id = await closedCase(sub);
          const caseFolder = join(sub.root, "operations", id);
          const outside = join(sub.base, "outside", `${mode}-${id}`);
          const swapEnv = {
            ...production,
            BUN_OPTIONS: `--preload ${swapPreload}`,
            SX_SWAP_MODE: mode,
            SX_SWAP_TRIGGER: join(caseFolder, "closure"),
            SX_SWAP_FOLDER: caseFolder,
            SX_SWAP_OUTSIDE: outside,
          };
          const pending = await runBoundedSpecimen(
            sub,
            ["pending", "--json"],
            swapEnv,
          );
          expect(pending.outcome).toBe("refused");
          expect(pending.causeCode).toBe("SCHEMA_SX_STATE_UNREADABLE");
          expect(pending.message).toBe("The journal is unreadable.");
          expect(lstatSync(caseFolder).isSymbolicLink()).toBe(true);
        } finally {
          sub.dispose();
        }
      }
      const id = await closedCase(world);
      const caseFolder = join(world.root, "operations", id);
      const outside = join(world.base, "outside", `history-empty-${id}`);
      const history = await runBoundedSpecimen(
        world,
        ["history", id, "--json"],
        {
          ...production,
          BUN_OPTIONS: `--preload ${swapPreload}`,
          SX_SWAP_MODE: "after-open-empty-link",
          SX_SWAP_TRIGGER: join(caseFolder, "closure"),
          SX_SWAP_FOLDER: caseFolder,
          SX_SWAP_OUTSIDE: outside,
        },
      );
      expect(history.outcome).toBe("refused");
      expect(history.causeCode).toBe("SCHEMA_SX_STATE_UNREADABLE");
      expect(history.message).toBe("The journal is unreadable.");
    }),
  sequentialTimeout(9, 3),
);

supportingTest(
  "journal ownership: linked operations/ is refused on pending, history, and apply, including when operations/ is empty and settled/<id> exists",
  () =>
    within(async (world) => {
      const id = await closedCase(world);
      const live = join(world.root, "operations", id);
      const settled = join(world.root, "settled", id);
      if (existsSync(live)) renameSync(live, settled);
      linkFolderOutside(world, join(world.root, "operations"), "operations");
      expectExactRefusal(
        await world.run(["pending", "--json"], production),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      expectExactRefusal(
        await world.run(["history", id, "--json"], production),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      expectExactRefusal(
        await world.run(apply("b"), production),
        "DOMAIN_SX_UNAVAILABLE",
        "State unavailable: store.",
      );
      expect(world.noteLedger("b")).toBe(0);
    }),
  sequentialTimeout(6),
);

supportingTest(
  "journal ownership: linked or non-private settled/ is refused in both journal versions",
  () =>
    within(async (world) => {
      expectCompleted(await world.run(apply("a")));
      const settled = join(world.root, "settled");
      linkFolderOutside(world, settled, "settled-v2");
      expectExactRefusal(
        await world.run(["pending", "--json"], production),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      writeFileSync(join(world.root, "format"), formatRecord(journals.one));
      expectExactRefusal(
        await world.run(["pending", "--json"], production),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      rmSync(settled);
      mkdirSync(settled, { mode: 0o775 });
      chmodSync(settled, 0o775);
      expectExactRefusal(
        await world.run(apply("b"), production),
        "DOMAIN_SX_UNAVAILABLE",
        "State unavailable: store-upgrade.",
      );
      writeFileSync(join(world.root, "format"), formatRecord(journals.two));
      expectExactRefusal(
        await world.run(["pending", "--json"], production),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
    }),
  sequentialTimeout(5),
);

supportingTest(
  "journal ownership: linked or group-writable root and trailing-slash linked root are refused before opening format",
  () =>
    within(async (world) => {
      expectCompleted(await world.run(apply("a")));
      const outside = linkFolderOutside(world, world.root, "linked-root");
      expectExactRefusal(
        await world.run(["pending", "--json"], production),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      expectExactRefusal(
        await world.run(["pending", "--json"], {
          ...production,
          SX_ROOT: `${world.root}/`,
        }),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      expectExactRefusal(
        await world.run(apply("b"), {
          ...production,
          SX_ROOT: `${world.root}/`,
        }),
        "DOMAIN_SX_UNAVAILABLE",
        "State unavailable: store.",
      );
      rmSync(world.root);
      renameSync(outside, world.root);
      chmodSync(world.root, 0o775);
      expectExactRefusal(
        await world.run(["pending", "--json"], production),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      expect(world.noteLedger("b")).toBe(0);
    }),
  sequentialTimeout(6),
);

supportingTest(
  "journal ownership: coordination/ swapped before lock creation refuses through index.ts with zero lock files created outside root",
  () =>
    within(async (world) => {
      expectCompleted(await world.run(apply("a"), production));
      const coord = join(world.root, "coordination");
      const beforeFiles = new Set(readdirSync(coord));
      const outsideCoord = join(world.base, "outside", "coord-swapped");
      mkdirSync(join(world.base, "outside"), { recursive: true, mode: 0o700 });
      const done = await runBoundedSpecimen(world, apply("b"), {
        ...production,
        BUN_OPTIONS: `--preload ${swapPreload}`,
        SX_SWAP_MODE: "after-open-folder",
        SX_SWAP_TRIGGER: join(world.root, "format"),
        SX_SWAP_FOLDER: coord,
        SX_SWAP_OUTSIDE: outsideCoord,
      });
      expect(done.outcome).toBe("refused");
      expect(done.causeCode).toBe("DOMAIN_SX_UNAVAILABLE");
      expect(done.message).toBe(
        "State unavailable: coordination-failed (admission.lock: linked-folder).",
      );
      const afterFiles = readdirSync(outsideCoord);
      expect(afterFiles.filter((name) => !beforeFiles.has(name))).toEqual([]);
      expect(world.noteLedger("b")).toBe(0);
    }),
  sequentialTimeout(3, 2),
);

supportingTest(
  "journal ownership: operations/ or staging/ swapped across staged pause refuses without moving or deleting outside root",
  () =>
    within(async (world) => {
      expectCompleted(await world.run(apply("a"), production));
      const opsOutside = join(world.base, "outside", "ops-after-stage");
      mkdirSync(join(world.base, "outside"), { recursive: true, mode: 0o700 });
      const opsRun = await runBoundedSpecimen(world, apply("b"), {
        ...production,
        BUN_OPTIONS: `--preload ${swapPreload}`,
        SX_SWAP_MODE: "after-stage",
        SX_SWAP_TRIGGER: join(world.root, "staging"),
        SX_SWAP_FOLDER: join(world.root, "operations"),
        SX_SWAP_OUTSIDE: opsOutside,
      });
      expect(opsRun.outcome).toBe("refused");
      expect(opsRun.causeCode).toBe("DOMAIN_SX_UNAVAILABLE");
      expect(world.noteLedger("b")).toBe(0);
      rmSync(join(world.root, "operations"));
      renameSync(opsOutside, join(world.root, "operations"));

      const stagingOutside = join(world.base, "outside", "staging-after-stage");
      const stagingRun = await runBoundedSpecimen(world, apply("b"), {
        ...production,
        BUN_OPTIONS: `--preload ${swapPreload}`,
        SX_SWAP_MODE: "after-stage",
        SX_SWAP_TRIGGER: join(world.root, "staging"),
        SX_SWAP_FOLDER: join(world.root, "staging"),
        SX_SWAP_OUTSIDE: stagingOutside,
      });
      expect(stagingRun.outcome).toBe("refused");
      expect(stagingRun.causeCode).toBe("DOMAIN_SX_UNAVAILABLE");
      expect(readdirSync(stagingOutside).length).toBeGreaterThan(0);
      expect(world.noteLedger("b")).toBe(0);
      rmSync(join(world.root, "staging"));
      renameSync(stagingOutside, join(world.root, "staging"));

      const symlinkOpOutside = join(world.base, "outside", "symlink-op-staged");
      const symlinkOpRun = await runBoundedSpecimen(world, apply("b"), {
        ...production,
        BUN_OPTIONS: `--preload ${swapPreload}`,
        SX_SWAP_MODE: "after-stage-symlink-op",
        SX_SWAP_TRIGGER: join(world.root, "staging"),
        SX_SWAP_OUTSIDE: symlinkOpOutside,
      });
      expect(symlinkOpRun.outcome).toBe("refused");
      expect(symlinkOpRun.causeCode).toBe("DOMAIN_SX_UNAVAILABLE");
      expect(world.noteLedger("b")).toBe(0);
      for (const name of readdirSync(join(world.root, "operations")))
        expect(
          lstatSync(join(world.root, "operations", name)).isSymbolicLink(),
        ).toBe(false);
    }),
  sequentialTimeout(3, 4),
);

supportingTest(
  "journal ownership: staging/ swapped across closure-staged refuses without linking from or deleting outside root",
  () =>
    within(async (world) => {
      const id = await unresolvedCase(world);
      const revision = await world.revision(id);
      const held = world.start(closeArgs(id, revision), {
        SX_BARRIER: "closure-staged",
      });
      await held.reached("closure-staged");
      const outside = linkFolderOutside(
        world,
        join(world.root, "staging"),
        "staging-closure",
      );
      const stagedFiles = readdirSync(outside);
      expect(stagedFiles.length).toBeGreaterThan(0);
      held.release("closure-staged");
      const done = await held.done;
      expect(done.result.outcome).toBe("failed");
      expect(readdirSync(outside)).toEqual(stagedFiles);
      expect(existsSync(join(world.root, "operations", id, "closure"))).toBe(
        false,
      );
    }),
  sequentialTimeout(4),
);

supportingTest(
  "journal ownership: staging/ swapped across upgrade-staged refuses without overwriting format or deleting outside root",
  () =>
    within(async (world) => {
      expectCompleted(await world.run(apply("a")));
      const v1 = formatRecord(journals.one);
      writeFileSync(join(world.root, "format"), v1);
      rmSync(join(world.root, "settled"), { recursive: true, force: true });
      const held = world.start(apply("b"), { SX_BARRIER: "upgrade-staged" });
      await held.reached("upgrade-staged");
      const outside = linkFolderOutside(
        world,
        join(world.root, "staging"),
        "staging-upgrade",
      );
      const stagedFiles = readdirSync(outside);
      expect(stagedFiles.length).toBeGreaterThan(0);
      held.release("upgrade-staged");
      const done = await held.done;
      expectExactRefusal(
        done,
        "DOMAIN_SX_UNAVAILABLE",
        "State unavailable: store-upgrade.",
      );
      expect(readFileSync(join(world.root, "format"), "utf8")).toBe(v1);
      expect(readdirSync(outside)).toEqual(stagedFiles);
      expect(world.noteLedger("b")).toBe(0);
    }),
  sequentialTimeout(4),
);

supportingTest(
  "journal ownership: state root replaced mid-command is refused through index.ts",
  () =>
    within(async (world) => {
      const id = await closedCase(world);
      const outside = join(world.base, "outside", "swapped-root");
      mkdirSync(join(world.base, "outside"), { recursive: true, mode: 0o700 });
      const pending = await runBoundedSpecimen(world, ["pending", "--json"], {
        ...production,
        BUN_OPTIONS: `--preload ${swapPreload}`,
        SX_SWAP_MODE: "after-open-root-swap",
        SX_SWAP_TRIGGER: join(world.root, "operations", id, "intent"),
        SX_SWAP_FOLDER: world.root,
        SX_SWAP_OUTSIDE: outside,
      });
      expect(pending.outcome).toBe("refused");
      expect(pending.causeCode).toBe("SCHEMA_SX_STATE_UNREADABLE");
      expect(pending.message).toBe("The journal is unreadable.");
    }),
  sequentialTimeout(3, 2),
);

supportingTest(
  "journal ownership: journal reads agree with readRootedFile on linked folders, linked leaves, and FIFOs",
  () =>
    within(async (world) => {
      const id = await closedCase(world);
      const intentRel = join("operations", id, "intent");
      const intentFull = join(world.root, intentRel);
      const okRead = readRootedFile(world.root, intentRel, 65_536);
      expect(okRead.kind).toBe("read");

      const outside = linkFolderOutside(
        world,
        join(world.root, "operations", id),
        `parity-${id}`,
      );
      const linkedFolderRead = readRootedFile(world.root, intentRel, 65_536);
      expect(linkedFolderRead.kind).toBe("refused");
      if (linkedFolderRead.kind === "refused")
        expect(linkedFolderRead.reason).toBe("linked-folder");
      expectExactRefusal(
        await world.run(["pending", "--json"], production),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is corrupt.",
      );
      rmSync(join(world.root, "operations", id));
      renameSync(outside, join(world.root, "operations", id));

      const outsideLeaf = join(world.base, "outside", `leaf-${id}`);
      renameSync(intentFull, outsideLeaf);
      symlinkSync(outsideLeaf, intentFull);
      const linkedLeafRead = readRootedFile(world.root, intentRel, 65_536);
      expect(linkedLeafRead.kind).toBe("refused");
      if (linkedLeafRead.kind === "refused")
        expect(linkedLeafRead.reason).toBe("symbolic-link");
      expectExactRefusal(
        await world.run(["pending", "--json"], production),
        "SCHEMA_SX_STATE_UNREADABLE",
        "The journal is unreadable.",
      );
      rmSync(intentFull);
      await makeFifo(intentFull);
      const fifoRead = readRootedFile(world.root, intentRel, 65_536);
      expect(fifoRead.kind).toBe("refused");
      if (fifoRead.kind === "refused")
        expect(fifoRead.reason).toBe("not-regular");
      const fifoPending = await runBoundedSpecimen(
        world,
        ["pending", "--json"],
        production,
      );
      expect(fifoPending.outcome).toBe("refused");
      expect(fifoPending.causeCode).toBe("SCHEMA_SX_STATE_UNREADABLE");
    }),
  sequentialTimeout(5, 2),
);
