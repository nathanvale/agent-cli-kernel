import { mkdirSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { nonCheckoutRepair } from "../../scripts/doctor.ts";
import { withoutRepositoryLocation } from "../../scripts/process-runner.ts";
import { write } from "./fixture-files.ts";

export const fixtureGitMilliseconds = 4_000;

export const ownCheckoutTestFiles: readonly string[] = [
  "tests/kernel/author-guide/author-guide.test.ts",
  "tests/kernel/pinned-commit.test.ts",
  "tests/kernel/state/capability-qualification-run.test.ts",
  "tests/kernel/verify-skill/install.test.ts",
  "tests/template/lint/lint-rules.test.ts",
  "tests/template/names-check/glossary-files.test.ts",
  "tests/template/names-check/names-check-test-placement.test.ts",
  "tests/template/names-check/names.test.ts",
  "tests/template/names-check/shared-tool-words.test.ts",
  "tests/template/standards/standards-witnesses.test.ts",
];

export const gitEnv = {
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_COUNT: "2",
  GIT_CONFIG_KEY_0: "maintenance.auto",
  GIT_CONFIG_VALUE_0: "false",
  GIT_CONFIG_KEY_1: "gc.auto",
  GIT_CONFIG_VALUE_1: "0",
  GIT_CONFIG_PARAMETERS: "",
  GIT_DEFAULT_HASH: "sha1",
  GIT_AUTHOR_NAME: "Fixture",
  GIT_AUTHOR_EMAIL: "fixture@example.invalid",
  GIT_COMMITTER_NAME: "Fixture",
  GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

export function inherited(): Record<string, string | undefined> {
  return withoutRepositoryLocation(process.env);
}

type SpawnGitResult =
  | {
      readonly launched: true;
      readonly result: Bun.SyncSubprocess<"pipe", "pipe">;
    }
  | { readonly launched: false; readonly error: unknown };

function spawnGit(root: string, args: readonly string[]): SpawnGitResult {
  try {
    return {
      launched: true,
      result: Bun.spawnSync(["git", ...args], {
        cwd: root,
        env: { ...inherited(), ...gitEnv },
        stdout: "pipe",
        stderr: "pipe",
        timeout: fixtureGitMilliseconds,
        killSignal: "SIGKILL",
      }),
    };
  } catch (error) {
    return { launched: false, error };
  }
}

export function gitResult(root: string, ...args: string[]) {
  const ran = spawnGit(root, args);
  if (!ran.launched) throw ran.error;
  if (ran.result.exitedDueToTimeout)
    throw new Error(
      `git ${args.join(" ")} did not exit within ${fixtureGitMilliseconds} ms.`,
    );
  return ran.result;
}

export function gitOutput(root: string, ...args: string[]): string {
  const result = gitResult(root, ...args);
  if (result.exitCode !== 0)
    throw new Error(`git ${args.join(" ")}: ${result.stderr.toString()}`);
  return result.stdout.toString();
}

export function git(root: string, ...args: string[]): string {
  return gitOutput(root, ...args).trim();
}

export function initRepository(root: string): void {
  mkdirSync(root, { recursive: true });
  git(root, "init", "--quiet", "--initial-branch=main");
}

export function commitIn(
  root: string,
  subject: string,
  changes: Record<string, string | null>,
) {
  for (const [path, content] of Object.entries(changes))
    if (content === null) git(root, "rm", "--quiet", "--", path);
    else {
      write(root, path, content);
      git(root, "add", "--", path);
    }
  git(root, "commit", "--quiet", "--allow-empty", "-m", subject);
  return {
    sha: git(root, "rev-parse", "HEAD"),
    short: git(root, "rev-parse", "--short", "HEAD"),
  };
}

export function commit(
  root: string,
  subject: string,
  changes: Record<string, string | null>,
): string {
  return commitIn(root, subject, changes).short;
}

export function worktreeLines(root: string): string[] {
  return git(root, "worktree", "list", "--porcelain")
    .split("\n")
    .filter((line) => line.startsWith("worktree "));
}

export function worktrees(root: string): string[] {
  return worktreeLines(root).map((line) => line.slice("worktree ".length));
}

function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

export function ownCheckout(root: string): string {
  const ran = spawnGit(root, ["rev-parse", "--show-toplevel"]);
  if (!ran.launched) {
    const reason = oneLine(
      ran.error instanceof Error ? ran.error.message : String(ran.error),
    );
    throw new Error(
      `git rev-parse --show-toplevel could not start: ${reason}`,
      {
        cause: ran.error,
      },
    );
  }
  const { result } = ran;
  if (result.exitedDueToTimeout)
    throw new Error(
      `git rev-parse --show-toplevel did not exit within ${fixtureGitMilliseconds} ms.`,
    );
  if (result.signalCode !== null && result.signalCode !== undefined)
    throw new Error(
      `git rev-parse --show-toplevel failed: signal ${String(result.signalCode)}`,
    );
  const stderr = oneLine(result.stderr.toString());
  if (result.exitCode !== 0) {
    if (/not a git repository/i.test(stderr))
      throw new Error(
        `${root} is not a git checkout, so this test cannot read tracked files or history. ${nonCheckoutRepair}`,
      );
    const detail = stderr !== "" ? stderr : `exit ${String(result.exitCode)}`;
    throw new Error(`git rev-parse --show-toplevel failed: ${detail}`);
  }
  const toplevel = result.stdout.toString().trim();
  if (realpathSync(toplevel) !== realpathSync(root))
    throw new Error(
      `${root} is not a git checkout, so this test cannot read tracked files or history. ${nonCheckoutRepair}`,
    );
  return toplevel;
}

export function filesMissingOwnCheckout(
  root: string,
  files: readonly string[] = ownCheckoutTestFiles,
): string[] {
  return files.filter((path) => {
    const source = readFileSync(join(root, path), "utf8");
    return !/\bownCheckout\s*\(/.test(source);
  });
}
