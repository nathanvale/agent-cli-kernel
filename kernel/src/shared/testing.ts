import type { Envelope, Validation } from "../kernel/index.ts";

export type ProcessResultReading<E extends Envelope = Envelope> =
  | { readonly kind: "valid"; readonly envelope: E }
  | {
      readonly kind: "invalid";
      readonly reason:
        | "not-one-json-value"
        | "stderr-not-empty"
        | "contract-refused"
        | "exit-disagrees";
      readonly detail: string;
    };

function parseSingleJsonValue(
  stdout: string,
):
  | { readonly ok: true; readonly value: unknown }
  | { readonly ok: false; readonly detail: string } {
  const body = stdout.endsWith("\n") ? stdout.slice(0, -1) : stdout;
  if (body.length === 0 || body !== body.trim())
    return {
      ok: false,
      detail: "stdout must be one JSON value followed by at most one newline",
    };
  try {
    const value: unknown = JSON.parse(body);
    return { ok: true, value };
  } catch (error) {
    return {
      ok: false,
      detail: error instanceof Error ? error.message : String(error),
    };
  }
}

function readValidator<E extends Envelope>(contract: {
  readonly validate: (value: unknown) => Promise<Validation<E>>;
}): (value: unknown) => Promise<Validation<E>> {
  if (typeof contract !== "object" || contract === null)
    throw new TypeError("contract must be an object with validate.");
  if (!Object.hasOwn(contract, "validate"))
    throw new TypeError("contract.validate must be a function.");
  const validate = contract.validate;
  if (typeof validate !== "function")
    throw new TypeError("contract.validate must be a function.");
  return validate;
}

function ownField(value: object, key: string): unknown {
  return Object.hasOwn(value, key) ? Reflect.get(value, key) : undefined;
}

function ownString(value: object, key: string): string {
  const field = ownField(value, key);
  if (typeof field !== "string")
    throw new TypeError(`run.${key} must be a string.`);
  return field;
}

function readRefusal(checked: object): {
  readonly ok: false;
  readonly path: string;
  readonly reason: string;
} {
  const path = ownField(checked, "path");
  const reason = ownField(checked, "reason");
  if (typeof path !== "string" || typeof reason !== "string")
    throw new TypeError(
      "contract.validate refusal must include string path and reason.",
    );
  return { ok: false, path, reason };
}

function readEnvelopeExitCode(envelope: object): number {
  const result = ownField(envelope, "result");
  if (typeof result !== "object" || result === null)
    throw new TypeError(
      "envelope.result must be an object with an integer exitCode.",
    );
  const envelopeExitCode = ownField(result, "exitCode");
  if (
    typeof envelopeExitCode !== "number" ||
    !Number.isInteger(envelopeExitCode)
  )
    throw new TypeError("envelope.result.exitCode must be an integer.");
  return envelopeExitCode;
}

function readValidation<E extends Envelope>(
  checked: Validation<E>,
):
  | {
      readonly ok: true;
      readonly envelope: E;
      readonly envelopeExitCode: number;
    }
  | { readonly ok: false; readonly path: string; readonly reason: string } {
  if (typeof checked !== "object" || checked === null)
    throw new TypeError("contract.validate must return a validation object.");
  if (!Object.hasOwn(checked, "ok"))
    throw new TypeError("contract.validate result.ok must be a boolean.");
  switch (checked.ok) {
    case false:
      return readRefusal(checked);
    case true: {
      const envelope = Object.hasOwn(checked, "value")
        ? checked.value
        : undefined;
      if (typeof envelope !== "object" || envelope === null)
        throw new TypeError(
          "contract.validate result.value must be an envelope object.",
        );
      return {
        ok: true,
        envelope,
        envelopeExitCode: readEnvelopeExitCode(envelope),
      };
    }
    default:
      throw new TypeError("contract.validate result.ok must be a boolean.");
  }
}

function readRun(run: {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
}): {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
} {
  if (typeof run !== "object" || run === null)
    throw new TypeError(
      "run must be an object with stdout, stderr and exitCode.",
    );
  const stdout = ownString(run, "stdout");
  const stderr = ownString(run, "stderr");
  const exitCode: unknown = Object.hasOwn(run, "exitCode")
    ? run.exitCode
    : undefined;
  if (typeof exitCode !== "number" || !Number.isInteger(exitCode))
    throw new TypeError("run.exitCode must be an integer.");
  return { stdout, stderr, exitCode };
}

export async function readProcessResult<E extends Envelope = Envelope>(
  contract: {
    readonly validate: (value: unknown) => Promise<Validation<E>>;
  },
  run: {
    readonly stdout: string;
    readonly stderr: string;
    readonly exitCode: number;
  },
): Promise<ProcessResultReading<E>> {
  const validate = readValidator(contract);
  const { stdout, stderr, exitCode } = readRun(run);

  const parsed = parseSingleJsonValue(stdout);
  if (!parsed.ok)
    return {
      kind: "invalid",
      reason: "not-one-json-value",
      detail: parsed.detail,
    };

  if (stderr.length > 0)
    return {
      kind: "invalid",
      reason: "stderr-not-empty",
      detail: stderr,
    };

  const checked = readValidation(await validate.call(contract, parsed.value));
  if (!checked.ok)
    return {
      kind: "invalid",
      reason: "contract-refused",
      detail: `${checked.path}: ${checked.reason}`,
    };

  if (checked.envelopeExitCode !== exitCode)
    return {
      kind: "invalid",
      reason: "exit-disagrees",
      detail: `process exited ${exitCode}, envelope reported ${checked.envelopeExitCode}`,
    };

  return { kind: "valid", envelope: checked.envelope };
}

export { runProcessRecorded } from "../kernel/lifecycle.ts";
export type { RecordedRun } from "../kernel/recorded-host.ts";
