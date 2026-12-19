import { accessSync, constants, statSync } from "node:fs";
import type {
  AttachedAddon,
  ProgramExit,
  ProgramRequest,
  ProgramResult,
  ProgramsCapability,
  RecordedEffect,
  RunAddon,
  RunControl,
} from "../../kernel/index.ts";
import { errorCode } from "../../shared/error-code.ts";
import { startFailureResult } from "./start-result.ts";
import { afterDelay } from "./timer.ts";

// Interface: CMD-14: a command that runs a caller-supplied program says so in its
// summary. `supplied` refuses to start a program for a command whose summary
// omits these words.
export const callerProgramDisclosure = "Runs a program supplied by the caller.";

export type ShutdownAttempt = {
  readonly signal: "SIGTERM" | "SIGKILL";
  readonly afterMilliseconds: number;
};

// Interface: Evidence the kernel's ProgramResult cannot carry. Attempts are requests,
// never proof of termination. `groupEmpty` is the observed state of the owned
// process group only: a descendant that left the group is not observed.
export type ProgramDetails = {
  readonly pid: number;
  readonly timedOut: boolean;
  readonly signal: NodeJS.Signals | number | null;
  readonly stdoutTruncated: boolean;
  readonly stderrTruncated: boolean;
  readonly attempts: readonly ShutdownAttempt[];
  readonly groupEmpty: boolean;
};

const details = new WeakMap<object, ProgramDetails>();

export function programDetails(
  result: ProgramResult,
): ProgramDetails | undefined {
  switch (result.kind) {
    case "ran":
      return details.get(result);
    case "not-started":
      return undefined;
    default: {
      const unhandled: never = result;
      return unhandled;
    }
  }
}

// Interface: The most input a command may supply to one program. An engineering
// number with no contract source: room for a secret, a configuration document
// or a prompt, and small enough to copy once when the program starts.
const inputLimitBytes = 1_048_576;
const environmentEntryLimitBytes = 131_071;
const environmentTotalLimitBytes = 524_288;
const environmentEntryOverheadBytes = 9;

const environmentObjectRefusal =
  "A program's environment must be a plain object with own enumerable string data properties; pass a plain record of string values.";
const environmentEntryRefusal =
  "A program's environment keys must be non-empty strings without '=' or NUL, and values must be strings without NUL; pass valid string entries.";
const environmentEntryLimitRefusal = `A program's environment entry is at most ${String(environmentEntryLimitBytes)} UTF-8 bytes; shorten the entry.`;
const environmentTotalLimitRefusal = `A program's environment is at most ${String(environmentTotalLimitBytes)} UTF-8 bytes in total; pass fewer or shorter entries.`;
const workingFolderPathRefusal =
  "A program's working folder must be an absolute path string without NUL; pass an absolute folder path.";
const workingFolderAccessRefusal =
  "A program's working folder must be an existing folder with execute permission; pass an enterable folder path.";
const maxPosixId = 2_147_483_647;
const uidRefusal =
  "A program's uid must be an integer between 1 and 2147483647.";
const gidRefusal =
  "A program's gid must be an integer between 1 and 2147483647.";
const stdioRefusal =
  'A program\'s stdio must be "buffered" or "inherit"; pass one of them or leave it out.';
const inheritInputRefusal =
  "A program with inherited stdio takes no input; drop the input or use buffered stdio.";
const inheritRunRefusal =
  'Only a raw passthrough command run as a process starts a program with inherited stdio; declare stdio: "raw-passthrough" on the command or use buffered stdio.';
const inheritOnceRefusal =
  "A raw passthrough run starts one program with inherited stdio; start any other program with buffered stdio.";

const killObservationMilliseconds = 200;
const pollMilliseconds = 10;

function sleep(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function positive(value: unknown): boolean {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0;
}

const commandProblem =
  "A program needs an absolute executable path and string arguments.";

function requestProblem(request: ProgramRequest): string | undefined {
  if (
    typeof request.executable !== "string" ||
    !request.executable.startsWith("/") ||
    !Array.isArray(request.args) ||
    !request.args.every((arg) => typeof arg === "string")
  )
    return commandProblem;
  if (
    !positive(request.timeoutMilliseconds) ||
    !positive(request.outputLimitBytes) ||
    !positive(request.shutdownMilliseconds)
  )
    return "A program needs a positive timeout, output limit and shutdown budget.";
  return undefined;
}

// Platform: a Uint8Array's own `byteLength` can be shadowed, and instanceof passes
// for Object.create(Uint8Array.prototype). The typed-array prototype's getter
// reads the intrinsic length and throws for anything that is not a typed array.
const typedArrayPrototype: unknown = Object.getPrototypeOf(
  Uint8Array.prototype,
);
function intrinsicByteLength(input: Uint8Array): number | undefined {
  try {
    const length: unknown = Reflect.get(
      Object(typedArrayPrototype),
      "byteLength",
      input,
    );
    return typeof length === "number" ? length : undefined;
  } catch {
    return undefined;
  }
}

function inputProblem(input: unknown): string | undefined {
  if (input === undefined) return undefined;
  const length =
    input instanceof Uint8Array ? intrinsicByteLength(input) : undefined;
  if (length === undefined) return "A program's input must be a Uint8Array.";
  return length > inputLimitBytes
    ? `A program's input is at most ${String(inputLimitBytes)} bytes.`
    : undefined;
}

function stringList(value: unknown): readonly string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const list: string[] = [];
  for (const item of Array.from(value, (entry: unknown) => entry)) {
    if (typeof item !== "string") return undefined;
    list.push(item);
  }
  return Object.freeze(list);
}

function plainEnvironmentObject(value: unknown): object | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  try {
    const prototype: unknown = Object.getPrototypeOf(value);
    return prototype === Object.prototype || prototype === null
      ? value
      : undefined;
  } catch {
    return undefined;
  }
}

function ownEnumerableData(
  descriptor: PropertyDescriptor | undefined,
): PropertyDescriptor | undefined {
  return descriptor !== undefined &&
    descriptor.enumerable === true &&
    !Object.hasOwn(descriptor, "get") &&
    !Object.hasOwn(descriptor, "set") &&
    Object.hasOwn(descriptor, "value")
    ? descriptor
    : undefined;
}

function checkedEnvironmentEntry(
  key: string,
  descriptor: PropertyDescriptor | undefined,
): { readonly key: string; readonly value: string; readonly bytes: number } {
  const data = ownEnumerableData(descriptor);
  if (data === undefined) throw new Error(environmentObjectRefusal);
  const value: unknown = data.value;
  if (
    key.length === 0 ||
    key.includes("=") ||
    key.includes("\0") ||
    typeof value !== "string" ||
    value.includes("\0")
  )
    throw new Error(environmentEntryRefusal);
  const bytes =
    Buffer.byteLength(key, "utf8") + 1 + Buffer.byteLength(value, "utf8");
  if (bytes > environmentEntryLimitBytes)
    throw new Error(environmentEntryLimitRefusal);
  return { key, value, bytes };
}

function environmentDescriptors(
  source: object,
): Record<PropertyKey, PropertyDescriptor> | undefined {
  try {
    const descriptors = Object.getOwnPropertyDescriptors(source);
    return Object.getOwnPropertySymbols(descriptors).length === 0
      ? descriptors
      : undefined;
  } catch {
    return undefined;
  }
}

function checkedEnvironment(
  value: unknown,
): Readonly<Record<string, string>> | undefined {
  if (value === undefined) return undefined;
  const source = plainEnvironmentObject(value);
  if (source === undefined) throw new Error(environmentObjectRefusal);
  const descriptors = environmentDescriptors(source);
  if (descriptors === undefined) throw new Error(environmentObjectRefusal);
  const copy: Record<string, string> = {};
  Object.setPrototypeOf(copy, null);
  let totalBytes = 0;
  for (const key of Object.getOwnPropertyNames(descriptors)) {
    const entry = checkedEnvironmentEntry(key, descriptors[key]);
    totalBytes += entry.bytes + environmentEntryOverheadBytes;
    if (totalBytes > environmentTotalLimitBytes)
      throw new Error(environmentTotalLimitRefusal);
    copy[entry.key] = entry.value;
  }
  return Object.freeze(copy);
}

function checkedWorkingFolder(value: unknown): string | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "string" ||
    !value.startsWith("/") ||
    value.includes("\0")
  )
    throw new Error(workingFolderPathRefusal);
  try {
    if (!statSync(value).isDirectory())
      throw new Error(workingFolderAccessRefusal);
    accessSync(value, constants.X_OK);
  } catch {
    throw new Error(workingFolderAccessRefusal);
  }
  return value;
}

function checkedPosixId(value: unknown, refusal: string): number | undefined {
  if (value === undefined) return undefined;
  if (
    typeof value !== "number" ||
    !Number.isSafeInteger(value) ||
    value < 1 ||
    value > maxPosixId
  )
    throw new Error(refusal);
  return value;
}

// Accepted decision (Nathan, 9 December 2026, 22:21 and 22:28 AEDT; ADR 0005):
// "inherit" is the scoped exception to CMD-14 for a raw passthrough command.
// A buffered program keeps CMD-14: bounded input or a closed stdin, and
// captured output.
type CheckedStdio =
  | { readonly kind: "buffered"; readonly stdin: Uint8Array | "ignore" }
  | { readonly kind: "inherit" };

function checkedStdio(stdio: unknown, input: unknown): CheckedStdio {
  if (stdio === "inherit") {
    if (input !== undefined) throw new Error(inheritInputRefusal);
    return { kind: "inherit" };
  }
  if (stdio !== undefined && stdio !== "buffered")
    throw new Error(stdioRefusal);
  return {
    kind: "buffered",
    stdin: input instanceof Uint8Array ? new Uint8Array(input) : "ignore",
  };
}

function wiring(stdio: CheckedStdio): {
  readonly stdin: Uint8Array | "ignore" | "inherit";
  readonly stdout: "pipe" | "inherit";
  readonly stderr: "pipe" | "inherit";
} {
  switch (stdio.kind) {
    case "buffered":
      return { stdin: stdio.stdin, stdout: "pipe", stderr: "pipe" };
    case "inherit":
      return { stdin: "inherit", stdout: "inherit", stderr: "inherit" };
    default: {
      const unhandled: never = stdio;
      return unhandled;
    }
  }
}

type ExitedProgram = {
  readonly exitCode: number | null;
  readonly signalCode: NodeJS.Signals | number | null;
};

function programExit(child: ExitedProgram): ProgramExit | undefined {
  if (child.signalCode !== null)
    return { kind: "signalled", signal: child.signalCode };
  return child.exitCode === null
    ? undefined
    : { kind: "exited", code: child.exitCode };
}

type CheckedRequest = {
  readonly executable: string;
  readonly args: readonly string[];
  readonly timeoutMilliseconds: number;
  readonly outputLimitBytes: number;
  readonly shutdownMilliseconds: number;
  readonly stdio: CheckedStdio;
  readonly environment: Readonly<Record<string, string>> | undefined;
  readonly workingFolder: string | undefined;
  readonly uid: number | undefined;
  readonly gid: number | undefined;
};

// Interface: Reads each request field once into a frozen own copy, checks that
// copy, and copies the input's bytes, so nothing the caller changes later
// reaches the program. Throws the refusal before any program or admission.
function checkedRequest(request: ProgramRequest): CheckedRequest {
  const read = {
    executable: request.executable,
    args: request.args,
    timeoutMilliseconds: request.timeoutMilliseconds,
    outputLimitBytes: request.outputLimitBytes,
    shutdownMilliseconds: request.shutdownMilliseconds,
  };
  const args = stringList(read.args);
  const stdio: unknown = request.stdio;
  const input: unknown = request.input;
  const environment: unknown = request.environment;
  const workingFolder: unknown = request.workingFolder;
  const uid: unknown = request.uid;
  const gid: unknown = request.gid;
  const problem =
    (args === undefined ? commandProblem : undefined) ??
    requestProblem({ ...read, args: args ?? [] }) ??
    inputProblem(input);
  if (problem) throw new Error(problem);
  const checkedFolder = checkedWorkingFolder(workingFolder);
  const checkedEnv = checkedEnvironment(environment);
  const checkedUid = checkedPosixId(uid, uidRefusal);
  const checkedGid = checkedPosixId(gid, gidRefusal);
  const checkedStreams = checkedStdio(stdio, input);
  return Object.freeze({
    ...read,
    args: args ?? [],
    stdio: checkedStreams,
    environment: checkedEnv,
    workingFolder: checkedFolder,
    uid: checkedUid,
    gid: checkedGid,
  });
}

class OwnedGroup {
  readonly attempts: ShutdownAttempt[] = [];
  readonly pid: number;
  private empty = false;
  private readonly started: number;
  private readonly shutdownMilliseconds: number;
  constructor(pid: number, started: number, shutdownMilliseconds: number) {
    this.pid = pid;
    this.started = started;
    this.shutdownMilliseconds = shutdownMilliseconds;
  }

  gone(): boolean {
    if (this.empty) return true;
    try {
      process.kill(-this.pid, 0);
      return false;
    } catch (error) {
      this.empty = errorCode(error) === "ESRCH";
      return this.empty;
    }
  }

  send(signal: "SIGTERM" | "SIGKILL"): void {
    if (
      this.gone() ||
      this.attempts.some((attempt) => attempt.signal === signal)
    )
      return;
    this.attempts.push({
      signal,
      afterMilliseconds: Math.round(performance.now() - this.started),
    });
    try {
      process.kill(-this.pid, signal);
    } catch {
      return;
    }
  }

  async waitGone(milliseconds: number): Promise<boolean> {
    const until = performance.now() + milliseconds;
    while (!this.gone()) {
      if (performance.now() >= until) return false;
      await sleep(pollMilliseconds);
    }
    return true;
  }

  async stop(limit?: number): Promise<boolean> {
    if (this.gone()) return true;
    this.send("SIGTERM");
    const termAt =
      this.started +
      (this.attempts.find((attempt) => attempt.signal === "SIGTERM")
        ?.afterMilliseconds ?? 0);
    const budget = Math.min(this.shutdownMilliseconds, limit ?? Infinity);
    if (await this.waitGone(termAt + budget - performance.now())) return true;
    this.send("SIGKILL");
    return this.waitGone(killObservationMilliseconds);
  }
}

async function capture(
  stream: ReadableStream<Uint8Array> | undefined,
  limit: number,
  abandon: Promise<void>,
): Promise<{ readonly text: string; readonly truncated: boolean }> {
  if (stream === undefined) return { text: "", truncated: false };
  const reader = stream.getReader();
  const kept: Uint8Array[] = [];
  let size = 0;
  let truncated = false;
  let abandoned = false;
  // Platform: Racing every read against a long-lived promise would retain each chunk
  // and grow memory with the child's output.
  void abandon.then(() => {
    abandoned = true;
    return reader.cancel().catch(() => undefined);
  });
  for (;;) {
    const next = await reader.read().catch(() => undefined);
    if (!next || next.done) {
      if (abandoned) truncated = true;
      break;
    }
    const room = limit - size;
    if (room > 0) {
      const part = next.value.slice(0, room);
      kept.push(part);
      size += part.byteLength;
    }
    if (next.value.byteLength > room) truncated = true;
  }
  const bytes = new Uint8Array(size);
  let offset = 0;
  for (const part of kept) {
    bytes.set(part, offset);
    offset += part.byteLength;
  }
  return { text: new TextDecoder().decode(bytes), truncated };
}

function attachPrograms(run: RunControl): AttachedAddon<ProgramsCapability> {
  const owned = new Set<OwnedGroup>();

  function admissible(request: ProgramRequest): CheckedRequest {
    const checked = checkedRequest(request);
    if (checked.stdio.kind === "inherit" && run.inheritStdio === undefined)
      throw new Error(inheritRunRefusal);
    return checked;
  }

  function claimedStdio(stdio: CheckedStdio): (child: ExitedProgram) => void {
    if (stdio.kind === "buffered") return () => undefined;
    const report = run.inheritStdio?.();
    if (report === undefined) throw new Error(inheritOnceRefusal);
    return (child) => {
      const exit = programExit(child);
      if (exit !== undefined) report(exit);
    };
  }

  function start(request: ProgramRequest): Promise<ProgramResult> {
    try {
      return launch(admissible(request));
    } catch (error) {
      return Promise.reject(
        error instanceof Error ? error : new Error("Invalid program request."),
      );
    }
  }

  function spawnChild(request: CheckedRequest) {
    return Bun.spawn([request.executable, ...request.args], {
      detached: true,
      ...wiring(request.stdio),
      ...(request.environment !== undefined
        ? { env: request.environment }
        : {}),
      ...(request.workingFolder !== undefined
        ? { cwd: request.workingFolder }
        : {}),
      ...(request.uid !== undefined ? { uid: request.uid } : {}),
      ...(request.gid !== undefined ? { gid: request.gid } : {}),
    });
  }

  async function launch(request: CheckedRequest): Promise<ProgramResult> {
    if (run.signal.aborted)
      throw new Error("The run is stopping; no new program starts.");
    const reportExit = claimedStdio(request.stdio);
    const started = performance.now();
    let child: ReturnType<typeof spawnChild>;
    try {
      child = spawnChild(request);
    } catch (error) {
      const failed = startFailureResult(request.executable, error);
      if (failed !== undefined) return failed;
      throw error;
    }
    const group = new OwnedGroup(
      child.pid,
      started,
      request.shutdownMilliseconds,
    );
    owned.add(group);
    let release = () => undefined;
    const abandon = new Promise<void>((resolve) => {
      release = () => {
        resolve();
        return undefined;
      };
    });
    const output = Promise.all([
      capture(child.stdout, request.outputLimitBytes, abandon),
      capture(child.stderr, request.outputLimitBytes, abandon),
    ]);
    let timedOut = false;
    const cancelTimeout = afterDelay(request.timeoutMilliseconds, () => {
      timedOut = true;
      void group.stop();
    });
    await child.exited;
    cancelTimeout();
    reportExit(child);
    const groupEmpty = await group.stop();
    const cancelDrain = afterDelay(request.shutdownMilliseconds, release);
    const [stdout, stderr] = await output;
    cancelDrain();
    if (groupEmpty) owned.delete(group);
    const result: ProgramResult = Object.freeze({
      kind: "ran",
      stdout: stdout.text,
      stderr: stderr.text,
      exitCode: child.exitCode,
      terminationConfirmed: groupEmpty,
      outputTruncated: stdout.truncated || stderr.truncated,
    });
    details.set(
      result,
      Object.freeze({
        pid: child.pid,
        timedOut,
        signal: child.signalCode,
        stdoutTruncated: stdout.truncated,
        stderrTruncated: stderr.truncated,
        attempts: Object.freeze([...group.attempts]),
        groupEmpty,
      }),
    );
    return result;
  }

  const capability: ProgramsCapability = Object.freeze({
    inspect: start,
    supplied(request: ProgramRequest) {
      return run.summary.includes(callerProgramDisclosure)
        ? start(request)
        : Promise.reject(
            new Error("The command summary does not disclose caller programs."),
          );
    },
    domain<Effect extends string>(effect: RecordedEffect<Effect>) {
      return Object.freeze({
        effect: effect.effect,
        start(request: ProgramRequest) {
          if (effect.runId !== run.runId)
            return Promise.reject(
              new Error("The recorded effect belongs to another run."),
            );
          let checked: CheckedRequest;
          try {
            checked = admissible(request);
          } catch (error) {
            return Promise.reject(
              error instanceof Error
                ? error
                : new Error("Invalid program request."),
            );
          }
          return effect.admitStart(run.runId, effect.effect, () =>
            launch(checked),
          );
        },
      });
    },
  });

  return {
    capability,
    async settle(limit?: number) {
      const groups = [...owned];
      const stopped = await Promise.all(
        groups.map((group) => group.stop(limit)),
      );
      groups.forEach((group, index) => {
        if (stopped[index]) owned.delete(group);
      });
      return stopped.every(Boolean);
    },
    killNow() {
      for (const group of owned) group.send("SIGKILL");
    },
  };
}

export function programsAddon(): RunAddon<ProgramsCapability> {
  return { attach: attachPrograms };
}
