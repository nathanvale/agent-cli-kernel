import { commonCauses } from "../causes.ts";
import { freeze } from "../stations.ts";

export const contractVersion = "3.0.0";
export type VersionClassification =
  | "malformed"
  | "other-major"
  | "newer-minor"
  | "accepted";
export function classifyVersion(value: unknown): VersionClassification {
  if (typeof value !== "string") return "malformed";
  const match = /^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$/.exec(
    value,
  );
  if (!match) return "malformed";
  if (match[1] !== "3") return "other-major";
  if (match[3] !== "0") return "malformed";
  return match[2] === "0" ? "accepted" : "newer-minor";
}

export type MinorFields = {
  readonly minor: number;
  readonly fields: Readonly<
    Record<string, { readonly required: boolean; readonly meaning: string }>
  >;
  readonly commonCauses: readonly string[];
};

export type MinorCompatibility =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string };

const baseCommonCauses: readonly string[] = Object.keys(commonCauses);

export const envelopeBaseMinor: MinorFields = freeze({
  minor: 0,
  fields: {
    contractVersion: {
      required: true,
      meaning: "Contract version in major.minor.0 format.",
    },
    message: {
      required: true,
      meaning: "Observed result message.",
    },
    availablePaths: {
      required: true,
      meaning: "Declared command identities reachable from this envelope.",
    },
    result: {
      required: true,
      meaning: "Structured command result payload.",
    },
    diagnostics: {
      required: false,
      meaning: "Optional diagnostics accounting summary.",
    },
  },
  commonCauses: baseCommonCauses,
});

export const resultBaseMinor: MinorFields = freeze({
  minor: 0,
  fields: {
    runId: { required: true, meaning: "Unique run identifier." },
    commandIdentity: { required: true, meaning: "Declared command identity." },
    outcome: { required: true, meaning: "Command outcome." },
    effectClass: { required: true, meaning: "Declared effect class." },
    transactionState: { required: true, meaning: "Transaction state." },
    causeCode: { required: true, meaning: "Declared cause code." },
    failureClass: { required: true, meaning: "Failure class or null." },
    exitCode: { required: true, meaning: "Process exit code." },
    data: { required: true, meaning: "Structured command result data." },
    retryable: { required: true, meaning: "Whether retrying is permitted." },
    repairAction: { required: true, meaning: "Repair guidance or null." },
    effects: { required: true, meaning: "Recorded effect inventory." },
    retryDelayMilliseconds: {
      required: false,
      meaning: "Optional retry delay in milliseconds.",
    },
    next: { required: false, meaning: "Optional next step guidance." },
    handoff: { required: false, meaning: "Optional handoff guidance." },
    bindings: {
      required: false,
      meaning: "Optional guidance template bindings.",
    },
    idempotencyKey: {
      required: false,
      meaning: "Optional caller idempotency key.",
    },
    attemptedEffect: {
      required: false,
      meaning: "Optional effect attempted on failure.",
    },
    superseded: {
      required: false,
      meaning: "Optional superseded unresolved case identifiers.",
    },
  },
  commonCauses: baseCommonCauses,
});

export function checkMinorTables(
  tables: readonly MinorFields[],
): MinorCompatibility {
  if (
    tables.length === 0 ||
    tables.some((table, index) => table.minor !== index)
  )
    return {
      ok: false,
      reason: "Reader must retain contiguous minor tables from zero.",
    };
  for (let index = 1; index < tables.length; index++) {
    const older = tables[index - 1];
    const newer = tables[index];
    if (!older || !newer) return { ok: false, reason: "Missing minor table." };
    const checked = minorCompatibility(older, newer);
    if (!checked.ok) return checked;
  }
  return { ok: true };
}

export function projectMinorFields(
  value: Readonly<Record<string, unknown>>,
  base: MinorFields,
): Record<string, unknown> {
  const projected: Record<string, unknown> = {};
  for (const key of Object.keys(base.fields)) {
    if (Object.hasOwn(value, key)) projected[key] = value[key];
  }
  return projected;
}

export function versionReader(tables: readonly MinorFields[]) {
  const checked = checkMinorTables(tables);
  if (!checked.ok) throw new Error(checked.reason);
  const acceptedTables = structuredClone(tables);
  return {
    classify(value: unknown): VersionClassification {
      const base = classifyVersion(value);
      if (base !== "newer-minor" || typeof value !== "string") return base;
      const minor = Number(value.split(".")[1]);
      return minor < acceptedTables.length ? "accepted" : "newer-minor";
    },
    fields(version: string, value: Readonly<Record<string, unknown>>): boolean {
      if (this.classify(version) !== "accepted") return false;
      const table = acceptedTables[Number(version.split(".")[1])];
      return (
        table !== undefined &&
        Object.keys(value).every((key) => Object.hasOwn(table.fields, key)) &&
        Object.entries(table.fields).every(
          ([key, field]) => !field.required || Object.hasOwn(value, key),
        )
      );
    },
    meaning(version: string, key: string): string | undefined {
      if (this.classify(version) !== "accepted") return undefined;
      const fields = acceptedTables[Number(version.split(".")[1])]?.fields;
      return fields && Object.hasOwn(fields, key)
        ? fields[key]?.meaning
        : undefined;
    },
  };
}

function sameCommonCauses(
  older: readonly string[],
  newer: readonly string[],
): boolean {
  return (
    JSON.stringify([...older].sort()) === JSON.stringify([...newer].sort())
  );
}

function existingFieldsPreserved(
  older: MinorFields,
  newer: MinorFields,
  version: string,
): MinorCompatibility {
  for (const [key, field] of Object.entries(older.fields)) {
    const candidate = Object.hasOwn(newer.fields, key)
      ? newer.fields[key]
      : undefined;
    if (
      !candidate ||
      candidate.meaning !== field.meaning ||
      candidate.required !== field.required
    )
      return {
        ok: false,
        reason: `Contract version ${version} alters field "${key}"; a minor cannot remove, rename, require or reinterpret a field.`,
      };
  }
  return { ok: true };
}

function addedFieldsOptional(
  older: MinorFields,
  newer: MinorFields,
  version: string,
): MinorCompatibility {
  for (const [key, field] of Object.entries(newer.fields)) {
    if (!Object.hasOwn(older.fields, key) && field.required)
      return {
        ok: false,
        reason: `Contract version ${version} adds required field "${key}"; a new minor field must be optional.`,
      };
  }
  return { ok: true };
}

function minorCompatibility(
  older: MinorFields,
  newer: MinorFields,
): MinorCompatibility {
  const version = `3.${String(newer.minor)}.0`;
  if (!sameCommonCauses(older.commonCauses, newer.commonCauses))
    return {
      ok: false,
      reason: `Contract version ${version} changes common causes; common causes change only with a major.`,
    };
  const preserved = existingFieldsPreserved(older, newer, version);
  if (!preserved.ok) return preserved;
  return addedFieldsOptional(older, newer, version);
}
