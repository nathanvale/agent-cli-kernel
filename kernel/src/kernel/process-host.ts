import { openSync, writeSync } from "node:fs";
import { ReadStream } from "node:tty";
import type {
  ProcessExit,
  ProcessHost,
  ProcessStream,
  StopSignal,
  TerminalAdapter,
  WriteResult,
} from "./process-types.ts";

export const stopBoundMilliseconds = 450;

export function stopCode(signal: StopSignal): number {
  return signal === "SIGINT" ? 130 : 143;
}

const encoder = new TextEncoder();
const maxQueuedChunks = 64;
const maxQueuedBytes = 65_536;
const drainMilliseconds = 500;

export type TtyStream = {
  setRawMode(mode: boolean): unknown;
  pause(): unknown;
  resume(): unknown;
  ref(): unknown;
  unref(): unknown;
  on(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  on(event: "end" | "close", listener: () => void): unknown;
  off(event: "data", listener: (chunk: Buffer | string) => void): unknown;
  off(event: "end" | "close", listener: () => void): unknown;
};

export type TtyTerminalIo = {
  readonly size: () => { readonly columns: number; readonly rows: number };
  readonly openStream: () => TtyStream;
  readonly write: (bytes: Uint8Array) => void;
};

export function ttyTerminalFor(io: TtyTerminalIo): TerminalAdapter {
  let reader: TtyStream | undefined;
  let entered = false;
  let lastLines = 0;

  function ensureStream(): TtyStream {
    reader ??= io.openStream();
    return reader;
  }

  function write(text: string): void {
    io.write(encoder.encode(text));
  }

  function ignoreClosedTerminal(action: () => void): void {
    try {
      action();
    } catch {
      return;
    }
  }

  function leave(): void {
    const activeReader = reader;
    const wasEntered = entered;
    entered = false;
    lastLines = 0;
    ignoreClosedTerminal(() => {
      if (wasEntered) activeReader?.setRawMode(false);
    });
    ignoreClosedTerminal(() => {
      if (wasEntered) io.write(encoder.encode("\x1b[?25h"));
    });
    ignoreClosedTerminal(() => {
      // Platform: Reusing one paused, unref'd ReadStream across menus avoids
      // Bun 1.4.4's closeSync deadlock after destroy() and second-ReadStream
      // read starvation on /dev/tty.
      activeReader?.pause();
      activeReader?.unref();
    });
  }

  return {
    size: () => io.size(),
    enter() {
      if (entered) return;
      const stream = ensureStream();
      stream.ref();
      stream.setRawMode(true);
      entered = true;
      write("\x1b[?25l");
    },
    leave,
    keys(signal) {
      return {
        [Symbol.asyncIterator]() {
          const stream = ensureStream();
          const queued: Uint8Array[] = [];
          let queuedBytes = 0;
          let backpressured = false;
          const waiters: ((value: IteratorResult<Uint8Array>) => void)[] = [];
          let closed = signal.aborted;

          const finish = () => {
            if (closed) return;
            closed = true;
            queued.length = 0;
            queuedBytes = 0;
            backpressured = false;
            stream.off("data", onData);
            stream.off("end", finish);
            stream.off("close", finish);
            signal.removeEventListener("abort", finish);
            ignoreClosedTerminal(() => {
              stream.pause();
            });
            while (waiters.length > 0) {
              const resolve = waiters.shift();
              resolve?.({ done: true, value: undefined });
            }
          };

          const pauseIfFull = () => {
            if (backpressured) return;
            if (
              queued.length >= maxQueuedChunks ||
              queuedBytes >= maxQueuedBytes
            ) {
              backpressured = true;
              stream.pause();
            }
          };

          const enqueue = (bytes: Uint8Array) => {
            const available = maxQueuedBytes - queuedBytes;
            if (queued.length < maxQueuedChunks && available > 0) {
              const accepted =
                bytes.byteLength <= available
                  ? bytes
                  : bytes.subarray(0, available);
              queued.push(accepted);
              queuedBytes += accepted.byteLength;
            }
            pauseIfFull();
          };

          const onData = (chunk: Buffer | string) => {
            if (closed) return;
            const bytes =
              typeof chunk === "string"
                ? encoder.encode(chunk)
                : new Uint8Array(chunk);
            if (bytes.byteLength === 0) return;
            const waiter = waiters.shift();
            if (waiter) {
              waiter({ done: false, value: bytes });
              return;
            }
            enqueue(bytes);
          };

          if (!closed) {
            stream.on("data", onData);
            stream.on("end", finish);
            stream.on("close", finish);
            signal.addEventListener("abort", finish, { once: true });
            stream.resume();
          }

          return {
            next() {
              if (closed || signal.aborted) {
                finish();
                return Promise.resolve({ done: true, value: undefined });
              }
              const next = queued.shift();
              if (next !== undefined) {
                queuedBytes -= next.byteLength;
                if (
                  backpressured &&
                  queued.length < maxQueuedChunks &&
                  queuedBytes < maxQueuedBytes
                ) {
                  backpressured = false;
                  stream.resume();
                }
                return Promise.resolve({ done: false, value: next });
              }
              return new Promise<IteratorResult<Uint8Array>>((resolve) => {
                waiters.push(resolve);
              });
            },
            return() {
              finish();
              return Promise.resolve({ done: true, value: undefined });
            },
          };
        },
      };
    },
    draw(lines) {
      const prefix =
        lastLines > 1 ? `\x1b[${String(lastLines - 1)}A\r\x1b[J` : "\r\x1b[J";
      write(`${prefix}${lines.join("\r\n")}`);
      lastLines = lines.length;
    },
  };
}

function ttyTerminal(): TerminalAdapter {
  let fd: number | undefined;
  function open(): number {
    if (fd === undefined) fd = openSync("/dev/tty", "r+");
    return fd;
  }
  return ttyTerminalFor({
    size: () => ({
      columns: process.stdout.columns ?? 80,
      rows: process.stdout.rows ?? 24,
    }),
    openStream: () => new ReadStream(open()),
    write: (bytes) => {
      writeSync(open(), bytes);
    },
  });
}

type HostSubscription = {
  signal: ((signal: StopSignal) => void) | undefined;
  crash: ((error: unknown) => void) | undefined;
};

type WaitingShutdown = {
  readonly kind: "waiting";
  code: number;
  crashed: boolean;
  readonly ready: Set<HostSubscription>;
  cancelTimer: () => void;
  immediate: boolean;
};

type ShutdownState =
  | { readonly kind: "idle" }
  | WaitingShutdown
  | { readonly kind: "exited" };

export type ProcessHostRuntime = {
  readonly install: (handlers: {
    readonly onSignal: (signal: StopSignal) => void;
    readonly onCrash: (error: unknown) => void;
  }) => void;
  readonly uninstall: () => void;
  readonly exit: (code: number) => void;
  readonly setTimer: (fire: () => void, milliseconds: number) => () => void;
  readonly stopBoundMilliseconds: number;
};

export type ProcessHostRegistration = {
  readonly onSignal: (listener: (signal: StopSignal) => void) => void;
  readonly onCrash: (listener: (error: unknown) => void) => void;
  readonly release: () => void;
  readonly requestExit: (exit: ProcessExit) => void;
};

export function createProcessHostGroup(runtime: ProcessHostRuntime): {
  readonly shuttingDown: () => boolean;
  readonly create: () => ProcessHostRegistration;
} {
  const subscribers = new Set<HostSubscription>();
  let installed = false;
  let delivering = false;
  let shutdown: ShutdownState = { kind: "idle" };

  function finishExit(): void {
    if (shutdown.kind !== "waiting") return;
    const code = shutdown.crashed ? 1 : shutdown.code;
    const cancelTimer = shutdown.cancelTimer;
    shutdown = { kind: "exited" };
    cancelTimer();
    runtime.exit(code);
  }

  function allSubscribedReady(waiting: WaitingShutdown): boolean {
    if (subscribers.size === 0) return waiting.ready.size > 0;
    for (const subscriber of subscribers) {
      if (!waiting.ready.has(subscriber)) return false;
    }
    return true;
  }

  function maybeExit(): void {
    if (shutdown.kind !== "waiting") return;
    if (shutdown.immediate || allSubscribedReady(shutdown)) finishExit();
  }

  function beginWaiting(code: number, crashed: boolean): WaitingShutdown {
    const cancelTimer = runtime.setTimer(
      finishExit,
      runtime.stopBoundMilliseconds,
    );
    const waiting: WaitingShutdown = {
      kind: "waiting",
      code,
      crashed,
      ready: new Set(),
      cancelTimer,
      immediate: false,
    };
    shutdown = waiting;
    return waiting;
  }

  function dispatchToSubscribers(
    deliver: (subscriber: HostSubscription) => void,
  ): void {
    delivering = true;
    try {
      for (const subscriber of [...subscribers]) deliver(subscriber);
    } finally {
      delivering = false;
    }
    maybeExit();
  }

  function dispatchSignal(signal: StopSignal): void {
    if (shutdown.kind === "exited") return;
    const code = stopCode(signal);
    if (shutdown.kind === "idle") {
      beginWaiting(code, false);
    } else if (!shutdown.crashed) {
      shutdown.code = code;
    }
    dispatchToSubscribers((subscriber) => subscriber.signal?.(signal));
  }

  function dispatchCrash(error: unknown): void {
    if (shutdown.kind === "exited") return;
    if (shutdown.kind === "idle") {
      beginWaiting(1, true);
    } else if (!shutdown.crashed) {
      shutdown.crashed = true;
      shutdown.code = 1;
      shutdown.ready.clear();
      shutdown.cancelTimer();
      shutdown.cancelTimer = runtime.setTimer(
        finishExit,
        runtime.stopBoundMilliseconds,
      );
    }
    dispatchToSubscribers((subscriber) => subscriber.crash?.(error));
  }

  function subscribe(subscriber: HostSubscription): void {
    subscribers.add(subscriber);
    if (installed) return;
    installed = true;
    runtime.install({
      onSignal: dispatchSignal,
      onCrash: dispatchCrash,
    });
  }

  function release(subscriber: HostSubscription): void {
    subscriber.signal = undefined;
    subscriber.crash = undefined;
    subscribers.delete(subscriber);
    if (installed && subscribers.size === 0) {
      installed = false;
      runtime.uninstall();
    }
    if (shutdown.kind === "waiting") {
      shutdown.ready.delete(subscriber);
      if (subscribers.size === 0 && shutdown.ready.size === 0) {
        shutdown.cancelTimer();
        shutdown = { kind: "idle" };
        return;
      }
      if (!delivering) maybeExit();
    }
  }

  function applyExit(
    waiting: WaitingShutdown,
    subscriber: HostSubscription,
    exit: ProcessExit,
  ): void {
    switch (exit.kind) {
      case "stopped": {
        if (!waiting.crashed) waiting.code = exit.code;
        waiting.ready.add(subscriber);
        return;
      }
      case "crashed": {
        waiting.crashed = true;
        waiting.code = 1;
        waiting.ready.add(subscriber);
        return;
      }
      case "immediate-stop": {
        if (!waiting.crashed) waiting.code = exit.code;
        waiting.immediate = true;
        waiting.ready.add(subscriber);
        return;
      }
      case "immediate-crash": {
        waiting.crashed = true;
        waiting.code = 1;
        waiting.immediate = true;
        waiting.ready.add(subscriber);
        return;
      }
      default: {
        const unhandled: never = exit;
        return unhandled;
      }
    }
  }

  function requestExit(subscriber: HostSubscription, exit: ProcessExit): void {
    if (shutdown.kind === "exited") return;
    const isCrash = exit.kind === "crashed" || exit.kind === "immediate-crash";
    const waiting =
      shutdown.kind === "waiting"
        ? shutdown
        : beginWaiting(isCrash ? 1 : exit.code, isCrash);
    applyExit(waiting, subscriber, exit);
    if (!delivering) maybeExit();
  }

  return {
    shuttingDown(): boolean {
      return shutdown.kind !== "idle";
    },
    create(): ProcessHostRegistration {
      const subscriber: HostSubscription = {
        signal: undefined,
        crash: undefined,
      };
      return {
        onSignal(listener) {
          subscriber.signal = listener;
          subscribe(subscriber);
        },
        onCrash(listener) {
          subscriber.crash = listener;
          subscribe(subscriber);
        },
        release() {
          release(subscriber);
        },
        requestExit(exit) {
          requestExit(subscriber, exit);
        },
      };
    },
  };
}

const ignoreWriteError = () => undefined;
let activeHandlers:
  | {
      readonly onInterrupt: () => void;
      readonly onTerminate: () => void;
      readonly onUncaught: (error: unknown) => void;
    }
  | undefined;

const defaultHostGroup = createProcessHostGroup({
  install(handlers) {
    const bound = {
      onInterrupt: () => handlers.onSignal("SIGINT"),
      onTerminate: () => handlers.onSignal("SIGTERM"),
      onUncaught: (error: unknown) => handlers.onCrash(error),
    };
    activeHandlers = bound;
    process.stdout.on("error", ignoreWriteError);
    process.stderr.on("error", ignoreWriteError);
    process.on("SIGINT", bound.onInterrupt);
    process.on("SIGTERM", bound.onTerminate);
    process.on("uncaughtException", bound.onUncaught);
    process.on("unhandledRejection", bound.onUncaught);
  },
  uninstall() {
    const bound = activeHandlers;
    if (!bound) return;
    activeHandlers = undefined;
    process.stdout.off("error", ignoreWriteError);
    process.stderr.off("error", ignoreWriteError);
    process.off("SIGINT", bound.onInterrupt);
    process.off("SIGTERM", bound.onTerminate);
    process.off("uncaughtException", bound.onUncaught);
    process.off("unhandledRejection", bound.onUncaught);
  },
  exit(code) {
    process.exit(code);
  },
  setTimer(fire, milliseconds) {
    const timer = setTimeout(fire, milliseconds);
    return () => clearTimeout(timer);
  },
  stopBoundMilliseconds,
});

function errorCodeOf(error: unknown): string {
  if (typeof error === "object" && error !== null) {
    const code: unknown = Reflect.get(error, "code");
    if (typeof code === "string" && code.length > 0) return code;
  }
  return "UNKNOWN";
}

export function classifyWriteError(
  stream: ProcessStream,
  error: unknown,
): Exclude<WriteResult, { readonly kind: "written" }> {
  const code = errorCodeOf(error);
  return code === "EPIPE"
    ? { kind: "reader-closed" }
    : { kind: "failed", stream, code };
}

export function processHost(): ProcessHost {
  const registration = defaultHostGroup.create();
  return {
    write(stream, bytes) {
      const target = stream === "stdout" ? process.stdout : process.stderr;
      return new Promise((resolve) => {
        try {
          target.write(bytes, (error) =>
            resolve(
              error ? classifyWriteError(stream, error) : { kind: "written" },
            ),
          );
        } catch (error) {
          resolve(classifyWriteError(stream, error));
        }
      });
    },
    exit(code) {
      process.exit(code);
    },
    exitWhenDrained(code) {
      if (defaultHostGroup.shuttingDown()) return;
      process.exitCode = code;
      setTimeout(() => {
        if (!defaultHostGroup.shuttingDown()) process.exit(code);
      }, drainMilliseconds).unref();
    },
    requestExit: registration.requestExit,
    onSignal: registration.onSignal,
    onCrash: registration.onCrash,
    release: registration.release,
    now: () => performance.now(),
    terminal() {
      return process.stdin.isTTY === true && process.stdout.isTTY === true
        ? ttyTerminal()
        : undefined;
    },
    env: {
      COLUMNS: process.env.COLUMNS,
      NO_OSC_STATUS: process.env.NO_OSC_STATUS,
    },
    stderrIsTerminal: process.stderr.isTTY === true,
  };
}
