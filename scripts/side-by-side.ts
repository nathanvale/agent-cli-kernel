import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { constants, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setImmediate, setTimeout } from "node:timers/promises";
import { type Child, startChild } from "./process-runner.ts";
import { errorCode, isAbsentError } from "./read-file.ts";

const signals = ["SIGHUP", "SIGINT", "SIGQUIT", "SIGTERM"] as const;
type StopSignal = (typeof signals)[number];
const graceMilliseconds = 5_000;
const pollMilliseconds = 20;
const gitMilliseconds = 10_000;

export type HookCheck = {
  readonly name: string;
  readonly argv: readonly string[];
};

export type HookResult = { readonly code: number; readonly output: string };

function reasonOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function git(root: string, args: readonly string[]): string {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: process.env,
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
    timeout: gitMilliseconds,
    killSignal: "SIGKILL",
  });
  if (result.exitCode !== 0)
    throw new Error(
      `git ${args.join(" ")} ${result.exitedDueToTimeout ? `did not finish within ${gitMilliseconds / 1000} s` : `failed: ${result.stderr.toString().trim()}`}`,
    );
  return result.stdout.toString();
}

function indexFile(root: string): string {
  return resolve(
    root,
    process.env.GIT_INDEX_FILE ??
      git(root, ["rev-parse", "--git-path", "index"]).replace(/\n$/, ""),
  );
}

function checkEnvironment(
  folder: string,
  index: string,
): Record<string, string | undefined> {
  const temporary = join(folder, "tmp");
  mkdirSync(temporary, { recursive: true });
  const ownIndex = join(folder, "index");
  try {
    copyFileSync(index, ownIndex);
  } catch (error) {
    if (!isAbsentError(error)) throw error;
  }
  return { ...process.env, GIT_INDEX_FILE: ownIndex, TMPDIR: temporary };
}

function removeScratch(root: string, scratch: string): void {
  rmSync(scratch, { recursive: true, force: true });
  if (existsSync(scratch)) throw new Error("part of it is still there");
  for (const line of git(root, ["worktree", "list", "--porcelain"]).split("\n"))
    if (line.startsWith(`worktree ${scratch}/`))
      git(root, [
        "worktree",
        "remove",
        "--force",
        "--force",
        line.slice("worktree ".length),
      ]);
}

function leftBehind(root: string, scratch: string): string {
  try {
    removeScratch(root, scratch);
    return "";
  } catch (error) {
    return `pre-commit: could not remove ${scratch}: ${reasonOf(error)}. Repair: delete that folder, then run git worktree prune.\n`;
  }
}

type Outcome = { readonly passed: boolean; readonly output: string };

async function outcomeOf(
  { name, argv }: HookCheck,
  start: () => Child,
): Promise<Outcome> {
  const again = `Repair: run ${argv.join(" ")} to see why, then commit again. Done when it exits 0.\n`;
  try {
    const run = await start().finished;
    const output = run.stdout + run.stderr;
    if (run.exitCode === 0) return { passed: true, output };
    const ending =
      run.signalCode === null
        ? `exited ${run.exitCode}`
        : `was stopped by ${run.signalCode}`;
    return {
      passed: false,
      output:
        run.signalCode === null && output.includes("Repair:")
          ? output
          : `${output}pre-commit: the ${name} check ${ending}. ${again}`,
    };
  } catch (error) {
    return {
      passed: false,
      output: `pre-commit: the ${name} check could not start: ${reasonOf(error)}. ${again}`,
    };
  }
}

function signalGroup(child: Child, signal: "SIGTERM" | 0): boolean {
  try {
    process.kill(-child.pid, signal);
    return true;
  } catch (error) {
    // Platform: ESRCH says the group is reaped; macOS answers EPERM when every
    // member left is a zombie.
    if (["ESRCH", "EPERM"].includes(errorCode(error) ?? "")) return false;
    throw error;
  }
}

type Stopper = {
  readonly stoppedBy: () => StopSignal | undefined;
  readonly stops: (child: Child) => void;
  readonly settled: () => Promise<void>;
  readonly release: () => void;
};

function listenForStop(): Stopper {
  const children: Child[] = [];
  let stoppedBy: StopSignal | undefined;
  let escalation: NodeJS.Timeout | undefined;
  const stop = (signal: StopSignal) => {
    if (stoppedBy !== undefined) return;
    stoppedBy = signal;
    for (const child of children) signalGroup(child, "SIGTERM");
    escalation = globalThis.setTimeout(() => {
      for (const child of children) child.stop();
    }, graceMilliseconds);
  };
  for (const signal of signals) process.on(signal, stop);
  return {
    stoppedBy: () => stoppedBy,
    stops: (child) => children.push(child),
    settled: async () => {
      if (stoppedBy === undefined) return;
      const deadline = performance.now() + 2 * graceMilliseconds;
      while (
        children.some((child) => signalGroup(child, 0)) &&
        performance.now() < deadline
      )
        await setTimeout(pollMilliseconds);
    },
    release: () => {
      clearTimeout(escalation);
      for (const signal of signals) process.off(signal, stop);
    },
  };
}

async function runChecks(
  root: string,
  scratch: string,
  checks: readonly HookCheck[],
  stopper: Stopper,
): Promise<HookResult> {
  const index = indexFile(root);
  const outcomes = await Promise.all(
    checks.map((check) =>
      outcomeOf(check, () => {
        const child = startChild(check.argv, {
          cwd: root,
          env: checkEnvironment(join(scratch, check.name), index),
          graceMilliseconds: 0,
        });
        stopper.stops(child);
        return child;
      }),
    ),
  );
  await stopper.settled();
  const failed = outcomes.filter(({ passed }) => !passed);
  return {
    code: failed.length === 0 ? 0 : 1,
    output: (failed.length === 0 ? outcomes : failed)
      .map(({ output }) => output)
      .join(""),
  };
}

function stopRefusal(stoppedBy: StopSignal): HookResult {
  return {
    code: 128 + constants.signals[stoppedBy],
    output: `pre-commit: stopped by ${stoppedBy}, so nothing was committed. Repair: commit again.\n`,
  };
}

function preparedScratch(): string {
  return mkdtempSync(join(realpathSync(tmpdir()), "commit-hook-"));
}

function unprepared(error: unknown): HookResult {
  return {
    code: 1,
    output: `pre-commit: could not prepare the checks: ${reasonOf(error)}. Repair: resolve the Git or filesystem error, or set TMPDIR to a folder you can write to, then commit again. Done when git commit reaches the checks.\n`,
  };
}

export async function runSideBySide(
  root: string,
  checks: readonly HookCheck[],
): Promise<HookResult> {
  const stopper = listenForStop();
  try {
    const scratch = preparedScratch();
    const result = await runChecks(root, scratch, checks, stopper).catch(
      unprepared,
    );
    const left = leftBehind(root, scratch);
    // Platform: a signal that arrives while the clean-up blocks the event loop
    // reaches its listener only on a later turn.
    await setImmediate();
    const stoppedBy = stopper.stoppedBy();
    const { code, output } =
      stoppedBy === undefined ? result : stopRefusal(stoppedBy);
    return { code, output: output + left };
  } catch (error) {
    return unprepared(error);
  } finally {
    stopper.release();
  }
}

if (import.meta.main) {
  const [hook, ...names] = process.argv.slice(2);
  if (hook === undefined || names.length === 0) {
    process.stderr.write(
      "Usage: bun scripts/side-by-side.ts <hook file> <check> [check ...]\n",
    );
    process.exitCode = 2;
  } else {
    const { code, output } = await runSideBySide(
      process.cwd(),
      names.map((name) => ({ name, argv: ["sh", hook, name] })),
    );
    process.stderr.write(output);
    process.exitCode = code;
  }
}
