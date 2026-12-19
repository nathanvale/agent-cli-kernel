import type { SecretSources } from "../shared/secrets.ts";
import type { CapabilitySelection, HandlerContext } from "./capabilities.ts";
import type { Envelope } from "./types.ts";
import type { CapabilityAddonName } from "./validation/context.ts";

export type StopSignal = "SIGINT" | "SIGTERM";

// Interface: Seam for reading keys from and drawing on a terminal. `enter`
// switches to raw mode and hides the cursor; `leave` restores synchronously
// and is safe to call twice; `draw` replaces the last drawing.
export type TerminalAdapter = {
  readonly size: () => { readonly columns: number; readonly rows: number };
  readonly enter: () => void;
  readonly leave: () => void;
  readonly keys: (signal: AbortSignal) => AsyncIterable<Uint8Array>;
  readonly draw: (lines: readonly string[]) => void;
};

export type ProcessHostEnvironment = {
  readonly COLUMNS?: string | undefined;
  readonly NO_OSC_STATUS?: string | undefined;
};

export type ProcessStream = "stdout" | "stderr";

export type WriteResult =
  | { readonly kind: "written" }
  | { readonly kind: "reader-closed" }
  | {
      readonly kind: "failed";
      readonly stream: ProcessStream;
      readonly code: string;
    };

export type ProcessExit =
  | { readonly kind: "stopped"; readonly code: number }
  | { readonly kind: "crashed" }
  | { readonly kind: "immediate-stop"; readonly code: number }
  | { readonly kind: "immediate-crash" };

export type ProcessHost = {
  readonly write: (
    stream: ProcessStream,
    bytes: Uint8Array,
  ) => Promise<WriteResult>;
  readonly exit: (code: number) => void;
  // Interface: Leaves with `code` once nothing is left to do, without ending
  // the process itself, so no pending write is cut short. The host ends the
  // process with `code` if it is still alive after its own stated bound.
  readonly exitWhenDrained: (code: number) => void;
  // Interface: Coordinates a stop or crash exit across subscribed hosts so the
  // process ends once after every host has asked to exit or the stop bound
  // passes. Absent: falls back to `exit`.
  readonly requestExit?: (exit: ProcessExit) => void;
  readonly onSignal: (listener: (signal: StopSignal) => void) => void;
  readonly onCrash: (listener: (error: unknown) => void) => void;
  // Interface: Removes what `onSignal` and `onCrash` attached to the process,
  // so a host that in-process runs share holds no process listener between
  // runs. Absent: the listeners last as long as the process.
  readonly release?: () => void;
  readonly now: () => number;
  readonly terminal: () => TerminalAdapter | undefined;
  readonly env?: ProcessHostEnvironment;
  // Interface: Whether the process's stderr is a terminal. Absent reads as
  // not a terminal.
  readonly stderrIsTerminal?: boolean;
};

// Interface: How a program started with inherited stdio ended: its exit code,
// or the signal that killed it, by name or number.
export type ProgramExit =
  | { readonly kind: "exited"; readonly code: number }
  | {
      readonly kind: "signalled";
      readonly signal: NodeJS.Signals | number;
    };

// Interface: What an add-on learns about the run it serves. `signal` aborts at the first
// stop request or at the deadline: no new work may start after that. `now` is the
// run's monotonic clock in milliseconds, the same one the kernel reads for its own
// deadlines. `terminal` is present only in an interactive run. `transactionOpen`
// reports whether this run currently holds an open state transaction.
// Accepted decision (Nathan, 9 December 2026, 22:21 and 22:28 AEDT; ADR 0005):
// `inheritStdio` is present only on a raw passthrough command's process run.
// Each call claims the CLI's own stdin, stdout and stderr for one program: the
// first returns the function that reports that program's exit, and every later
// call returns undefined. On any other run no program inherits them (CMD-14).
export type RunControl = {
  readonly runId: string;
  readonly commandIdentity: string;
  readonly summary: string;
  readonly signal: AbortSignal;
  readonly now: () => number;
  readonly terminal?: TerminalAdapter;
  readonly transactionOpen?: () => boolean;
  readonly inheritStdio?: () => ((exit: ProgramExit) => void) | undefined;
};

export type AttachedAddon<Capability> = {
  readonly capability: Capability;
  // Interface: Bounded shutdown of owned resources. `limitMilliseconds` caps every
  // declared budget. Resolves true only when every owned resource was observed
  // stopped; an attempt is never reported as termination.
  readonly settle: (limitMilliseconds?: number) => Promise<boolean>;
  readonly killNow: () => void;
  // Interface: Status seam (LIFE-7 step 1, DIAG-14). Offered only by an add-on whose
  // RunAddon sets `reportsStatus`. Called at most once, after the domain
  // result and recovery are frozen, with the flush budget (500 ms). Resolves
  // the raw diagnostics status; the kernel treats it as untrusted, bounds the
  // wait itself and validates the value alone. On this path it replaces
  // `settle`: the add-on is not counted as an owned program.
  readonly freeze?: (limitMilliseconds: number) => Promise<unknown>;
};

export type RunAddon<Capability> = {
  readonly attach: (run: RunControl) => AttachedAddon<Capability>;
  // Interface: A status-reporting add-on attaches when its declaring command reaches
  // handler entry, before the handler runs, so a status exists even when the handler
  // never uses it. Its attach must be effect-free. At most one per command.
  readonly reportsStatus?: true;
};

export type EmergencyFacts = {
  readonly runId: string;
  readonly commandIdentity: string | null;
  readonly phase: "preparing" | "handler-entered" | "emitting" | "drained";
};

// Interface: What one in-process run returns instead of writing it. `envelope` is the
// one validated envelope machine mode would write, `no-envelope` is a run whose
// fallback also failed, and `stopped` is a run a stop signal ended or a call
// made after one, which never ran. A run that fails inside the kernel rejects
// instead, after it is aborted and its owned programs and emergency record are
// attempted.
export type InProcessResult =
  | {
      readonly kind: "envelope";
      readonly runId: string;
      readonly exitCode: number;
      readonly envelope: Envelope;
    }
  | {
      readonly kind: "no-envelope";
      readonly runId: string;
      readonly exitCode: 1;
    }
  | {
      readonly kind: "stopped";
      readonly runId: string;
      readonly signal: StopSignal;
    };
export type RunInProcess = (argv: unknown) => Promise<InProcessResult>;

export type CapabilityFor = HandlerContext<Required<CapabilitySelection>>;
export type RunSetup = {
  readonly addons?: {
    readonly [K in CapabilityAddonName]?: RunAddon<CapabilityFor[K]>;
  };
  // Interface: At most one bounded synchronous recording attempt on a catchable crash
  // (LIFE-6a). The state add-on supplies it; without one nothing is written.
  readonly emergencyRecord?: (facts: EmergencyFacts) => void;
  readonly publicRedaction?: {
    readonly environment: Readonly<Record<string, string | undefined>>;
    readonly secrets: SecretSources;
  };
};

// Interface: Accepted decision (Nathan, 19 November 2026, 12:15 and 13:57
// AEDT): after an uncaught error or unhandled rejection the kernel attempts to
// kill every run's owned programs and writes its emergency records, then calls
// `onCrash` once with the error, then exits 1 as soon as it settles or 450 ms
// after the call. A throw or rejection changes nothing, a second crash during
// the wait exits at once, and the kernel prints nothing.
// Interface: Accepted decision (Nathan, 17 December 2026, 07:15 AEDT): an
// entry's `onCrash` hears a crash only while one of that entry's runs is in
// flight. Once no in-process run is in flight, the kernel removes the process
// listeners it added, so a later error or stop signal reaches the runtime.
// Interface: Provisional reading, for Nathan: the 450 ms counts from before
// the first `onCrash` call, and `onCrash` must not block, because the kernel
// cannot interrupt synchronous work inside it. Each entry with a run in
// flight has its `onCrash` called once, and exit waits for all of them; the
// host keeps one per distinct function, so reuse one function across entries. The kernel stops programs and writes records inside the host's
// crash handler, then aborts runs in flight, stops any program started since,
// and calls every `onCrash` once that handler has returned. An error or stop signal that reaches the kernel
// while it stops programs, writes records, aborts runs or calls `onCrash`
// belongs to the first crash: it skips no record, no `onCrash` call and no
// part of the wait. Once that wait has begun, a second crash or a stop signal
// exits 1 at once. A crash decides the exit: a stop's own exit no longer
// fires, and a call made during the wait never starts a run and stays pending
// until exit. On Bun, an add-on's `killNow` or an emergency record that makes
// an event listener throw on an uncaught error ends the process with a
// printed error before `onCrash`, because Bun reports that error inside its
// own uncaughtException handler, where the kernel cannot catch it.
export type InProcessSetup = RunSetup & {
  readonly onCrash?: (error: unknown) => void | Promise<void>;
  readonly terminal?: TerminalAdapter;
};
