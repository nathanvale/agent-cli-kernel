import {
  conceal,
  forms,
  nullPrototypeRecord,
  secretValues,
} from "../shared/secrets.ts";
import type { SecretInputSnapshot } from "../shared/secrets.ts";
import { fallbackText, unavailableStatus } from "./fallback.ts";
import type { TrustedRun } from "./fallback.ts";
import type { ValidatedPlain } from "./declarations.ts";
import { renderHuman } from "./human.ts";
import type { HumanWrite } from "./human.ts";
import { defaultColumns } from "./validation/help.ts";
import type { Columns } from "./validation/help.ts";
import { isNavigationIdentity } from "./navigation.ts";
import type {
  ProcessHost,
  ProcessStream,
  WriteResult,
} from "./process-types.ts";
import type { ContractRuntime } from "./runtime.ts";
import type { Diagnostics, Envelope, Validation } from "./types.ts";
import { diagnostics } from "./validation/diagnostics.ts";
import { json, record } from "./validation/primitives.ts";

export type StatusReport = { readonly value: unknown };

export type Writer = {
  readonly accepted: () => boolean;
  readonly redactedWith: () => readonly string[] | undefined;
  readonly emit: (
    candidate: Validation<unknown>,
    trusted: TrustedRun,
    report?: StatusReport,
    plain?: ValidatedPlain,
  ) => Promise<number | undefined>;
};

function frozenDiagnostics(report: StatusReport): Diagnostics {
  const copy = jsonCopy(report.value);
  return diagnostics(copy) ? copy : unavailableStatus("status-invalid");
}

function jsonCopy(value: unknown): unknown {
  try {
    return json(value) ? JSON.parse(JSON.stringify(value)) : undefined;
  } catch {
    return undefined;
  }
}

function withStatus(
  candidate: Validation<unknown>,
  status: Diagnostics | undefined,
): Validation<unknown> {
  if (!status || !candidate.ok || !record(candidate.value)) return candidate;
  return { ok: true, value: { ...candidate.value, diagnostics: status } };
}

const encoder = new TextEncoder();

type RedactionResult =
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false };

function redactData(value: unknown, secretForms: readonly string[]): unknown {
  if (typeof value === "string") return conceal(value, secretForms);
  if (Array.isArray(value))
    return value.map((item) => redactData(item, secretForms));
  if (!record(value)) return value;
  const redacted = nullPrototypeRecord();
  for (const [key, entry] of Object.entries(value))
    redacted[conceal(key, secretForms)] = redactData(entry, secretForms);
  return redacted;
}

function redactText(value: unknown, secretForms: readonly string[]): unknown {
  return typeof value === "string" ? conceal(value, secretForms) : value;
}

function redactBindings(
  value: unknown,
  secretForms: readonly string[],
): unknown {
  if (!record(value)) return value;
  const redacted = nullPrototypeRecord();
  for (const [key, entry] of Object.entries(value))
    redacted[key] = redactText(entry, secretForms);
  return redacted;
}

function redactStep(value: unknown, secretForms: readonly string[]): unknown {
  if (!record(value)) return value;
  if (value.kind === "command" && Array.isArray(value.args))
    return {
      ...value,
      args: value.args.map((arg) => redactText(arg, secretForms)),
    };
  if (value.kind === "instruction")
    return {
      ...value,
      text: redactText(value.text, secretForms),
    };
  return value;
}

function redactResource(
  value: unknown,
  secretForms: readonly string[],
): unknown {
  if (!record(value)) return value;
  return {
    ...value,
    ...(Object.hasOwn(value, "kind")
      ? { kind: redactText(value.kind, secretForms) }
      : {}),
    ...(Object.hasOwn(value, "id")
      ? { id: redactText(value.id, secretForms) }
      : {}),
  };
}

function redactHandoff(
  value: unknown,
  secretForms: readonly string[],
): unknown {
  if (!record(value)) return value;
  return {
    ...value,
    ...(Object.hasOwn(value, "reason")
      ? { reason: redactText(value.reason, secretForms) }
      : {}),
    ...(Array.isArray(value.inspect)
      ? {
          inspect: value.inspect.map((entry) => redactStep(entry, secretForms)),
        }
      : {}),
    ...(Object.hasOwn(value, "resource")
      ? { resource: redactResource(value.resource, secretForms) }
      : {}),
  };
}

function redactResult(value: unknown, secretForms: readonly string[]): unknown {
  if (!record(value)) return value;
  return {
    ...value,
    ...(Object.hasOwn(value, "data")
      ? { data: redactData(value.data, secretForms) }
      : {}),
    ...(Object.hasOwn(value, "bindings")
      ? { bindings: redactBindings(value.bindings, secretForms) }
      : {}),
    ...(Object.hasOwn(value, "idempotencyKey")
      ? { idempotencyKey: redactText(value.idempotencyKey, secretForms) }
      : {}),
    ...(Object.hasOwn(value, "repairAction")
      ? { repairAction: redactText(value.repairAction, secretForms) }
      : {}),
    ...(Object.hasOwn(value, "next")
      ? { next: redactStep(value.next, secretForms) }
      : {}),
    ...(Object.hasOwn(value, "handoff")
      ? { handoff: redactHandoff(value.handoff, secretForms) }
      : {}),
  };
}

function redactEnvelope(
  value: unknown,
  secretForms: readonly string[],
): unknown {
  if (!record(value)) return value;
  return {
    ...value,
    message: redactText(value.message, secretForms),
    result: redactResult(value.result, secretForms),
  };
}

export function createWriter(options: {
  readonly host: ProcessHost;
  readonly runtime: ContractRuntime;
  readonly machine: boolean;
  readonly stopping: () => boolean;
  readonly columns?: Columns;
  readonly publicRedaction?: SecretInputSnapshot | undefined;
  readonly silent?: (envelope: Envelope) => boolean;
}): Writer {
  const {
    host,
    runtime,
    machine,
    stopping,
    columns = defaultColumns,
    publicRedaction,
    silent = () => false,
  } = options;
  let used = false;
  let accepted = false;
  let redactedWith: readonly string[] | undefined =
    publicRedaction === undefined ? [] : undefined;

  function applyPublicRedaction(
    value: unknown,
    trusted: TrustedRun,
  ): RedactionResult {
    if (
      !publicRedaction ||
      isNavigationIdentity(runtime.cli, trusted.commandIdentity)
    )
      return { ok: true, value };
    const values = secretValues(publicRedaction);
    redactedWith = values;
    if (values === undefined) return { ok: false };
    const secretForms = forms(values);
    if (secretForms.length === 0) return { ok: true, value };
    return {
      ok: true,
      value: redactEnvelope(JSON.parse(JSON.stringify(value)), secretForms),
    };
  }

  async function validateForWrite(value: unknown, trusted: TrustedRun) {
    if (!json(value)) return undefined;
    const prepared = applyPublicRedaction(value, trusted);
    if (!prepared.ok) return undefined;
    const text = JSON.stringify(prepared.value);
    const checked = await runtime.validate(JSON.parse(text));
    if (
      !checked.ok ||
      checked.value.result.runId !== trusted.runId ||
      checked.value.result.commandIdentity !== trusted.commandIdentity
    )
      return undefined;
    return { text, envelope: checked.value };
  }

  function output(
    text: string,
    envelope: Envelope,
    plain?: ValidatedPlain,
  ): readonly HumanWrite[] {
    if (silent(envelope)) return [];
    if (machine) return [{ stream: "stdout", text: `${text}\n` }];
    return renderHuman(runtime.cli, envelope, plain, columns);
  }

  async function write(
    stream: ProcessStream,
    text: string,
  ): Promise<WriteResult | undefined> {
    if (stopping()) return undefined;
    return host.write(stream, encoder.encode(text));
  }

  async function writeAll(
    writes: readonly HumanWrite[],
  ): Promise<WriteResult | undefined> {
    for (const item of writes) {
      const outcome = await write(item.stream, item.text).catch(
        (): WriteResult => ({
          kind: "failed",
          stream: item.stream,
          code: "UNKNOWN",
        }),
      );
      if (outcome === undefined) return undefined;
      switch (outcome.kind) {
        case "written":
          continue;
        case "reader-closed":
        case "failed":
          return outcome;
        default: {
          const unhandled: never = outcome;
          return unhandled;
        }
      }
    }
    return { kind: "written" };
  }

  async function finishWrite(
    outcome: WriteResult | undefined,
    exitCode: number,
  ): Promise<number | undefined> {
    if (outcome === undefined) return undefined;
    switch (outcome.kind) {
      case "written":
      case "reader-closed":
        return exitCode;
      case "failed": {
        if (stopping()) return undefined;
        await host
          .write(
            "stderr",
            encoder.encode(
              `${runtime.cli}: failed to write ${outcome.stream} (${outcome.code})\n`,
            ),
          )
          .catch(() => undefined);
        return 1;
      }
      default: {
        const unhandled: never = outcome;
        return unhandled;
      }
    }
  }

  async function validateCandidateForWrite(
    candidate: Validation<unknown>,
    trusted: TrustedRun,
    plain: ValidatedPlain | undefined,
  ) {
    if (!candidate.ok) return undefined;
    try {
      const value = await validateForWrite(candidate.value, trusted);
      return value
        ? { ...value, target: output(value.text, value.envelope, plain) }
        : undefined;
    } catch {
      return undefined;
    }
  }

  async function fallback(trusted: TrustedRun) {
    try {
      const ready = await fallbackText(runtime, trusted);
      if (ready === undefined) return 1;
      const outcome = await writeAll(output(ready.text, ready.envelope));
      return await finishWrite(outcome, 1);
    } catch {
      return 1;
    }
  }

  return {
    accepted: () => accepted,
    redactedWith: () => redactedWith,
    async emit(candidate, trusted, report, plain) {
      if (used || stopping()) return undefined;
      used = true;
      const status = report ? frozenDiagnostics(report) : undefined;
      const run = status ? { ...trusted, diagnostics: status } : trusted;
      const ready = await validateCandidateForWrite(
        withStatus(candidate, status),
        run,
        plain,
      );
      if (!ready) return fallback(run);
      accepted = true;
      const outcome = await writeAll(ready.target);
      return finishWrite(outcome, ready.envelope.result.exitCode);
    },
  };
}
