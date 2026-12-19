import { existsSync, readFileSync } from "node:fs";
import { signalGroupIfPresent } from "../../support/signal.ts";
import { exitBound } from "../lifecycle/harness.ts";

export const entry = new URL("swarm-cli.ts", import.meta.url).pathname;

export type ScenarioRun = {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly result: Readonly<Record<string, unknown>> | undefined;
};

function resultOf(stdout: string): ScenarioRun["result"] {
  if (stdout.trim() === "") return undefined;
  const envelope: unknown = JSON.parse(stdout);
  const result: unknown =
    typeof envelope === "object" && envelope !== null
      ? Reflect.get(envelope, "result")
      : undefined;
  return typeof result === "object" && result !== null
    ? Object.fromEntries(Object.entries(result))
    : undefined;
}

export class BoundPassed extends Error {
  readonly stdout: string;
  readonly stderr: string;
  constructor(message: string, stdout: string, stderr: string) {
    super(message);
    this.stdout = stdout;
    this.stderr = stderr;
  }
}

const killedExitBound = 3_000;

export async function settledWithin<T>(
  work: Promise<T>,
  milliseconds: number,
): Promise<T | "expired"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expired = new Promise<"expired">((resolve) => {
    timer = setTimeout(() => resolve("expired"), milliseconds);
  });
  try {
    return await Promise.race([work, expired]);
  } finally {
    clearTimeout(timer);
  }
}

function killRun(
  child: { readonly pid: number; readonly kill: (signal: "SIGKILL") => void },
  group: boolean,
): void {
  if (!group) return child.kill("SIGKILL");
  try {
    process.kill(-child.pid, "SIGKILL");
  } catch (error) {
    if (Reflect.get(Object(error), "code") !== "ESRCH") throw error;
  }
}

const closeImmediatelyScript =
  'exec 3>&1; status=$(exec 4>&1; { "$@" 3>&- 4>&-; printf "%s" $? >&4; } | (exec <&-) >&3 3>&- 4>&-); exit "${status:-1}"';
const closeAfterBytesScript =
  'bytes=$1; shift; exec 3>&1; status=$(exec 4>&1; { "$@" 3>&- 4>&-; printf "%s" $? >&4; } | head -c "$bytes" >&3 3>&- 4>&-); exit "${status:-1}"';

// Platform: Bun reader.cancel() leaves the child pipe open on macOS, so closing through a POSIX pipe reader delivers EPIPE on both Linux and macOS.
function closedStdoutCommand(
  argv: readonly string[],
  closeAt: number,
): string[] {
  const bytes = Math.floor(closeAt);
  if (bytes <= 0)
    return ["sh", "-c", closeImmediatelyScript, "closed-reader", ...argv];
  return [
    "sh",
    "-c",
    closeAfterBytesScript,
    "closed-reader",
    String(bytes),
    ...argv,
  ];
}

export type SignalAt = {
  readonly ledger: string;
  readonly line: string;
  readonly signal: "SIGTERM" | "SIGINT" | "SIGHUP";
};
export async function spawnBounded(
  argv: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly boundMilliseconds?: number;
    readonly signalAt?: SignalAt | undefined;
    readonly processGroup?: boolean;
    readonly closeStdoutAfterBytes?: number;
  } = {},
): Promise<{
  stdout: string;
  stderr: string;
  exit: number;
  signal?: NodeJS.Signals | number;
  firstByteAt?: number | undefined;
}> {
  const bound = options.boundMilliseconds ?? exitBound;
  const closeAt = options.closeStdoutAfterBytes;
  const commandArgv =
    closeAt === undefined ? [...argv] : closedStdoutCommand(argv, closeAt);
  const useGroup = options.processGroup === true || closeAt !== undefined;
  const streams = {
    stdout: "pipe",
    stderr: "pipe",
    detached: useGroup,
  } as const;
  const placed =
    options.cwd === undefined ? streams : { ...streams, cwd: options.cwd };
  const child = Bun.spawn(
    commandArgv,
    options.env === undefined ? placed : { ...placed, env: { ...options.env } },
  );
  const barrier = options.signalAt;
  const poll = barrier
    ? setInterval(() => {
        const lines = existsSync(barrier.ledger)
          ? readFileSync(barrier.ledger, "utf8").split("\n")
          : [];
        if (!lines.includes(barrier.line)) return;
        clearInterval(poll);
        child.kill(barrier.signal);
      }, 5)
    : undefined;
  let firstByteAt: number | undefined;
  const stdoutChunks: Uint8Array[] = [];
  const stderrChunks: Uint8Array[] = [];
  const drained = Promise.all([
    (async () => {
      for await (const chunk of child.stdout) {
        firstByteAt ??= Date.now();
        stdoutChunks.push(chunk);
      }
    })(),
    (async () => {
      for await (const chunk of child.stderr) stderrChunks.push(chunk);
    })(),
  ]);
  const text = (chunks: Uint8Array[]) =>
    new TextDecoder().decode(Buffer.concat(chunks));
  const finished = await settledWithin(
    Promise.all([child.exited, drained]),
    bound,
  );
  clearInterval(poll);
  if (finished === "expired") {
    killRun(child, useGroup);
    await settledWithin(Promise.all([child.exited, drained]), killedExitBound);
    if (child.exitCode === null && child.signalCode === null)
      throw new Error(
        `${argv.join(" ")} did not exit within ${killedExitBound} ms of SIGKILL, sent when its ${bound} ms bound passed.`,
      );
    throw new BoundPassed(
      `${argv.join(" ")} did not exit within ${bound} ms.`,
      text(stdoutChunks),
      text(stderrChunks),
    );
  }
  const [exit] = finished;
  const stdout = text(stdoutChunks);
  const stderr = text(stderrChunks);
  const signal = child.signalCode;
  return {
    stdout,
    stderr,
    exit,
    ...(signal === null ? {} : { signal }),
    firstByteAt,
  };
}

export function processWatchdog(runs: number): number {
  return runs * exitBound + 10_000;
}

export async function runScenario(
  scenario: string,
  argv: readonly string[],
  env: Readonly<Record<string, string>> = {},
  path = entry,
  signalAt?: SignalAt,
): Promise<ScenarioRun> {
  const run = await spawnBounded([process.execPath, path, scenario, ...argv], {
    env: { ...process.env, ...env },
    signalAt,
  });
  return { ...run, result: resultOf(run.stdout) };
}

const ptyGroupGoneCodes = new Set<unknown>(["ESRCH", "EPERM"]);

function ptyGroupAlive(group: number): boolean {
  try {
    process.kill(-group, 0);
    return true;
  } catch (error) {
    if (ptyGroupGoneCodes.has(Reflect.get(Object(error), "code"))) return false;
    throw error;
  }
}

function waitPtyGroupGone(
  group: number,
  milliseconds: number,
): Promise<boolean> {
  if (!ptyGroupAlive(group)) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (gone: boolean) => {
      clearInterval(poll);
      clearTimeout(timer);
      resolve(gone);
    };
    const poll = setInterval(() => {
      if (!ptyGroupAlive(group)) finish(true);
    }, 5);
    const timer = setTimeout(() => finish(!ptyGroupAlive(group)), milliseconds);
  });
}

async function stopPtyGroup(
  child: Bun.Subprocess,
  label: string,
): Promise<void> {
  signalGroupIfPresent(child.pid, "SIGKILL");
  if (child.exitCode === null && child.signalCode === null)
    child.kill("SIGKILL");
  const exited = await settledWithin(child.exited, killedExitBound);
  const gone = await waitPtyGroupGone(child.pid, killedExitBound);
  if (exited === "expired" || !gone)
    throw new Error(
      `PTY process group ${String(child.pid)} (${label}) did not exit within ${String(killedExitBound)} ms of SIGKILL.`,
    );
}

export async function spawnPtyBounded(
  argv: readonly string[],
  options: {
    readonly cwd?: string;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly boundMilliseconds?: number;
    readonly onOutput?: (
      allOutput: string,
      terminal: NonNullable<Bun.Subprocess["terminal"]>,
    ) => void;
  } = {},
): Promise<{ readonly exitCode: number; readonly output: string }> {
  const bound = options.boundMilliseconds ?? exitBound;
  const label = argv.join(" ");
  const chunks: Uint8Array[] = [];
  const decoder = new TextDecoder();
  let combined = "";
  let callbackError: unknown;
  let markFailed: (() => void) | undefined;
  const failed = new Promise<"failed">((resolve) => {
    markFailed = () => resolve("failed");
  });
  const child = Bun.spawn([...argv], {
    ...(options.cwd === undefined ? {} : { cwd: options.cwd }),
    ...(options.env === undefined ? {} : { env: { ...options.env } }),
    terminal: {
      cols: 80,
      rows: 24,
      data(
        terminal: NonNullable<Bun.Subprocess["terminal"]>,
        data: Uint8Array,
      ) {
        const copy = new Uint8Array(data);
        chunks.push(copy);
        combined += decoder.decode(copy, { stream: true });
        if (callbackError !== undefined) return;
        try {
          options.onOutput?.(combined, terminal);
        } catch (error) {
          callbackError = error;
          markFailed?.();
        }
      },
    },
  });
  try {
    const outcome = await settledWithin(
      Promise.race([child.exited, failed]),
      bound,
    );
    if (outcome === "failed") {
      await stopPtyGroup(child, label);
      throw callbackError;
    }
    if (outcome === "expired") {
      await stopPtyGroup(child, label);
      throw new Error(
        `PTY child ${label} did not exit within ${String(bound)} ms.`,
      );
    }
    const gone = await waitPtyGroupGone(child.pid, killedExitBound);
    if (!gone) await stopPtyGroup(child, label);
    return {
      exitCode: outcome,
      output: new TextDecoder().decode(Buffer.concat(chunks)),
    };
  } finally {
    if (
      (child.exitCode === null && child.signalCode === null) ||
      ptyGroupAlive(child.pid)
    )
      await stopPtyGroup(child, label);
    child.terminal?.close();
  }
}
