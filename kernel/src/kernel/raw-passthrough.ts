import { constants } from "node:os";
import type { CapabilitySelection } from "./capabilities.ts";
import type { ProcessHost, ProgramExit, RunControl } from "./process-types.ts";
import type { Envelope } from "./types.ts";
import { record } from "./validation/primitives.ts";

// Accepted decision (Nathan, 9 December 2026, 22:21 and 22:28 AEDT; ADR 0005):
// a raw passthrough command hands the CLI's own stdin, stdout and stderr to
// one program, a scoped exception to CMD-14. Every other command keeps the
// kernel's envelope on stdout and CMD-14 unchanged.
export type CommandStdio = "envelope" | "raw-passthrough";

export type StdioFor<C extends CapabilitySelection> = C extends {
  readonly programs: true;
}
  ? { readonly stdio?: CommandStdio | undefined }
  : { readonly stdio?: "envelope" | undefined };

const stdioKey = "stdio";

function declaredStdio(declaration: object, identity: unknown): CommandStdio {
  const descriptor = Object.getOwnPropertyDescriptor(declaration, stdioKey);
  const stdio: unknown = descriptor?.value;
  const data = descriptor === undefined || Object.hasOwn(descriptor, "value");
  if (data && (stdio === undefined || stdio === "envelope")) return "envelope";
  if (data && stdio === "raw-passthrough") return "raw-passthrough";
  throw new Error(
    `${String(identity)}: stdio must be "envelope" or "raw-passthrough", or be left undefined.`,
  );
}

export function checkedCommandStdio(
  declaration: { readonly capabilities?: unknown },
  identity: unknown,
): CommandStdio {
  const stdio = declaredStdio(declaration, identity);
  const capabilities = declaration.capabilities;
  if (
    stdio === "raw-passthrough" &&
    !(record(capabilities) && capabilities.programs === true)
  )
    throw new Error(
      `${String(identity)}: a raw passthrough command must declare capabilities.programs.`,
    );
  return stdio;
}

const rawPassthroughCommands = new WeakSet<object>();

export function recordStdio(declaration: object, stdio: CommandStdio): void {
  if (stdio === "raw-passthrough") rawPassthroughCommands.add(declaration);
}

export function validateStdio(declaration: {
  readonly commandIdentity: string;
  readonly capabilities: CapabilitySelection;
}): void {
  recordStdio(
    declaration,
    checkedCommandStdio(declaration, declaration.commandIdentity),
  );
}

const generalFailure = 1;
const highestExitCode = 255;
const signalBase = 128;

function signalNumber(signal: unknown): number | undefined {
  const number: unknown =
    typeof signal === "string"
      ? Reflect.get(constants.signals, signal)
      : signal;
  return typeof number === "number" &&
    Number.isInteger(number) &&
    number >= 1 &&
    number < signalBase
    ? number
    : undefined;
}

function exitStatusOf(exit: ProgramExit): number {
  switch (exit.kind) {
    case "exited":
      return Number.isInteger(exit.code) &&
        exit.code >= 0 &&
        exit.code <= highestExitCode
        ? exit.code
        : generalFailure;
    case "signalled": {
      const number = signalNumber(exit.signal);
      return number === undefined ? generalFailure : signalBase + number;
    }
    default: {
      const unhandled: never = exit;
      return unhandled;
    }
  }
}

// Interface: One raw passthrough run's claim on the CLI's own stdio.
// `exitStatus` is the claimed program's reported exit as a process exit
// status (its exit code, or 128 plus its signal number), 1 for a report that
// is neither, and undefined until an exit is reported.
export type RawPassthroughRun = {
  readonly inheritStdio: NonNullable<RunControl["inheritStdio"]>;
  readonly exitStatus: () => number | undefined;
};

function rawPassthroughRun(): RawPassthroughRun {
  let claimed = false;
  let status: number | undefined;
  return {
    inheritStdio() {
      if (claimed) return undefined;
      claimed = true;
      return (exit) => {
        status = exitStatusOf(exit);
      };
    },
    exitStatus: () => status,
  };
}

// Interface: "offered" by a process run, which owns the CLI's stdio.
// "withheld" by an in-process run, whose stdio belongs to its host.
export type RawPassthroughOffer = "offered" | "withheld";

export function rawPassthroughFor(
  command: object | undefined,
  offer: RawPassthroughOffer,
): RawPassthroughRun | undefined {
  switch (offer) {
    case "withheld":
      return undefined;
    case "offered":
      return command !== undefined && rawPassthroughCommands.has(command)
        ? rawPassthroughRun()
        : undefined;
    default: {
      const unhandled: never = offer;
      return unhandled;
    }
  }
}

export function stderrOnly(host: ProcessHost): ProcessHost {
  return { ...host, write: (_stream, bytes) => host.write("stderr", bytes) };
}

export function staysSilent(
  run: RawPassthroughRun,
  envelope: Envelope,
): boolean {
  return (
    run.exitStatus() !== undefined && envelope.result.outcome === "success"
  );
}
