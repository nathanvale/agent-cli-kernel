import { expect } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  rmSync,
  statfsSync,
} from "node:fs";
import { join } from "node:path";
import { resolveCoordination } from "../../../kernel/src/addons/state/coordination.ts";
import { encodeRecord } from "../../../kernel/src/addons/state/framing.ts";
import {
  appendDelegateStart,
  storePaths,
  unflaggedWriteGate,
} from "../../../kernel/src/addons/state/store.ts";
import {
  at,
  caseTest,
  closeArgs,
  expectCompleted,
  expectRefusedUnchanged,
  makeWorld,
  only,
  openTestStore,
  str,
  supportingTest,
} from "./harness.ts";
import type { Run, World } from "./harness.ts";

const production = { SX_ENTRY: "production" } as const;

function applyArgs(name: string, path: string, ...extra: string[]): string[] {
  return ["apply", name, "--content", "v1", "--path", path, ...extra, "--json"];
}

function scopeEnv(
  resources: readonly Readonly<Record<string, unknown>>[],
  extra: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
  return {
    ...production,
    SX_SCOPE_RESOURCES: JSON.stringify(resources),
    ...extra,
  };
}

function operationDir(world: World, id: string): string {
  const settled = join(world.root, "settled", id);
  return existsSync(settled) ? settled : join(world.root, "operations", id);
}

function closureExists(world: World, id: string): boolean {
  return existsSync(join(operationDir(world, id), "closure"));
}

function hasKey(value: unknown, key: string): boolean {
  return (
    typeof value === "object" && value !== null && Object.hasOwn(value, key)
  );
}

async function within(
  body: (world: World) => Promise<void>,
  options: { readonly qualification?: "fixture" } = {},
): Promise<void> {
  const world = makeWorld(options);
  try {
    await body(world);
  } finally {
    world.dispose();
  }
}

function normaliseCloseReply(
  run: Run,
  operationId: string,
): Readonly<Record<string, unknown>> {
  const replaceIds = (text: string): string =>
    text
      .replaceAll(operationId, "<op>")
      .replaceAll(/op-[0-9a-f]{32}/g, "<op>")
      .replaceAll(/run-[0-9a-f-]+/g, "<run>")
      .replaceAll(/c3-state-[A-Za-z0-9_-]+/g, "<state-dir>");
  return {
    exit: run.exit,
    stderr: run.stderr,
    causeCode: run.result.causeCode,
    outcome: run.result.outcome,
    transactionState: run.result.transactionState,
    message:
      typeof run.envelope.message === "string"
        ? replaceIds(run.envelope.message)
        : run.envelope.message,
  };
}

async function todaysOutcomeUnknownAnswer(
  extra: Readonly<Record<string, string>> = production,
): Promise<Readonly<Record<string, unknown>>> {
  let baseline: Readonly<Record<string, unknown>> | undefined;
  await within(async (world) => {
    const file = world.note("baseline");
    await world.killAt(applyArgs("baseline", file), "effect", extra);
    const id = only(world);
    const revision = await world.revision(id);
    const refused = await world.run(
      closeArgs(id, revision, "outcome-unknown", "c-base"),
      extra,
    );
    baseline = normaliseCloseReply(refused, id);
  });
  if (!baseline) throw new Error("Expected baseline answer.");
  return baseline;
}

caseTest("K12.a-missing-root-closes", async () => {
  await within(async (world) => {
    const targetDir = join(world.world, "target-root");
    mkdirSync(targetDir, { recursive: true });
    const noteFile = join(targetDir, "note.txt");
    await world.killAt(
      applyArgs("root-case", noteFile),
      "effect",
      scopeEnv([
        { resource: "root:target", path: targetDir, filesystemRoot: true },
      ]),
    );
    const id = only(world);
    const dir = operationDir(world, id);
    const intentBefore = readFileSync(join(dir, "intent"));
    const eventsBefore = readFileSync(join(dir, "events"));
    const revisionBefore = await world.revision(id);

    rmSync(targetDir, { recursive: true, force: true });
    expect(existsSync(targetDir)).toBe(false);

    const closed = await world.run(
      closeArgs(id, revisionBefore, "outcome-unknown", "c-missing"),
      production,
    );
    expectCompleted(closed);
    expect(at(closed.result.raw, "data", "disposition")).toBe(
      "outcome-unknown",
    );
    expect(await world.pendingIds()).toEqual([]);

    const afterDir = operationDir(world, id);
    expect(readFileSync(join(afterDir, "intent"))).toEqual(intentBefore);
    expect(readFileSync(join(afterDir, "events"))).toEqual(eventsBefore);
    expect(await world.revision(id)).toBe(revisionBefore);
    expect(closureExists(world, id)).toBe(true);
  });
});

caseTest("K12.b-present-root-refuses", async () => {
  const baseline = await todaysOutcomeUnknownAnswer();
  await within(async (world) => {
    const targetDir = join(world.world, "present-root");
    mkdirSync(targetDir, { recursive: true });
    const noteFile = join(targetDir, "note.txt");
    await world.killAt(
      applyArgs("present-case", noteFile),
      "effect",
      scopeEnv([
        { resource: "root:present", path: targetDir, filesystemRoot: true },
      ]),
    );
    const id = only(world);
    const revision = await world.revision(id);
    const refused = await world.run(
      closeArgs(id, revision, "outcome-unknown", "c-present"),
      production,
    );
    expectRefusedUnchanged(refused, "DOMAIN_SX_UNAVAILABLE");
    expect(normaliseCloseReply(refused, id)).toEqual(baseline);
    expect(closureExists(world, id)).toBe(false);
    expect(await world.pendingIds()).toEqual([id]);
  });
});

caseTest("K12.c-unmarked-key-refuses", async () => {
  const baseline = await todaysOutcomeUnknownAnswer();
  await within(async (world) => {
    const targetDir = join(world.world, "unmarked-root");
    mkdirSync(targetDir, { recursive: true });
    const noteFile = world.note("unmarked");
    await world.killAt(
      applyArgs("unmarked-case", noteFile),
      "effect",
      scopeEnv([{ resource: "root:unmarked", key: targetDir }]),
    );
    const id = only(world);
    const revision = await world.revision(id);
    rmSync(targetDir, { recursive: true, force: true });
    expect(existsSync(targetDir)).toBe(false);

    const refused = await world.run(
      closeArgs(id, revision, "outcome-unknown", "c-unmarked"),
      production,
    );
    expectRefusedUnchanged(refused, "DOMAIN_SX_UNAVAILABLE");
    expect(normaliseCloseReply(refused, id)).toEqual(baseline);
    expect(closureExists(world, id)).toBe(false);
  });
});

caseTest("K12.d-owner-may-act-refuses", async () => {
  const baseline = await todaysOutcomeUnknownAnswer();

  await within(async (world) => {
    const targetDir = join(world.world, "leased-root");
    mkdirSync(targetDir, { recursive: true });
    await world.killAt(
      applyArgs("leased-case", join(targetDir, "note.txt")),
      "effect",
      scopeEnv([
        { resource: "root:leased", key: targetDir, filesystemRoot: true },
      ]),
    );
    const id = only(world);
    const revision = await world.revision(id);
    rmSync(targetDir, { recursive: true, force: true });

    const route = resolveCoordination();
    if (!route.available) throw new Error("Coordination expected.");
    const attempt = route.tryLock(
      openTestStore(world.root),
      storePaths.operationFile(id, "owner.lease"),
      false,
    );
    if (attempt.kind !== "held")
      throw new Error(`Expected held owner.lease, got ${attempt.kind}.`);
    try {
      const refused = await world.run(
        closeArgs(id, revision, "outcome-unknown", "c-live"),
        production,
      );
      expectRefusedUnchanged(refused, "DOMAIN_SX_CLOSE_OWNER_LIVE");
      expect(closureExists(world, id)).toBe(false);
    } finally {
      attempt.release();
    }
  });

  await within(async (world) => {
    const targetDir = join(world.world, "torn-root");
    mkdirSync(targetDir, { recursive: true });
    await world.killAt(
      applyArgs("torn-case", join(targetDir, "note.txt")),
      "effect",
      scopeEnv([
        { resource: "root:torn", key: targetDir, filesystemRoot: true },
      ]),
    );
    const id = only(world);
    const hidden = encodeRecord("delegate-admitted", { effect: "note.write" });
    appendFileSync(
      join(world.root, "operations", id, "events"),
      Buffer.concat([Buffer.from("C3S1 effect-started "), Buffer.from(hidden)]),
    );
    const revision = await world.revision(id);
    rmSync(targetDir, { recursive: true, force: true });

    const refused = await world.run(
      closeArgs(id, revision, "outcome-unknown", "c-torn"),
      production,
    );
    expectRefusedUnchanged(refused, "DOMAIN_SX_UNAVAILABLE");
    expect([
      baseline,
      { ...baseline, message: "State unavailable: journal-torn." },
    ]).toContainEqual(normaliseCloseReply(refused, id));
    expect(closureExists(world, id)).toBe(false);
  });

  await within(async (world) => {
    const targetDir = join(world.world, "delegate-root");
    mkdirSync(targetDir, { recursive: true });
    await world.killAt(
      applyArgs("delegate-case", join(targetDir, "note.txt")),
      "effect",
      scopeEnv(
        [{ resource: "root:delegate", key: targetDir, filesystemRoot: true }],
        { SX_FAULT: "admit-delegate" },
      ),
    );
    const id = only(world);
    const revision = await world.revision(id);
    rmSync(targetDir, { recursive: true, force: true });

    const refused = await world.run(
      closeArgs(id, revision, "outcome-unknown", "c-delegate-same"),
      production,
    );
    expectRefusedUnchanged(refused, "DOMAIN_SX_UNAVAILABLE");
    expect([
      baseline,
      { ...baseline, message: "State unavailable: delegate-recorded." },
    ]).toContainEqual(normaliseCloseReply(refused, id));
    expect(closureExists(world, id)).toBe(false);
  });

  await within(async (world) => {
    const targetDir = join(world.world, "delegate-noboot-root");
    mkdirSync(targetDir, { recursive: true });
    await world.killAt(
      applyArgs("delegate-noboot", join(targetDir, "note.txt")),
      "effect",
      scopeEnv([
        { resource: "root:noboot", key: targetDir, filesystemRoot: true },
      ]),
    );
    const id = only(world);
    appendDelegateStart(
      unflaggedWriteGate(),
      openTestStore(world.root),
      storePaths.operationFile(id, "events"),
      "note.write",
      undefined,
    );
    const revision = await world.revision(id);
    rmSync(targetDir, { recursive: true, force: true });

    const refused = await world.run(
      closeArgs(id, revision, "outcome-unknown", "c-delegate-noboot"),
      production,
    );
    expectRefusedUnchanged(refused, "DOMAIN_SX_UNAVAILABLE");
    expect([
      baseline,
      { ...baseline, message: "State unavailable: delegate-recorded." },
    ]).toContainEqual(normaliseCloseReply(refused, id));
    expect(closureExists(world, id)).toBe(false);
  });
});

caseTest("K12.e-closure-record-fields", async () => {
  await within(async (world) => {
    const firstDir = join(world.world, "root-first");
    const secondDir = join(world.world, "root-second");
    mkdirSync(firstDir, { recursive: true });
    mkdirSync(secondDir, { recursive: true });
    await world.killAt(
      applyArgs("fields-case", join(firstDir, "note.txt")),
      "effect",
      scopeEnv([
        { resource: "root:first", path: firstDir, filesystemRoot: true },
        { resource: "root:second", key: secondDir, filesystemRoot: true },
      ]),
    );
    const id = only(world);
    const revision = await world.revision(id);
    rmSync(firstDir, { recursive: true, force: true });
    rmSync(secondDir, { recursive: true, force: true });

    const closed = await world.run(
      closeArgs(id, revision, "outcome-unknown", "c-fields"),
      production,
    );
    expectCompleted(closed);

    const record = world.cases().find((entry) => entry.id === id);
    expect(record?.closure?.torn).toBe(false);
    expect(record?.closure?.corrupt).toBe(false);
    const payload = record?.closure?.records[0]?.payload;
    expect(payload).toBeDefined();
    expect(at(payload, "operationId")).toBe(id);
    expect(at(payload, "closureId")).toBe("c-fields");
    expect(at(payload, "disposition")).toBe("outcome-unknown");
    expect(at(payload, "disposition")).not.toBe("completed");
    expect(at(payload, "authority")).toBeNull();
    expect(at(payload, "journalRevision")).toBe(revision);
    expect(at(payload, "qualification")).toBe("scope-target-missing");
    expect(at(payload, "reason")).toBe("independent evidence reviewed");
    expect(at(payload, "evidence")).toEqual([
      { effect: "scope:root:first", observation: `absent:${firstDir}` },
      { effect: "scope:root:second", observation: `absent:${secondDir}` },
    ]);
  });
});

caseTest("K12.f-other-scopes-refuse", async () => {
  const baseline = await todaysOutcomeUnknownAnswer();

  await within(async (world) => {
    await world.killAt(
      applyArgs("unknown-case", world.note("u"), "--unknown-scope"),
      "effect",
      production,
    );
    const id = only(world);
    const revision = await world.revision(id);
    const refused = await world.run(
      closeArgs(id, revision, "outcome-unknown", "c-unknown"),
      production,
    );
    expectRefusedUnchanged(refused, "DOMAIN_SX_UNAVAILABLE");
    expect(normaliseCloseReply(refused, id)).toEqual(baseline);
    expect(closureExists(world, id)).toBe(false);
  });

  await within(async (world) => {
    const targetDir = join(world.world, "inv-root");
    mkdirSync(targetDir, { recursive: true });
    await world.killAt(
      applyArgs(
        "inv-case",
        join(targetDir, "note.txt"),
        "--invariant",
        "global",
      ),
      "effect",
      scopeEnv([
        { resource: "root:inv", path: targetDir, filesystemRoot: true },
      ]),
    );
    const id = only(world);
    const revision = await world.revision(id);
    rmSync(targetDir, { recursive: true, force: true });

    const refused = await world.run(
      closeArgs(id, revision, "outcome-unknown", "c-inv"),
      production,
    );
    expectRefusedUnchanged(refused, "DOMAIN_SX_UNAVAILABLE");
    expect(normaliseCloseReply(refused, id)).toEqual(baseline);
    expect(closureExists(world, id)).toBe(false);
  });

  await within(async (world) => {
    const missingDir = join(world.world, "two-missing");
    const presentDir = join(world.world, "two-present");
    mkdirSync(missingDir, { recursive: true });
    mkdirSync(presentDir, { recursive: true });
    await world.killAt(
      applyArgs("two-case", join(missingDir, "note.txt")),
      "effect",
      scopeEnv([
        { resource: "root:first", path: missingDir, filesystemRoot: true },
        { resource: "root:second", path: presentDir, filesystemRoot: true },
      ]),
    );
    const id = only(world);
    const revision = await world.revision(id);
    rmSync(missingDir, { recursive: true, force: true });

    const refused = await world.run(
      closeArgs(id, revision, "outcome-unknown", "c-two"),
      production,
    );
    expectRefusedUnchanged(refused, "DOMAIN_SX_UNAVAILABLE");
    expect(normaliseCloseReply(refused, id)).toEqual(baseline);
    expect(closureExists(world, id)).toBe(false);
  });

  await within(async (world) => {
    const lockedParent = join(world.world, "locked-parent");
    const targetDir = join(lockedParent, "target");
    mkdirSync(targetDir, { recursive: true });
    await world.killAt(
      applyArgs("locked-case", join(targetDir, "note.txt")),
      "effect",
      scopeEnv([
        { resource: "root:locked", key: targetDir, filesystemRoot: true },
      ]),
    );
    const id = only(world);
    const revision = await world.revision(id);
    chmodSync(lockedParent, 0o000);
    try {
      const refused = await world.run(
        closeArgs(id, revision, "outcome-unknown", "c-locked"),
        production,
      );
      expectRefusedUnchanged(refused, "DOMAIN_SX_UNAVAILABLE");
      expect(normaliseCloseReply(refused, id)).toEqual(baseline);
      expect(closureExists(world, id)).toBe(false);
    } finally {
      chmodSync(lockedParent, 0o700);
    }
  });
});

caseTest("K12.i-history-names-route", async () => {
  await within(async (world) => {
    const missingDir = join(world.world, "h-missing");
    const presentDir = join(world.world, "h-present");
    const unmarkedDir = join(world.world, "h-unmarked");
    const invDir = join(world.world, "h-inv");
    const twoMissingDir = join(world.world, "h-two-missing");
    const twoPresentDir = join(world.world, "h-two-present");
    for (const dir of [
      missingDir,
      presentDir,
      unmarkedDir,
      invDir,
      twoMissingDir,
      twoPresentDir,
    ])
      mkdirSync(dir, { recursive: true });

    await world.killAt(
      applyArgs("missing", join(missingDir, "n.txt")),
      "effect",
      scopeEnv([
        { resource: "root:m", path: missingDir, filesystemRoot: true },
      ]),
    );
    const missingId = only(world);

    await world.killAt(
      applyArgs("present", join(presentDir, "n.txt")),
      "effect",
      scopeEnv([
        { resource: "root:p", path: presentDir, filesystemRoot: true },
      ]),
    );
    const presentId = world
      .operations()
      .map((entry) => entry.id)
      .find((entry) => entry !== missingId);
    if (!presentId) throw new Error("Expected presentId.");

    await world.killAt(
      applyArgs("unmarked", world.note("h-u")),
      "effect",
      scopeEnv([{ resource: "root:u", key: unmarkedDir }]),
    );
    const unmarkedId = world
      .operations()
      .map((entry) => entry.id)
      .find((entry) => entry !== missingId && entry !== presentId);
    if (!unmarkedId) throw new Error("Expected unmarkedId.");

    await world.killAt(
      applyArgs("inv", join(invDir, "n.txt"), "--invariant", "shared"),
      "effect",
      scopeEnv([{ resource: "root:i", path: invDir, filesystemRoot: true }]),
    );
    const invId = world
      .operations()
      .map((entry) => entry.id)
      .find(
        (entry) =>
          entry !== missingId && entry !== presentId && entry !== unmarkedId,
      );
    if (!invId) throw new Error("Expected invId.");

    await world.killAt(
      applyArgs("two", join(twoMissingDir, "n.txt")),
      "effect",
      scopeEnv([
        { resource: "root:t1", path: twoMissingDir, filesystemRoot: true },
        { resource: "root:t2", path: twoPresentDir, filesystemRoot: true },
      ]),
    );
    const twoId = world
      .operations()
      .map((entry) => entry.id)
      .find(
        (entry) =>
          entry !== missingId &&
          entry !== presentId &&
          entry !== unmarkedId &&
          entry !== invId,
      );
    if (!twoId) throw new Error("Expected twoId.");

    rmSync(missingDir, { recursive: true, force: true });
    rmSync(unmarkedDir, { recursive: true, force: true });
    rmSync(invDir, { recursive: true, force: true });
    rmSync(twoMissingDir, { recursive: true, force: true });

    const historyMissing = await world.run(
      ["history", missingId, "--json"],
      production,
    );
    expect(at(historyMissing.result.raw, "data", "scopeTargetMissing")).toBe(
      true,
    );

    for (const otherId of [presentId, unmarkedId, invId, twoId]) {
      const historyOther = await world.run(
        ["history", otherId, "--json"],
        production,
      );
      expect(at(historyOther.result.raw, "data", "scopeTargetMissing")).toBe(
        false,
      );
    }

    const pending = await world.run(["pending", "--json"], production);
    expect(pending.exit).toBe(0);
    const list = at(pending.result.raw, "data", "unfinished");
    if (!Array.isArray(list)) throw new Error("Expected unfinished list.");
    for (const item of list) {
      const itemId = str(at(item, "operationId"));
      const repair = at(item, "repairAction");
      if (itemId === missingId) {
        expect(typeof repair).toBe("string");
        expect(str(repair)).toContain(`sx.close ${missingId} outcome-unknown`);
      } else {
        expect(repair).toBeUndefined();
      }
    }
  });
});

caseTest("K12.j-mark-recorded", async () => {
  await within(async (world) => {
    const plainDir = join(world.world, "mark-plain");
    const supersedeDir = join(world.world, "mark-supersede");
    mkdirSync(plainDir, { recursive: true });
    mkdirSync(supersedeDir, { recursive: true });

    const plainRun = await world.run(
      applyArgs("plain-marked", join(plainDir, "n.txt")),
      scopeEnv([
        { resource: "root:plain-path", path: plainDir, filesystemRoot: true },
        { resource: "root:plain-key", key: plainDir, filesystemRoot: true },
        { resource: "note:unmarked", path: world.note("u1") },
      ]),
    );
    expectCompleted(plainRun);
    const plainId = str(at(plainRun.result.raw, "data", "operationId"));

    const supersedeRun = await world.run(
      applyArgs("super-marked", join(supersedeDir, "n.txt")),
      scopeEnv(
        [
          {
            resource: "root:super-path",
            path: supersedeDir,
            filesystemRoot: true,
          },
          {
            resource: "root:super-key",
            key: supersedeDir,
            filesystemRoot: true,
          },
          { resource: "note:unmarked2", path: world.note("u2") },
        ],
        { SX_SUPERSEDE: "1" },
      ),
    );
    expectCompleted(supersedeRun);
    const supersedeId = str(at(supersedeRun.result.raw, "data", "operationId"));

    for (const id of [plainId, supersedeId]) {
      const record = world.cases().find((entry) => entry.id === id);
      const intentResources = at(record?.intent, "scope", "resources");
      if (!Array.isArray(intentResources))
        throw new Error("Expected intent resources.");
      expect(intentResources).toHaveLength(3);
      expect(at(intentResources[0], "filesystemRoot")).toBe(true);
      expect(at(intentResources[1], "filesystemRoot")).toBe(true);
      expect(hasKey(intentResources[2], "filesystemRoot")).toBe(false);

      const history = await world.run(["history", id, "--json"], production);
      const historyResources = at(
        history.result.raw,
        "data",
        "scope",
        "resources",
      );
      if (!Array.isArray(historyResources))
        throw new Error("Expected history resources.");
      expect(at(historyResources[0], "filesystemRoot")).toBe(true);
      expect(at(historyResources[1], "filesystemRoot")).toBe(true);
      expect(hasKey(historyResources[2], "filesystemRoot")).toBe(false);
    }
  });
});

caseTest("K12.k-invalid-mark-refused", async () => {
  for (const mode of [{}, { SX_SUPERSEDE: "1" }] as const) {
    await within(async (world) => {
      const falseDir = join(world.world, "false-root");
      mkdirSync(falseDir, { recursive: true });
      const falseRun = await world.run(
        applyArgs("false-case", join(falseDir, "n.txt")),
        scopeEnv(
          [{ resource: "root:false", path: falseDir, filesystemRoot: false }],
          mode,
        ),
      );
      expectCompleted(falseRun);
      const falseId = str(at(falseRun.result.raw, "data", "operationId"));
      const falseRecord = world.cases().find((entry) => entry.id === falseId);
      const falseRes = at(falseRecord?.intent, "scope", "resources", 0);
      expect(hasKey(falseRes, "filesystemRoot")).toBe(false);

      const countBefore = world.cases().length;
      const invalidCases: readonly Readonly<Record<string, unknown>>[] = [
        { resource: "root:str", path: falseDir, filesystemRoot: "yes" },
        { resource: "root:num", key: falseDir, filesystemRoot: 1 },
        { resource: "root:relkey", key: "relative/root", filesystemRoot: true },
        {
          resource: "root:relpath",
          path: "relative/root",
          filesystemRoot: true,
        },
      ];
      for (const invalid of invalidCases) {
        const refused = await world.run(
          applyArgs("bad-case", world.note("bad")),
          scopeEnv([invalid], mode),
        );
        expectRefusedUnchanged(refused, "DOMAIN_SX_UNAVAILABLE");
        expect(str(refused.envelope.message)).toContain("declaration");
      }
      expect(world.cases().length).toBe(countBefore);
    });
  }
});

caseTest("K12.l-filesystem-gate", async () => {
  const unsupportedType =
    process.platform === "linux" ? 0x6969 : statfsSync("/").type + 1;
  const candidate = JSON.stringify({
    os: process.platform,
    majorRelease: "999",
    observedRelease: "999.0.0",
    filesystemName: "none",
    ...(process.platform === "linux" ? { filesystemType: 0 } : {}),
    primitive: "none",
    bootIdentitySource:
      process.platform === "darwin"
        ? "sysctl kern.bootsessionuuid"
        : "/proc/sys/kernel/random/boot_id",
  });
  const overrideEnv = {
    SX_CANDIDATE_ROW: candidate,
    SX_FACT_OVERRIDES: JSON.stringify({ filesystem: unsupportedType }),
  };

  let baseline: Readonly<Record<string, unknown>> | undefined;
  await within(async (world) => {
    const targetDir = join(world.world, "gate-base");
    mkdirSync(targetDir, { recursive: true });
    await world.killAt(applyArgs("gate-base", world.note("gb")), "effect", {
      SX_SCOPE_RESOURCES: JSON.stringify([
        { resource: "root:gb", key: targetDir },
      ]),
    });
    const id = only(world);
    const revision = await world.revision(id);
    rmSync(targetDir, { recursive: true, force: true });
    const refused = await world.run(
      closeArgs(id, revision, "outcome-unknown", "c-gb"),
      overrideEnv,
    );
    baseline = normaliseCloseReply(refused, id);
  });
  if (!baseline) throw new Error("Expected baseline.");
  const expectedBaseline = baseline;

  await within(async (world) => {
    const targetDir = join(world.world, "gate-marked");
    mkdirSync(targetDir, { recursive: true });
    await world.killAt(
      applyArgs("gate-marked", join(targetDir, "n.txt")),
      "effect",
      {
        SX_SCOPE_RESOURCES: JSON.stringify([
          { resource: "root:gm", path: targetDir, filesystemRoot: true },
        ]),
      },
    );
    const id = only(world);
    const revision = await world.revision(id);
    rmSync(targetDir, { recursive: true, force: true });
    const refused = await world.run(
      closeArgs(id, revision, "outcome-unknown", "c-gm"),
      overrideEnv,
    );
    expectRefusedUnchanged(refused, "DOMAIN_SX_UNAVAILABLE");
    expect(normaliseCloseReply(refused, id)).toEqual(expectedBaseline);
    expect(closureExists(world, id)).toBe(false);
  });
});

supportingTest(
  "K12.k property: generated class of invalid filesystemRoot marks refuses declaration on both construction routes without writing an intent",
  async () => {
    const nonBooleanValues: readonly unknown[] = [
      "true",
      "false",
      "",
      0,
      1,
      null,
      {},
      [],
    ];
    const relativeTargets: readonly string[] = [
      "a",
      "a/b",
      "./a",
      "../a",
      "notes/x",
    ];
    await within(async (world) => {
      const validAbs = join(world.world, "prop-abs");
      mkdirSync(validAbs, { recursive: true });
      const generated: readonly Readonly<Record<string, unknown>>[] = [
        ...nonBooleanValues.flatMap((value) => [
          { resource: "root:p", path: validAbs, filesystemRoot: value },
          { resource: "root:k", key: validAbs, filesystemRoot: value },
        ]),
        ...relativeTargets.flatMap((target) => [
          { resource: "root:rp", path: target, filesystemRoot: true },
          { resource: "root:rk", key: target, filesystemRoot: true },
        ]),
      ];
      for (const mode of [{}, { SX_SUPERSEDE: "1" }] as const) {
        for (const entry of generated) {
          const refused = await world.run(
            applyArgs("prop-bad", world.note("prop")),
            scopeEnv([entry], mode),
          );
          expectRefusedUnchanged(refused, "DOMAIN_SX_UNAVAILABLE");
          expect(str(refused.envelope.message)).toContain("declaration");
        }
      }
      expect(world.cases()).toHaveLength(0);
    });
  },
);
