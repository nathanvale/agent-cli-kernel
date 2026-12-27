import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { delimiter, dirname, join } from "node:path";
import {
  type HookCheck,
  runSideBySide,
} from "../../../scripts/side-by-side.ts";
import { write } from "../../support/fixture-files.ts";
import {
  git,
  gitEnv,
  inherited,
  worktrees,
} from "../../support/git-fixture.ts";
import {
  processWatchdog,
  type SignalAt,
  spawnBounded,
} from "../../support/process.ts";
import {
  emptyFolder,
  fixtureRepository,
  removeFixtureTrees,
  repository,
  runFixtureGit,
  runInFixture,
} from "../names-check/fixture-tree.ts";
import { recordPid, stopRecorded } from "./side-by-side-fixture.ts";

afterEach(removeFixtureTrees);

const tools = ["biome", "eslint", "tsc", "fallow"] as const;
type Tool = (typeof tools)[number];

const awaitLine = `await_line() {
  tries=0
  until grep -qx "$1" "$LEDGER"; do
    tries=$((tries + 1))
    [ "$tries" -lt 600 ] || { echo "no ledger line $1"; exit 9; }
    sleep 0.02
  done
}`;

type Fixture = {
  readonly tree: string;
  readonly ledger: string;
  readonly temporary: string;
  readonly env: Readonly<Record<string, string>>;
};

async function treeWithStubTools(
  stubs: Partial<Record<Tool, string>>,
): Promise<Fixture> {
  const tree = await fixtureRepository();
  const real = join(repository, "node_modules");
  const bin = join(tree, "node_modules/.bin");
  mkdirSync(bin, { recursive: true });
  for (const name of readdirSync(real))
    if (name !== ".bin")
      symlinkSync(join(real, name), join(tree, "node_modules", name));
  for (const tool of tools) {
    const stub = join(bin, tool);
    writeFileSync(stub, `#!/bin/sh\n${awaitLine}\n${stubs[tool] ?? ":"}\n`);
    chmodSync(stub, 0o755);
  }
  await runFixtureGit(tree, "config", "core.hooksPath", ".githooks");
  write(tree, "src/value.ts", "export const value = 1;\n");
  await runFixtureGit(tree, "add", "--", "src/value.ts");
  const temporary = emptyFolder();
  const ledger = join(emptyFolder(), "ledger");
  writeFileSync(ledger, "");
  return {
    tree,
    ledger,
    temporary,
    env: { LEDGER: ledger, TMPDIR: temporary },
  };
}

function commit({ tree, env }: Fixture) {
  return runInFixture(["git", "commit", "--quiet", "-m", "value"], tree, env);
}

function runCommitHook({ tree, env }: Fixture, signalAt?: SignalAt) {
  return spawnBounded(["sh", ".githooks/pre-commit"], {
    cwd: tree,
    env: {
      ...inherited(),
      SIDE_BY_SIDE_PROBE: undefined,
      ...gitEnv,
      ...env,
    },
    signalAt,
  });
}

function withStubGit(fixture: Fixture, call: string, action: string): Fixture {
  const folder = emptyFolder();
  const stub = join(folder, "git");
  writeFileSync(
    stub,
    `#!/bin/sh\nPATH=\${PATH#*:}\ncase "$*" in "${call}") ${action} ;; esac\nexec git "$@"\n`,
  );
  chmodSync(stub, 0o755);
  const PATH = `${folder}${delimiter}${process.env.PATH ?? ""}`;
  return { ...fixture, env: { ...fixture.env, PATH } };
}

async function runInProcess(tree: string, checks: readonly HookCheck[]) {
  const previous = process.env;
  process.env = { ...inherited(), ...gitEnv };
  try {
    return await runSideBySide(tree, checks);
  } finally {
    process.env = previous;
  }
}

function commits({ tree }: Fixture): string {
  return git(tree, "rev-list", "--count", "HEAD");
}

const refusals = {
  biome:
    "pre-commit: Biome formatting differs in the files above. Repair: run bun run format, stage the rewritten files with git add, and commit again. Done when bun run format:check passes.\n",
  eslint:
    "pre-commit: lint errors above. Repair: correct each one in code, stage the change, and commit again. Done when bun run lint passes.\n",
  tsc: "pre-commit: TypeScript rejected the staged tree (above). Repair: fix the type errors and stage the repaired files. Done when git commit passes the staged type check.\n",
  fallow:
    "pre-commit: fallow found new problems in the staged changes (above). Repair: correct each one in code, stage the change, and commit again. Done when node_modules/.bin/fallow audit --staged passes.\n",
} as const;

test(
  "SS.a every failing check prints whole and in the hook's order, whichever fails first",
  async () => {
    const fixture = await treeWithStubTools({
      eslint:
        'echo "lint one"; echo "eslint half" >> "$LEDGER"; await_line "fallow failed"; echo "lint two" >&2; exit 1',
      fallow:
        'await_line "eslint half"; echo "fallow one"; echo "fallow failed" >> "$LEDGER"; exit 1',
    });
    expect(await commit(fixture)).toEqual({
      exit: 1,
      stdout: "",
      stderr: `lint one\nlint two\n${refusals.eslint}fallow one\n${refusals.fallow}`,
    });
    expect(commits(fixture)).toBe("1");
  },
  processWatchdog(7),
);

test(
  "SS.b the four tool checks are all running before any of them ends",
  async () => {
    const stub = (tool: Tool) =>
      [
        `echo "start ${tool}" >> "$LEDGER"`,
        ...tools.map((other) => `await_line "start ${other}"`),
        `echo "end ${tool}" >> "$LEDGER"`,
      ].join("\n");
    const fixture = await treeWithStubTools({
      biome: stub("biome"),
      eslint: stub("eslint"),
      tsc: stub("tsc"),
      fallow: stub("fallow"),
    });
    expect(await commit(fixture)).toMatchObject({ exit: 0 });
    const lines = readFileSync(fixture.ledger, "utf8").trim().split("\n");
    expect(lines.slice(0, 4).sort()).toEqual([
      "start biome",
      "start eslint",
      "start fallow",
      "start tsc",
    ]);
    expect(lines.slice(4).sort()).toEqual([
      "end biome",
      "end eslint",
      "end fallow",
      "end tsc",
    ]);
    expect(commits(fixture)).toBe("2");
  },
  processWatchdog(7),
);

test.each(tools)(
  "SS.c a killed %s fails the commit with that check's repair",
  async (tool) => {
    const fixture = await treeWithStubTools({ [tool]: "kill -KILL $$" });
    const refused = await commit(fixture);
    expect(refused.exit).toBe(1);
    expect(refused.stderr).toEndWith(refusals[tool]);
    expect(refused.stderr.match(/Repair:/g)).toHaveLength(1);
    expect(commits(fixture)).toBe("1");
  },
  processWatchdog(7),
);

test.each([
  ["SIGHUP", 129],
  ["SIGINT", 130],
  ["SIGTERM", 143],
] as const)(
  "SS.d %s lets every check clean up, then leaves no process, temporary folder or worktree",
  async (signal, exit) => {
    const stub = (tool: Tool, before = "") =>
      `${before}
sleep 300 &
${recordPid("$!")}
echo "ready ${tool}" >> "$LEDGER"
wait`;
    const fixture = await treeWithStubTools({
      biome: stub("biome"),
      eslint: stub("eslint"),
      tsc: stub(
        "tsc",
        `trap 'sleep 0.3; echo "tsc cleaned" >> "$LEDGER"; exit 1' TERM`,
      ),
      fallow: stub(
        "fallow",
        `await_line "ready biome"
await_line "ready eslint"
await_line "ready tsc"
git worktree add --quiet --detach "$TMPDIR/left" HEAD || exit 9
(trap '' TERM; while :; do mkdir -p "$TMPDIR/late/folder"; done) > /dev/null 2>&1 &
${recordPid("$!")}`,
      ),
    });
    let left: ReturnType<typeof stopRecorded> | undefined;
    const stopped = await runCommitHook(fixture, {
      ledger: fixture.ledger,
      line: "ready fallow",
      signal,
    }).finally(() => {
      left = stopRecorded(fixture);
    });
    expect(left).toEqual({ pids: 5, alive: [] });
    expect(readFileSync(fixture.ledger, "utf8")).toEndWith("tsc cleaned\n");
    expect(stopped).toEqual({
      exit,
      stdout: "",
      stderr: `pre-commit: stopped by ${signal}, so nothing was committed. Repair: commit again.\n`,
    });
    expect(readdirSync(fixture.temporary)).toEqual([]);
    expect(worktrees(fixture.tree)).toEqual([fixture.tree]);
  },
  processWatchdog(7),
);

test(
  "SS.l a check that ignores the stop is killed with everything it started",
  async () => {
    const fixture = await treeWithStubTools({
      eslint: `trap '' TERM
sleep 300 &
${recordPid("$!")}
echo "ready eslint" >> "$LEDGER"
wait`,
    });
    let left: ReturnType<typeof stopRecorded> | undefined;
    const stopped = await runCommitHook(fixture, {
      ledger: fixture.ledger,
      line: "ready eslint",
      signal: "SIGTERM",
    }).finally(() => {
      left = stopRecorded(fixture);
    });
    expect(left).toEqual({ pids: 1, alive: [] });
    expect(stopped.exit).toBe(143);
    expect(readdirSync(fixture.temporary)).toEqual([]);
  },
  processWatchdog(7),
);

test(
  "SS.e the checks neither need nor change the index the commit uses",
  async () => {
    const fixture = await treeWithStubTools({
      eslint:
        'await_line "fallow wrote"; echo "eslint read $(git diff --cached --name-only)"',
      fallow:
        'git write-tree > /dev/null && git update-index --force-remove src/value.ts && echo "fallow wrote" | tee -a "$LEDGER"',
    });
    const index = join(fixture.tree, ".git/index");
    const before = readFileSync(index);
    writeFileSync(`${index}.lock`, "");
    const run = await runCommitHook(fixture);
    expect(run.exit).toBe(0);
    expect(run.stderr).toEndWith("eslint read src/value.ts\nfallow wrote\n");
    expect(readFileSync(index).equals(before)).toBe(true);
  },
  processWatchdog(7),
);

test.each([
  ["-a", ["-a"], "src/other.ts\nsrc/value.ts"],
  ["-- path", ["--", "src/value.ts"], "src/value.ts"],
])(
  "SS.o git commit %s is checked on exactly what it commits",
  async (_form, args, paths) => {
    const fixture = await treeWithStubTools({
      eslint:
        'git diff --cached --name-only; git show :src/value.ts; echo "Repair: stub"; exit 1',
    });
    const { tree, env } = fixture;
    await runFixtureGit(tree, "commit", "--quiet", "--no-verify", "-m", "one");
    write(tree, "src/value.ts", "export const value = 2;\n");
    write(tree, "src/other.ts", "export const other = 1;\n");
    await runFixtureGit(tree, "add", "--", "src/other.ts");
    const refused = await runInFixture(
      ["git", "commit", "--quiet", "-m", "two", ...args],
      tree,
      env,
    );
    expect(refused).toEqual({
      exit: 1,
      stdout: "",
      stderr: `${paths}\nexport const value = 2;\nRepair: stub\n${refusals.eslint}`,
    });
  },
  processWatchdog(9),
);

test.each([
  ["SIGTERM", 143],
  ["SIGQUIT", 131],
] as const)(
  "SS.n %s while the hook clears up still refuses the commit",
  async (signal, exit) => {
    const fixture = withStubGit(
      await treeWithStubTools({}),
      "worktree list --porcelain",
      `kill -${signal.slice(3)} "$PPID"`,
    );
    expect(await runCommitHook(fixture)).toEqual({
      exit,
      stdout: "",
      stderr: `pre-commit: stopped by ${signal}, so nothing was committed. Repair: commit again.\n`,
    });
    expect(readdirSync(fixture.temporary)).toEqual([]);
  },
  processWatchdog(7),
);

test(
  "SS.p a git call that never ends is stopped at its limit and refused",
  async () => {
    const fixture = withStubGit(
      await treeWithStubTools({ eslint: 'echo started >> "$LEDGER"' }),
      "rev-parse --git-path index",
      `${recordPid("$$")}; exec sleep 300`,
    );
    let left: ReturnType<typeof stopRecorded> | undefined;
    const refused = await runCommitHook(fixture).finally(() => {
      left = stopRecorded(fixture);
    });
    expect(left).toEqual({ pids: 1, alive: [] });
    expect(refused).toEqual({
      exit: 1,
      stdout: "",
      stderr:
        "pre-commit: could not prepare the checks: git rev-parse --git-path index did not finish within 10 s. Repair: resolve the Git or filesystem error, or set TMPDIR to a folder you can write to, then commit again. Done when git commit reaches the checks.\n",
    });
    expect(readFileSync(fixture.ledger, "utf8")).not.toContain("started");
    expect(readdirSync(fixture.temporary)).toEqual([]);
  },
  processWatchdog(7),
);

test.each([
  ["runner", "rev-parse --git-path index"],
  ["names check", "ls-files --stage -z -- GLOSSARY-MAP.md"],
  [
    "file-size check",
    "rev-parse --verify :scripts/file-size-recorded-hits.json",
  ],
])(
  "SS.m the %s does not load the checkout's .env file",
  async (_process, gitCall) => {
    const fixture = withStubGit(
      await treeWithStubTools({}),
      gitCall,
      'echo "sees ${SIDE_BY_SIDE_PROBE-nothing}" >> "$LEDGER"',
    );
    write(fixture.tree, ".env", "SIDE_BY_SIDE_PROBE=dotenv\n");
    expect((await runCommitHook(fixture)).exit).toBe(0);
    expect(readFileSync(fixture.ledger, "utf8")).toBe("sees nothing\n");
  },
  processWatchdog(7),
);

test.each([
  ["node_modules/.bin/biome", "node_modules/.bin/biome"],
  ["node_modules/.bin/eslint", "node_modules/.bin/eslint"],
  ["node_modules/.bin/tsc", "node_modules/.bin/tsc"],
  ["node_modules/.bin/fallow", "node_modules/.bin/fallow"],
  ["tiktoken", "node_modules/tiktoken"],
])(
  "SS.f a missing %s is refused before any check runs",
  async (named, path) => {
    const started = 'echo started >> "$LEDGER"';
    const fixture = await treeWithStubTools({
      biome: started,
      eslint: started,
      tsc: started,
      fallow: started,
    });
    unlinkSync(join(fixture.tree, path));
    expect(await commit(fixture)).toEqual({
      exit: 1,
      stdout: "",
      stderr: `pre-commit: ${named} is missing. Repair: run bun install --frozen-lockfile, then commit again.\n`,
    });
    expect(readFileSync(fixture.ledger, "utf8")).toBe("");
  },
  processWatchdog(7),
);

test(
  "SS.g an unusable temporary folder is refused before any check runs",
  async () => {
    const fixture = await treeWithStubTools({
      eslint: 'echo started >> "$LEDGER"',
    });
    const missing = join(fixture.temporary, "missing");
    const run = await runCommitHook({
      ...fixture,
      env: { ...fixture.env, TMPDIR: missing },
    });
    expect(run.exit).toBe(1);
    expect(run.stderr).toStartWith(
      "pre-commit: could not prepare the checks: ENOENT",
    );
    expect(run.stderr).toEndWith(
      ". Repair: resolve the Git or filesystem error, or set TMPDIR to a folder you can write to, then commit again. Done when git commit reaches the checks.\n",
    );
    expect(readFileSync(fixture.ledger, "utf8")).toBe("");
    expect(existsSync(missing)).toBe(false);
  },
  processWatchdog(7),
);

test(
  "SS.j a temporary folder that cannot be removed is named with its repair, and the commit still lands",
  async () => {
    const fixture = await treeWithStubTools({
      fallow:
        'mkdir "$TMPDIR/kept"; : > "$TMPDIR/kept/file"; chmod 500 "$TMPDIR/kept"; echo "$TMPDIR" >> "$LEDGER"',
    });
    const landed = await commit(fixture);
    const kept = readFileSync(fixture.ledger, "utf8").trim();
    chmodSync(join(kept, "kept"), 0o700);
    const scratch = dirname(dirname(kept));
    expect(landed.exit).toBe(0);
    expect(landed.stderr).toContain(
      `pre-commit: could not remove ${scratch}: `,
    );
    expect(landed.stderr).toEndWith(
      ". Repair: delete that folder, then run git worktree prune.\n",
    );
    expect(commits(fixture)).toBe("2");
  },
  processWatchdog(7),
);

test("SS.h any mix of passing and failing checks reports exactly its failures, in the order given", async () => {
  const tree = await fixtureRepository();
  const endings = [
    { ending: "exit 0", own: "", ended: undefined },
    { ending: "echo Repair: own; exit 3", own: "Repair: own\n", ended: "" },
    { ending: "exit 4", own: "", ended: "exited 4" },
    { ending: "kill -KILL $$", own: "", ended: "was stopped by SIGKILL" },
    {
      ending: "echo Repair: own; kill -KILL $$",
      own: "Repair: own\n",
      ended: "was stopped by SIGKILL",
    },
  ] as const;
  for (const first of endings)
    for (const second of endings)
      for (const third of endings) {
        const picked = [first, second, third].map((chosen, place) => ({
          ...chosen,
          name: `c${place}`,
        }));
        const checks: HookCheck[] = picked.map(({ name, ending }) => ({
          name,
          argv: ["sh", "-c", `echo ${name}; ${ending}`],
        }));
        const failed = picked.filter(({ ended }) => ended !== undefined);
        const expected = failed.map(
          ({ name, ending, own, ended }) =>
            `${name}\n${own}${ended === "" ? "" : `pre-commit: the ${name} check ${ended}. Repair: run sh -c echo ${name}; ${ending} to see why, then commit again. Done when it exits 0.\n`}`,
        );
        expect(await runInProcess(tree, checks)).toEqual({
          code: failed.length === 0 ? 0 : 1,
          output: failed.length === 0 ? "c0\nc1\nc2\n" : expected.join(""),
        });
      }
}, 120_000);

test(
  "SS.i a check that cannot start fails the commit and the other checks still report",
  async () => {
    const tree = await fixtureRepository();
    const missing = join(tree, "missing-program");
    const { code, output } = await runInProcess(tree, [
      { name: "absent", argv: [missing] },
      { name: "other", argv: ["sh", "-c", "echo Repair: other; exit 1"] },
    ]);
    expect(code).toBe(1);
    expect(output).toStartWith(
      "pre-commit: the absent check could not start: ENOENT",
    );
    expect(output).toEndWith(
      `. Repair: run ${missing} to see why, then commit again. Done when it exits 0.\nRepair: other\n`,
    );
  },
  processWatchdog(5),
);

test(
  "SS.k the hook and its runner refuse a call that names no known check",
  async () => {
    const tree = await fixtureRepository();
    expect(
      await runInFixture(["sh", ".githooks/pre-commit", "speling"], tree),
    ).toEqual({
      exit: 2,
      stdout:
        "pre-commit: there is no speling check. Repair: name one of names, file-size, format, lint, types or fallow.\n",
      stderr: "",
    });
    expect(
      await runInFixture(
        [process.execPath, "scripts/side-by-side.ts", ".githooks/pre-commit"],
        tree,
      ),
    ).toEqual({
      exit: 2,
      stdout: "",
      stderr:
        "Usage: bun scripts/side-by-side.ts <hook file> <check> [check ...]\n",
    });
  },
  processWatchdog(6),
);
