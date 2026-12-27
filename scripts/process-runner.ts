import { basename, delimiter, dirname } from "node:path";

export const repositoryLocation: readonly string[] = [
  "GIT_DIR",
  "GIT_WORK_TREE",
  "GIT_INDEX_FILE",
  "GIT_OBJECT_DIRECTORY",
  "GIT_ALTERNATE_OBJECT_DIRECTORIES",
  "GIT_COMMON_DIR",
];

export function withoutRepositoryLocation(
  env: Readonly<Record<string, string | undefined>>,
): Record<string, string | undefined> {
  return Object.fromEntries(
    Object.entries(env).filter(([name]) => !repositoryLocation.includes(name)),
  );
}

// Platform: `bun run` prepends the caller's node_modules/.bin folders to PATH,
// and a git hook exports the caller's repository location. Drop both so a
// child process sees only what its own tree installs, and finds its
// repository from its own folder.
const ownTools = {
  ...withoutRepositoryLocation(process.env),
  PATH: (process.env.PATH ?? "")
    .split(delimiter)
    .filter(
      (entry) =>
        basename(entry) !== ".bin" ||
        basename(dirname(entry)) !== "node_modules",
    )
    .join(delimiter),
};

const defaultGraceMilliseconds = 2_000;
// Platform: The child's group has no live process to signal. ESRCH: every member is
// reaped. EPERM: macOS answers it when every member left is a zombie.
const groupGone = new Set<unknown>(["ESRCH", "EPERM"]);

export type Finished = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly signalCode: NodeJS.Signals | number | null;
  readonly timedOut: boolean;
};

export type Child = {
  readonly pid: number;
  readonly signal: (signal: "SIGTERM" | "SIGINT" | "SIGHUP") => void;
  readonly stop: () => void;
  readonly finished: Promise<Finished>;
};

export function startChild(
  argv: readonly string[],
  {
    cwd,
    env = ownTools,
    ownGroup = true,
    limitMilliseconds,
    graceMilliseconds = defaultGraceMilliseconds,
  }: {
    readonly cwd?: string | undefined;
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly ownGroup?: boolean;
    readonly limitMilliseconds?: number | undefined;
    readonly graceMilliseconds?: number;
  } = {},
): Child {
  const streams = {
    env: { ...env },
    stdout: "pipe",
    stderr: "pipe",
    detached: ownGroup,
  } as const;
  const child = Bun.spawn(
    [...argv],
    cwd === undefined ? streams : { ...streams, cwd },
  );
  const send = (signal: "SIGTERM" | "SIGKILL") => {
    if (!ownGroup) {
      child.kill(signal);
      return;
    }
    try {
      process.kill(-child.pid, signal);
    } catch (error) {
      if (!groupGone.has(Reflect.get(Object(error), "code"))) throw error;
    }
  };
  let stopped = false;
  let markStopped = () => {};
  const stopRequested = new Promise<void>((resolve) => {
    markStopped = resolve;
  });
  let escalation: ReturnType<typeof setTimeout> | undefined;
  const stop = () => {
    if (stopped) return;
    stopped = true;
    markStopped();
    if (graceMilliseconds <= 0) send("SIGKILL");
    else {
      send("SIGTERM");
      escalation = setTimeout(() => send("SIGKILL"), graceMilliseconds);
    }
  };
  let timedOut = false;
  const limit =
    limitMilliseconds === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          stop();
        }, limitMilliseconds);
  const collect = (stream: ReadableStream<Uint8Array>) => {
    const chunks: Uint8Array[] = [];
    const closed = (async () => {
      for await (const chunk of stream) chunks.push(chunk);
    })();
    return {
      closed,
      text: () => new TextDecoder().decode(Buffer.concat(chunks)),
    };
  };
  const out = collect(child.stdout);
  const err = collect(child.stderr);
  const finished = (async (): Promise<Finished> => {
    try {
      await Promise.race([
        Promise.all([out.closed, err.closed, child.exited]),
        stopRequested.then(() => child.exited),
      ]);
      if (stopped && ownGroup) send("SIGKILL");
      return {
        stdout: out.text(),
        stderr: err.text(),
        exitCode: await child.exited,
        signalCode: child.signalCode,
        timedOut,
      };
    } finally {
      clearTimeout(limit);
      clearTimeout(escalation);
    }
  })();
  return {
    pid: child.pid,
    signal: (signal) => child.kill(signal),
    stop,
    finished,
  };
}

const maxStepLimitSeconds = 2_147_483;

export function stepLimitMilliseconds(
  env: Readonly<Record<string, string | undefined>>,
  variable: string,
  defaultSeconds: number,
): number {
  const given = Object.hasOwn(env, variable) ? env[variable] : undefined;
  if (given === undefined || given === "") return defaultSeconds * 1000;
  const seconds = Number(given);
  if (
    !Number.isFinite(seconds) ||
    seconds <= 0 ||
    seconds > maxStepLimitSeconds
  )
    throw new Error(
      `${variable} is '${given.replaceAll("'", "'\\''")}'. Repair: set it to a positive number of seconds up to ${maxStepLimitSeconds}, or unset it for ${defaultSeconds} s.`,
    );
  return seconds * 1000;
}

export async function runWithOwnTools(
  argv: readonly string[],
  cwd: string,
  tracker: { stop?: () => void },
  {
    limitMilliseconds,
    extraEnv,
  }: {
    readonly limitMilliseconds?: number | undefined;
    readonly extraEnv?:
      | Readonly<Record<string, string | undefined>>
      | undefined;
  } = {},
) {
  const env =
    extraEnv === undefined
      ? ownTools
      : Object.fromEntries(
          Object.entries({ ...ownTools, ...extraEnv }).filter(
            ([, value]) => value !== undefined,
          ),
        );
  const child = startChild(argv, { cwd, env, limitMilliseconds });
  tracker.stop = child.stop;
  try {
    const { stdout, stderr, exitCode, signalCode, timedOut } =
      await child.finished;
    return { exitCode, signalCode, timedOut, output: stdout + stderr };
  } finally {
    delete tracker.stop;
  }
}
