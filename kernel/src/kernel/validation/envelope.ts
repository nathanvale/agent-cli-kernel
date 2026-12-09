import type { CommandDeclaration } from "../declarations.ts";
import type { DeclaredStation } from "../stations.ts";
import type {
  CauseTable,
  Envelope,
  ResultFor,
  Validation,
  WireResult,
} from "../types.ts";
import { guidanceTemplatesAgree } from "../guidance.ts";
import { acceptsRootInput, parseInput } from "../input.ts";
import { json, record } from "./primitives.ts";
import { envelopeShape, typedResult } from "./result.ts";
import {
  checkMinorTables,
  classifyVersion,
  envelopeBaseMinor,
  projectMinorFields,
  resultBaseMinor,
  versionReader,
} from "./version.ts";
import type { MinorFields } from "./version.ts";
import { freeze } from "../stations.ts";

export type ValidateEnvelopeOptions = {
  readonly minorTables?: readonly MinorFields[];
  readonly resultMinorTables?: readonly MinorFields[];
};

const defaultEnvelopeReader = versionReader([envelopeBaseMinor]);
const defaultResultReader = versionReader([resultBaseMinor]);

type MinorReader = ReturnType<typeof versionReader>;

function resolveReader(
  tables: readonly MinorFields[] | undefined,
  fallback: MinorReader,
  observed: string,
): Validation<MinorReader> {
  if (tables === undefined) return { ok: true, value: fallback };
  const checked = checkMinorTables(tables);
  if (!checked.ok) {
    const reason = checked.reason.includes(observed)
      ? checked.reason
      : `Contract version ${observed} is incompatible: ${checked.reason}`;
    return { ok: false, path: "contractVersion", reason };
  }
  return { ok: true, value: versionReader(tables) };
}

function acceptsKnownMinor(
  reader: MinorReader,
  observed: string,
  value: Readonly<Record<string, unknown>>,
): boolean {
  return (
    reader.classify(observed) !== "accepted" || reader.fields(observed, value)
  );
}

function projectNewerMinor(
  observed: string,
  snapshot: Record<string, unknown>,
  envelopeReader: MinorReader,
  resultReader: MinorReader,
): Validation<Record<string, unknown>> {
  if (!acceptsKnownMinor(envelopeReader, observed, snapshot))
    return {
      ok: false,
      path: "$",
      reason: "invalid envelope shape or correlation",
    };
  const projected = projectMinorFields(snapshot, envelopeBaseMinor);
  if (record(projected.result)) {
    if (!acceptsKnownMinor(resultReader, observed, projected.result))
      return {
        ok: false,
        path: "$",
        reason: "invalid envelope shape or correlation",
      };
    projected.result = projectMinorFields(projected.result, resultBaseMinor);
  }
  return { ok: true, value: projected };
}
function declaredEnvelope<C extends CauseTable>(
  value: unknown,
  causes: C,
): value is Envelope<ResultFor<C>> {
  return envelopeShape(value) && typedResult(value.result, causes);
}
async function commandSteps(
  cli: string,
  result: WireResult,
  commands: readonly CommandDeclaration[],
): Promise<boolean> {
  const steps = result.next ? [result.next] : (result.handoff?.inspect ?? []);
  for (const step of steps) {
    if (step.kind !== "command") continue;
    const command = commands.find(
      (item) => item.commandIdentity === step.command,
    );
    if (
      !command ||
      (result.handoff !== undefined && command.effectClass !== "inspect")
    )
      return false;
    const parsed = await parseInput(command.input, step.args);
    if (
      !parsed.ok ||
      (command.commandIdentity !== `${cli}.dispatch` &&
        !acceptsRootInput(command.route, parsed.value))
    )
      return false;
  }
  return true;
}
function stationMatches(
  result: WireResult,
  station: DeclaredStation,
  commands: readonly CommandDeclaration[],
): boolean {
  const policy = station.retryDelayPolicy;
  if (
    policy.kind === "bounded" &&
    (result.retryDelayMilliseconds === undefined ||
      result.retryDelayMilliseconds < policy.minimumMilliseconds ||
      result.retryDelayMilliseconds > policy.maximumMilliseconds)
  )
    return false;
  return guidanceTemplatesAgree(
    station,
    result,
    commands.flatMap((item) => item.route),
  );
}
export async function validateEnvelope<C extends CauseTable>(
  cli: string,
  value: unknown,
  causes: C,
  commands: readonly CommandDeclaration[],
  stations: ReadonlyMap<string, readonly DeclaredStation[]>,
  options?: ValidateEnvelopeOptions,
): Promise<Validation<Envelope<ResultFor<C>>>> {
  const reject = (path: string, reason: string): Validation<never> => ({
    ok: false,
    path,
    reason,
  });
  const read = readExternal(value, options);
  if (!read.ok) return read;
  const snapshot = read.value;
  if (!declaredEnvelope(snapshot, causes))
    return reject("$", "invalid envelope shape or correlation");
  const command = commands.find(
    (item) => item.commandIdentity === snapshot.result.commandIdentity,
  );
  const station = stations
    .get(snapshot.result.commandIdentity)
    ?.find((item) => item.causeCode === snapshot.result.causeCode);
  if (
    !command ||
    !station ||
    command.effectClass !== snapshot.result.effectClass
  )
    return reject("result", "undeclared command, station or effect class");
  if (
    snapshot.availablePaths.some(
      (identity) => !commands.some((item) => item.commandIdentity === identity),
    )
  )
    return reject("availablePaths", "undeclared identity");
  if (
    [
      ...snapshot.result.effects.completed,
      ...snapshot.result.effects.remaining,
      ...snapshot.result.effects.uncertain,
    ].some((effect) => !command.effects?.includes(effect))
  )
    return reject("effects", "undeclared effect");
  if (!stationMatches(snapshot.result, station, commands))
    return reject("result", "station guidance or delay mismatch");
  if (!(await commandSteps(cli, snapshot.result, commands)))
    return reject("result", "invalid command step");
  return { ok: true, value: freeze(snapshot) };
}
type AdmittedVersion = {
  readonly observed: string;
  readonly version: "accepted" | "newer-minor";
};

function readObservedVersion(value: unknown): Validation<AdmittedVersion> {
  const descriptor = record(value)
    ? Object.getOwnPropertyDescriptor(value, "contractVersion")
    : undefined;
  const observed: unknown =
    descriptor && Object.hasOwn(descriptor, "value")
      ? descriptor.value
      : undefined;
  const version = classifyVersion(observed);
  switch (version) {
    case "malformed":
    case "other-major":
      return { ok: false, path: "contractVersion", reason: version };
    case "accepted":
    case "newer-minor":
      return typeof observed === "string"
        ? { ok: true, value: { observed, version } }
        : { ok: false, path: "contractVersion", reason: "malformed" };
    default: {
      const unhandled: never = version;
      return unhandled;
    }
  }
}

type MinorReaders = {
  readonly envelope: MinorReader;
  readonly result: MinorReader;
};

function resolveMinorReaders(
  observed: string,
  options?: ValidateEnvelopeOptions,
): Validation<MinorReaders> {
  const envelope = resolveReader(
    options?.minorTables,
    defaultEnvelopeReader,
    observed,
  );
  if (!envelope.ok) return envelope;
  const result = resolveReader(
    options?.resultMinorTables,
    defaultResultReader,
    observed,
  );
  if (!result.ok) return result;
  return {
    ok: true,
    value: { envelope: envelope.value, result: result.value },
  };
}

function readExternal(
  value: unknown,
  options?: ValidateEnvelopeOptions,
): Validation<unknown> {
  try {
    const admitted = readObservedVersion(value);
    if (!admitted.ok) return admitted;
    if (!json(value))
      return { ok: false, path: "$", reason: "not plain bounded JSON" };
    const snapshot: unknown = structuredClone(value);
    if (!record(snapshot))
      return {
        ok: false,
        path: "$",
        reason: "invalid envelope shape or correlation",
      };
    const { observed, version } = admitted.value;
    if (version === "accepted") return { ok: true, value: snapshot };
    const readers = resolveMinorReaders(observed, options);
    if (!readers.ok) return readers;
    return projectNewerMinor(
      observed,
      snapshot,
      readers.value.envelope,
      readers.value.result,
    );
  } catch {
    return { ok: false, path: "$", reason: "unreadable external value" };
  }
}
