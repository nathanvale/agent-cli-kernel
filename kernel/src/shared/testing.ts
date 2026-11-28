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

function ownString(value: object, key: string): string {
  const field: unknown = Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
  if (typeof field !== "string")
    throw new TypeError(`run.${key} must be a string.`);
  return field;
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

  const checked = await validate.call(contract, parsed.value);
  if (!checked.ok)
    return {
      kind: "invalid",
      reason: "contract-refused",
      detail: `${checked.path}: ${checked.reason}`,
    };

  const envelope = checked.value;
  if (envelope.result.exitCode !== exitCode)
    return {
      kind: "invalid",
      reason: "exit-disagrees",
      detail: `process exited ${exitCode}, envelope reported ${envelope.result.exitCode}`,
    };

  return { kind: "valid", envelope };
}
