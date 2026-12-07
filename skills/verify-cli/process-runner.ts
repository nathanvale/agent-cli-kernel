import type { Subprocess } from "bun";
import type { Environment } from "./helper/cli.ts";
import { scenarioTimeLimit } from "./helper/place.ts";

export type Limits = {
  readonly probeMilliseconds: number;
  readonly commandMilliseconds: number;
  readonly driveMilliseconds: number;
  readonly graceMilliseconds: number;
  readonly outputBytes: number;
};

export const defaultLimits: Limits = {
  probeMilliseconds: 60_000,
  commandMilliseconds: 600_000,
  driveMilliseconds: scenarioTimeLimit * 2,
  graceMilliseconds: 10_000,
  outputBytes: 8_388_608,
};

export type Ran = {
  readonly exitCode: number | null;
  readonly signal: string | null;
  readonly stdout: string;
  readonly stderr: string;
  readonly timedOut: boolean;
  readonly truncated: boolean;
};

export type OutputCut = "character" | "bytes";

export type Spawn = (
  args: readonly string[],
  cwd: string,
  milliseconds: number,
  outputBytes?: number,
  graceMilliseconds?: number,
  cut?: OutputCut,
) => Promise<Ran>;

export type StopSignal = "SIGTERM" | "SIGINT";

export type { Environment };

export type ProcessRunner = {
  readonly spawn: Spawn;
  readonly spawnWith: (added: Environment) => Spawn;
  readonly forwardStops: (
    listen?: (signal: NodeJS.Signals, stop: () => void) => unknown,
  ) => void;
  readonly stopped: () => StopSignal | undefined;
};

function wholeCharacters(bytes: Buffer): Buffer {
  let lead = bytes.length - 1;
  while (
    lead > 0 &&
    bytes.length - lead < 4 &&
    ((bytes[lead] ?? 0) & 0xc0) === 0x80
  )
    lead -= 1;
  const first = bytes[lead] ?? 0;
  const width = first >= 0xf0 ? 4 : first >= 0xe0 ? 3 : first >= 0xc0 ? 2 : 1;
  return lead + width > bytes.length ? bytes.subarray(0, lead) : bytes;
}

async function capped(
  stream: ReadableStream<Uint8Array>,
  limit: number,
  done: Promise<unknown>,
  cut: OutputCut,
) {
  const reader = stream.getReader();
  const kept: Uint8Array[] = [];
  let size = 0;
  void done.then(() => reader.cancel().catch(() => undefined));
  for (;;) {
    const next = await reader.read().catch(() => undefined);
    if (next === undefined || next.done) break;
    const room = limit - size;
    if (room > 0) kept.push(next.value.slice(0, room));
    size += next.value.byteLength;
  }
  const truncated = size > limit;
  const bytes = Buffer.concat(kept);
  return {
    text: new TextDecoder().decode(
      truncated && cut === "character" ? wholeCharacters(bytes) : bytes,
    ),
    truncated,
  };
}

function afterDelay(milliseconds: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const passed = new Promise<void>((done) => {
    timer = setTimeout(done, milliseconds);
  });
  return { passed, cancel: () => clearTimeout(timer) };
}

function signalGroup(child: Subprocess, signal: NodeJS.Signals): void {
  try {
    process.kill(-child.pid, signal);
  } catch {
    child.kill(signal);
  }
}

const emptyRan: Ran = {
  exitCode: null,
  signal: null,
  stdout: "",
  stderr: "",
  timedOut: false,
  truncated: false,
};

export function stopExit(signal: StopSignal | undefined): number | undefined {
  return signal === "SIGTERM" ? 143 : signal === "SIGINT" ? 130 : undefined;
}

export function processRunner(
  env: Environment,
  limits: Limits = defaultLimits,
): ProcessRunner {
  const running = new Set<Subprocess>();
  let received: StopSignal | undefined;
  const spawnIn = async (
    added: Environment,
    ...[
      args,
      cwd,
      ms,
      outputBytes,
      graceMs,
      cut = "character",
    ]: Parameters<Spawn>
  ): Promise<Ran> => {
    if (received !== undefined) return emptyRan;
    const grace = graceMs ?? limits.graceMilliseconds;
    const child = Bun.spawn([process.execPath, ...args], {
      cwd,
      env: { ...env, ...added },
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      detached: true,
    });
    running.add(child);
    let timedOut = false;
    const term = afterDelay(ms);
    const kill = afterDelay(ms + grace);
    void term.passed.then(() => {
      timedOut = true;
      signalGroup(child, "SIGTERM");
    });
    void kill.passed.then(() => {
      signalGroup(child, "SIGKILL");
    });
    void child.exited.then(() => {
      term.cancel();
      kill.cancel();
    });
    const drain = child.exited.then(() => afterDelay(grace));
    const drained = drain.then((delay) => delay.passed);
    const [stdout, stderr] = await Promise.all([
      capped(child.stdout, outputBytes ?? limits.outputBytes, drained, cut),
      capped(child.stderr, outputBytes ?? limits.outputBytes, drained, cut),
    ]);
    await child.exited;
    signalGroup(child, "SIGKILL");
    (await drain).cancel();
    term.cancel();
    kill.cancel();
    running.delete(child);
    return {
      exitCode: child.exitCode,
      signal: child.signalCode === null ? null : String(child.signalCode),
      stdout: stdout.text,
      stderr: stderr.text,
      timedOut,
      truncated: stdout.truncated || stderr.truncated,
    };
  };
  const spawnWith =
    (added: Environment): Spawn =>
    (...given) =>
      spawnIn(added, ...given);
  const spawn = spawnWith({});
  const forwardStops: ProcessRunner["forwardStops"] = (
    listen = (signal, stop) => {
      process.on(signal, stop);
    },
  ) => {
    for (const signal of ["SIGTERM", "SIGINT"] as const)
      listen(signal, () => {
        received ??= signal;
        for (const child of running) signalGroup(child, "SIGTERM");
        setTimeout(() => {
          for (const child of running) signalGroup(child, "SIGKILL");
        }, limits.graceMilliseconds).unref();
      });
  };
  return { spawn, spawnWith, forwardStops, stopped: () => received };
}
