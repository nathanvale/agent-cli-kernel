const processGone = new Set<unknown>(["ESRCH"]);
const groupGone = new Set<unknown>(["ESRCH", "EPERM"]);

function sendUnlessGone(
  target: number,
  signal: NodeJS.Signals | 0,
  gone: ReadonlySet<unknown>,
): boolean {
  try {
    process.kill(target, signal);
    return true;
  } catch (error) {
    if (gone.has(Reflect.get(Object(error), "code"))) return false;
    throw error;
  }
}

export function signalIfPresent(pid: number, signal: NodeJS.Signals): boolean {
  return sendUnlessGone(pid, signal, processGone);
}

export function signalGroupIfPresent(
  group: number,
  signal: NodeJS.Signals,
): boolean {
  return sendUnlessGone(-group, signal, groupGone);
}

export function pidPresent(pid: number): boolean {
  return sendUnlessGone(pid, 0, processGone);
}

// Platform: macOS answers EPERM for a group whose killed members are not yet
// reaped, while signal 0 to one of those members still succeeds.
export function waitGone(
  alive: () => boolean,
  milliseconds: number,
): Promise<boolean> {
  if (!alive()) return Promise.resolve(true);
  return new Promise((resolve) => {
    const finish = (gone: boolean) => {
      clearInterval(poll);
      clearTimeout(timer);
      resolve(gone);
    };
    const poll = setInterval(() => {
      if (!alive()) finish(true);
    }, 5);
    const timer = setTimeout(() => finish(!alive()), milliseconds);
  });
}
