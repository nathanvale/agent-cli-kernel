import type { CommandResult } from "./command-result.ts";
import type { CommandDeclaration } from "./declarations.ts";
import type { DeclaredStation } from "./stations.ts";
import type { StateObservation } from "./state-seam.ts";
import type { Effects, Envelope, JsonValue, Validation } from "./types.ts";
import type { RoutePrefix } from "./validation/help.ts";
import type { ValidateEnvelopeOptions } from "./validation/envelope.ts";

export type Resolution =
  | {
      readonly ok: false;
      readonly commandIdentity: string;
      readonly causeCode: "USAGE_INVALID_INVOCATION" | "USAGE_UNKNOWN_COMMAND";
      readonly machine: boolean;
      readonly message: string;
    }
  | {
      readonly ok: true;
      readonly value: {
        readonly commandIdentity: string;
        readonly machine: boolean;
        readonly input: Readonly<Record<string, unknown>>;
        readonly args: readonly string[];
        readonly deadlineMilliseconds?: number;
        readonly routePrefix?: RoutePrefix;
      };
    };

export type Enter = () => Promise<Validation<CommandResult>>;
export type Attach = () => Validation<Enter>;

export type KernelFacts = {
  readonly runId: string;
  readonly message: string;
  readonly data: JsonValue;
  readonly superseded?: readonly string[];
};

export type ContractRuntime = {
  readonly cli: string;
  readonly commands: readonly CommandDeclaration[];
  readonly stations: ReadonlyMap<string, readonly DeclaredStation[]>;
  readonly resolve: (
    argv: unknown,
    facts?: { readonly interactive?: boolean },
  ) => Promise<Resolution>;
  readonly navigation: {
    readonly help: {
      (): JsonValue;
      (prefix: readonly string[]): JsonValue | undefined;
    };
    readonly version: () => JsonValue;
    readonly discover: () => JsonValue;
    readonly discoverAll: () => JsonValue;
    readonly discoverCommand: (identity: string) => JsonValue | undefined;
  };
  readonly execute: (
    identity: string,
    argv: readonly string[],
    runId: string,
    context: unknown,
  ) => Promise<Validation<CommandResult>>;
  readonly prepare: (
    identity: string,
    argv: readonly string[],
    runId: string,
    context: unknown,
  ) => Promise<Validation<Attach>>;
  readonly buildKernelStation: (
    selected: { readonly commandIdentity: string; readonly causeCode: string },
    facts: KernelFacts,
    effects: Effects,
  ) => Promise<Validation<unknown>>;
  readonly buildResult: (result: CommandResult) => Promise<Validation<unknown>>;
  readonly validate: (
    value: unknown,
    options?: ValidateEnvelopeOptions,
  ) => Promise<Validation<Envelope>>;
  readonly trustedSummary: (runId: string) => StateObservation | undefined;
  readonly trustedSuperseded: (runId: string) => readonly string[] | undefined;
  readonly closeStateAtDeadline: (runId: string) => boolean | undefined;
  readonly forgetState: (enter: Enter) => void;
};

export type ContractKey = { readonly cli?: string };

const runtimes = new WeakMap<ContractKey, ContractRuntime>();

export function recordRuntime(contract: ContractKey, runtime: ContractRuntime) {
  runtimes.set(contract, runtime);
}

export function runtimeOf(contract: ContractKey): ContractRuntime | undefined {
  return runtimes.get(contract);
}
