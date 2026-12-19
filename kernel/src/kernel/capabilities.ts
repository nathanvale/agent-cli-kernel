import type { JsonValue } from "./types.ts";

declare const authorityIdentity: unique symbol;
declare const resourceIdentity: unique symbol;
declare const parsedPath: unique symbol;
export type AuthorityId = string & { readonly [authorityIdentity]: true };
export type ResourceId = string & { readonly [resourceIdentity]: true };
export type ParsedPath = string & { readonly [parsedPath]: true };
import type {
  RecordedEffect,
  TransactionProof,
  ExclusiveScope,
} from "./state-seam.ts";
export type {
  IfNoResult,
  OpenWrite,
  RecordedEffect,
  TransactionProof,
  StateIssuer,
  ExclusiveScope,
} from "./state-seam.ts";
export type EffectTransaction<Effect extends string> = {
  readonly record: <T>(
    effect: Effect,
    operation: (capability: RecordedEffect<Effect>) => Promise<T>,
    readBack: (result: T) => Promise<boolean>,
  ) => Promise<T>;
  readonly notNeeded: (input: {
    readonly effect: Effect;
    readonly reason: string;
  }) => Promise<void>;
};
export type StateCapability<Effect extends string> = {
  readonly transaction: (
    work: (transaction: EffectTransaction<Effect>) => Promise<void>,
  ) => Promise<TransactionProof<Effect>>;
};
export type ProgramRequest = {
  readonly executable: ParsedPath;
  readonly args: readonly string[];
  // Accepted decision (Nathan, 19 November 2026, 10:14; CMD-14): a command may
  // supply a bounded input. The programs add-on writes it to the program's
  // stdin and then closes it. A program given none has a closed stdin, and no
  // program ever inherits the CLI's own stdin.
  readonly input?: Uint8Array | undefined;
  // Accepted decision (Nathan, 9 December 2026, 22:21 and 22:28 AEDT; ADR
  // 0005): a scoped exception to CMD-14. "inherit" hands the CLI's own stdin,
  // stdout and stderr to the program. It takes no `input`, captures no output,
  // and starts once, only on a raw passthrough command's process run.
  // "buffered", the default, keeps CMD-14 unchanged.
  readonly stdio?: "buffered" | "inherit" | undefined;
  readonly environment?: Readonly<Record<string, string>> | undefined;
  readonly workingFolder?: ParsedPath | undefined;
  readonly uid?: number | undefined;
  readonly gid?: number | undefined;
  readonly timeoutMilliseconds: number;
  readonly outputLimitBytes: number;
  readonly shutdownMilliseconds: number;
};
export type ProgramResult =
  | {
      readonly kind: "ran";
      readonly stdout: string;
      readonly stderr: string;
      readonly exitCode: number | null;
      readonly terminationConfirmed: boolean;
      // Interface: True when either captured stream was cut at its declared bound or
      // abandoned, so the handler knows stdout or stderr is incomplete.
      readonly outputTruncated: boolean;
    }
  | {
      readonly kind: "not-started";
      readonly program: string;
      readonly code: string;
      readonly message: string;
    };
export type ProgramHandle<Effect extends string = string> = {
  readonly effect: Effect;
  readonly start: (request: ProgramRequest) => Promise<ProgramResult>;
};
export type ProgramsCapability = {
  readonly inspect: (request: ProgramRequest) => Promise<ProgramResult>;
  readonly supplied: (request: ProgramRequest) => Promise<ProgramResult>;
  readonly domain: <Effect extends string>(
    effect: RecordedEffect<Effect>,
  ) => ProgramHandle<Effect>;
};
export type ApprovalCapability = {
  readonly check: (request: ApprovalRequest) => Promise<boolean>;
};
export type DiagnosticsLevel =
  | "trace"
  | "debug"
  | "info"
  | "warning"
  | "error"
  | "fatal";
export type DiagnosticsCapability = {
  // Interface: One bounded, redacted record in the run's private file, written at
  // `level`, or at "info" when none is given. A level outside the six is
  // dropped and counted in `droppedRecords`. A host whose framework has its
  // own logger sends each log line here, never to stdout or stderr: the event
  // names the line's source, the facts carry its message and annotations.
  readonly record: (
    event: string,
    facts: JsonValue,
    level?: DiagnosticsLevel,
  ) => void;
};
export type MenuRow<Value> = {
  readonly label: string;
  readonly value: Value;
};
export type MenuResult<Value> =
  | {
      readonly kind: "picked";
      readonly value: Value;
      readonly index: number;
    }
  | { readonly kind: "cancelled" };
export type MenuCapability = {
  readonly show: <Value>(request: {
    readonly lines?: readonly string[];
    readonly rows: readonly MenuRow<Value>[];
  }) => Promise<MenuResult<Value>>;
};
export type CapabilitySelection = {
  readonly programs?: true;
  readonly approval?: true;
  readonly diagnostics?: true;
  readonly menu?: true;
};
export type HandlerContext<C extends CapabilitySelection> = (C extends {
  programs: true;
}
  ? { readonly programs: ProgramsCapability }
  : object) &
  (C extends { approval: true }
    ? { readonly approval: ApprovalCapability }
    : object) &
  (C extends { diagnostics: true }
    ? { readonly diagnostics: DiagnosticsCapability }
    : object) &
  (C extends { menu: true } ? { readonly menu: MenuCapability } : object);
// Interface: A handler built by command() or changing() holds its run's abort
// signal. It aborts at the first stop request or at the deadline: start no new
// work after that. A run entered with no stop source holds a signal that never
// aborts. At a deadline the lifecycle waits for the handler inside its
// cancellation bound (LIFE-6). At the first stop request a run waits for the
// handler inside the same stop bound as its add-ons, then exits (LIFE-11, as
// the accepted decision of 19 November 2026 changes it): runProcess for its
// one run, runInProcess for every run in flight. A second stop request exits
// at once.
export type AbortContext = { readonly signal: AbortSignal };
export type RunProcess = (argv: unknown) => Promise<number>;

export type ApprovalRequest = {
  readonly authority: AuthorityId;
  readonly resource: ResourceId;
  readonly resourceRevision: string;
  readonly effects: readonly string[];
  // Interface: CMD-10b: the unconsumed preview this apply is bound to. An approval
  // add-on refuses a request without it.
  readonly preview?: string;
};
export type ApprovalRuntime = {
  readonly check: (request: ApprovalRequest) => Promise<boolean>;
  readonly revalidateAndConsume: (
    request: ApprovalRequest,
    coordination: ExclusiveScope,
  ) => Promise<{ readonly consumed: boolean }>;
};
