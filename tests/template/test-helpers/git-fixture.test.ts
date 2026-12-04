import { expect, test } from "bun:test";
import { mkdirSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { nonCheckoutRepair } from "../../../scripts/doctor.ts";
import { stubGit, underEnvironment } from "../../support/doctor-fixture.ts";
import { ownedFolders, write } from "../../support/fixture-files.ts";
import {
  commitIn,
  filesMissingOwnCheckout,
  git,
  gitEnv,
  inherited,
  initRepository,
  ownCheckout,
  ownCheckoutTestFiles,
} from "../../support/git-fixture.ts";
import { processWatchdog, spawnBounded } from "../../support/process.ts";
import { testFolder } from "../../support/test-folder.ts";

const repository = join(import.meta.dir, "../../..");
const folder = ownedFolders();

function underSha256<T>(body: () => T): T {
  const saved = process.env.GIT_DEFAULT_HASH;
  try {
    process.env.GIT_DEFAULT_HASH = "sha256";
    return body();
  } finally {
    if (saved === undefined) delete process.env.GIT_DEFAULT_HASH;
    else process.env.GIT_DEFAULT_HASH = saved;
  }
}

test("initRepository builds a sha1 repository when the caller's git defaults to sha256", () => {
  underSha256(() => {
    const base = testFolder("git-fixture-");
    try {
      const root = join(base, "repository");
      initRepository(root);
      expect(git(root, "rev-parse", "--show-object-format")).toBe("sha1");
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });
});

test("the sha256 default never outlives a setup that throws", () => {
  const saved = process.env.GIT_DEFAULT_HASH;
  expect(() =>
    underSha256(() => {
      throw new Error("Planted setup failure.");
    }),
  ).toThrow("Planted setup failure.");
  expect(process.env.GIT_DEFAULT_HASH).toBe(saved);
});

function startedUnderTrace(trace: string, body: () => void): string[] {
  const saved = process.env.GIT_TRACE2_EVENT;
  try {
    process.env.GIT_TRACE2_EVENT = trace;
    body();
  } finally {
    if (saved === undefined) delete process.env.GIT_TRACE2_EVENT;
    else process.env.GIT_TRACE2_EVENT = saved;
  }
  return readFileSync(trace, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .flatMap((line): string[] => {
      const event: unknown = JSON.parse(line);
      if (typeof event !== "object" || event === null) return [];
      const name: unknown = "event" in event ? event.event : undefined;
      const argv: unknown = "argv" in event ? event.argv : undefined;
      return (name === "start" || name === "child_start") && Array.isArray(argv)
        ? [`${String(name)}: ${argv.map(String).join(" ")}`]
        : [];
    });
}

test("a fixture commit starts no background git maintenance that could still write in a folder a test removes", () => {
  const base = testFolder("git-fixture-");
  try {
    const root = join(base, "repository");
    initRepository(root);
    const started = startedUnderTrace(join(base, "trace.json"), () => {
      commitIn(root, "one change", { "a.txt": "a\n" });
    });
    expect(started.some((line) => / commit /.test(line))).toBe(true);
    expect(started.filter((line) => /\b(maintenance|gc)\b/.test(line))).toEqual(
      [],
    );
  } finally {
    rmSync(base, { recursive: true, force: true });
  }
});

test("ownCheckout returns the checkout root for a git repository", () => {
  const root = join(folder("git-fixture-own-"), "repository");
  initRepository(root);
  expect(realpathSync(ownCheckout(root))).toBe(realpathSync(root));
});

test(
  "ownCheckout fails with one Repair line in a folder with no .git and in a git archive copy",
  async () => {
    const plain = folder("git-fixture-no-git-");
    const expectedPlain = `${plain} is not a git checkout, so this test cannot read tracked files or history. ${nonCheckoutRepair}`;
    expect(expectedPlain).not.toContain("\n");
    underEnvironment({ GIT_CEILING_DIRECTORIES: dirname(plain) }, () => {
      expect(() => ownCheckout(plain)).toThrow(expectedPlain);
    });

    const archiveParent = folder("git-fixture-archive-");
    const tarball = join(archiveParent, "head.tar");
    const copy = join(archiveParent, "copy");
    mkdirSync(copy, { recursive: true });
    const archived = await spawnBounded(
      ["git", "archive", "--format=tar", "--output", tarball, "HEAD"],
      {
        cwd: repository,
        env: { ...inherited(), ...gitEnv },
      },
    );
    expect(archived.exit).toBe(0);
    const unpacked = await spawnBounded(["tar", "-xf", tarball, "-C", copy]);
    expect(unpacked.exit).toBe(0);

    const expectedCopy = `${copy} is not a git checkout, so this test cannot read tracked files or history. ${nonCheckoutRepair}`;
    underEnvironment({ GIT_CEILING_DIRECTORIES: archiveParent }, () => {
      expect(() => ownCheckout(copy)).toThrow(expectedCopy);
    });
    expect(nonCheckoutRepair).toStartWith("Repair:");
    expect(nonCheckoutRepair).not.toContain("\n");
    expect(nonCheckoutRepair).toMatch(/full\b.*\bclone/i);
    expect(nonCheckoutRepair).toMatch(/history/i);
    expect(nonCheckoutRepair).not.toMatch(/\bgit\s+init\b/i);
    expect(nonCheckoutRepair).not.toMatch(/\bgit\s+add\b/i);
  },
  processWatchdog(2),
);

test("ownCheckout ignores caller GIT_DIR and broken GIT_CONFIG_GLOBAL across non-checkout shapes", () => {
  const realRepo = join(folder("git-fixture-real-"), "repo");
  initRepository(realRepo);
  const brokenConfig = join(folder("git-fixture-cfg-"), "gitconfig");
  write(dirname(brokenConfig), "gitconfig", "[core\nbroken");

  const plainBase = folder("git-fixture-shapes-");
  const shapes = [
    plainBase,
    join(plainBase, "nested"),
    join(plainBase, "a", "b"),
    join(realRepo, "exported-copy"),
    join(realRepo, "deep", "exported-copy"),
  ];
  for (const dir of shapes) mkdirSync(dir, { recursive: true });

  const envVariants: readonly Record<string, string>[] = [
    { GIT_CEILING_DIRECTORIES: dirname(plainBase) },
    {
      GIT_CEILING_DIRECTORIES: dirname(plainBase),
      GIT_DIR: join(realRepo, ".git"),
      GIT_WORK_TREE: realRepo,
    },
    {
      GIT_CEILING_DIRECTORIES: dirname(plainBase),
      GIT_CONFIG_GLOBAL: brokenConfig,
    },
  ];

  for (const dir of shapes) {
    const expected = `${dir} is not a git checkout, so this test cannot read tracked files or history. ${nonCheckoutRepair}`;
    for (const overrides of envVariants) {
      underEnvironment(overrides, () => {
        expect(() => ownCheckout(dir)).toThrow(expected);
      });
    }
  }

  underEnvironment({ GIT_CONFIG_GLOBAL: brokenConfig }, () => {
    expect(realpathSync(ownCheckout(realRepo))).toBe(realpathSync(realRepo));
  });
});

test("ownCheckout throws a plain line without Repair when git is missing, times out, or fails otherwise", () => {
  const root = join(folder("git-fixture-errors-"), "repo");
  initRepository(root);

  const emptyBin = folder("git-fixture-no-git-bin-");
  let missingMessage = "";
  underEnvironment({ PATH: emptyBin }, () => {
    try {
      ownCheckout(root);
    } catch (error) {
      missingMessage = error instanceof Error ? error.message : String(error);
    }
  });
  expect(missingMessage).toStartWith(
    "git rev-parse --show-toplevel could not start: ",
  );
  expect(missingMessage).not.toContain("\n");
  expect(missingMessage).not.toContain("Repair:");

  const failingGit = stubGit(
    folder,
    'echo "stub refused" >&2; exit 2',
    "git-fixture-fail-git-",
  );
  underEnvironment(failingGit, () => {
    expect(() => ownCheckout(root)).toThrow(
      "git rev-parse --show-toplevel failed: stub refused",
    );
  });

  const slowGit = stubGit(folder, "exec sleep 10", "git-fixture-slow-git-");
  const started = performance.now();
  underEnvironment(slowGit, () => {
    expect(() => ownCheckout(root)).toThrow(
      "git rev-parse --show-toplevel did not exit within 4000 ms.",
    );
  });
  expect(performance.now() - started).toBeLessThan(6_000);
}, 15_000);

test("every checkout-dependent test file calls ownCheckout, and dropping any one fails", () => {
  expect(ownCheckoutTestFiles).toHaveLength(10);
  expect(filesMissingOwnCheckout(repository)).toEqual([]);

  for (const omitted of ownCheckoutTestFiles) {
    const fixtureRoot = folder("git-fixture-list-");
    for (const file of ownCheckoutTestFiles) {
      write(
        fixtureRoot,
        file,
        file === omitted
          ? 'import { test } from "bun:test";\ntest("no helper", () => {});\n'
          : 'import { ownCheckout } from "../../support/git-fixture.ts";\nownCheckout(root);\n',
      );
    }
    expect(filesMissingOwnCheckout(fixtureRoot, ownCheckoutTestFiles)).toEqual([
      omitted,
    ]);
  }
});
