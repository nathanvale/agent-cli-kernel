import type { ProcessHost, ProcessHostEnvironment } from "./process-types.ts";
import { record } from "./validation/primitives.ts";

export type RecordedRun = {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
};

export type RecordedRunOptions = {
  readonly env?: ProcessHostEnvironment;
  readonly stderrIsTerminal?: boolean;
};

export const recordedStreamCapBytes = 1_048_576;

type StreamName = "stdout" | "stderr";

type BufferState =
  | { readonly kind: "ok" }
  | {
      readonly kind: "overflow";
      readonly stream: StreamName;
      readonly cap: number;
    };

type ParsedRecordedRunOptions = {
  readonly env: ProcessHostEnvironment | undefined;
  readonly stderrIsTerminal: boolean;
};

const defaultRecordedRunOptions: ParsedRecordedRunOptions = Object.freeze({
  env: undefined,
  stderrIsTerminal: false,
});

const optionKeys = ["env", "stderrIsTerminal"] as const;
const environmentKeys = ["COLUMNS", "NO_OSC_STATUS"] as const;

function findAllowedKey<const K extends string>(
  key: string | symbol,
  allowed: readonly K[],
): K | undefined {
  if (typeof key !== "string") return undefined;
  return allowed.find((candidate) => candidate === key);
}

function readKnownFields<const K extends string>(
  raw: Record<string, unknown>,
  allowed: readonly K[],
  label: string,
): ReadonlyMap<K, unknown> {
  const fields = new Map<K, unknown>();
  for (const key of Reflect.ownKeys(raw)) {
    const matched = findAllowedKey(key, allowed);
    if (matched === undefined)
      throw new Error(`${label} has unknown key ${String(key)}.`);
    const descriptor = Object.getOwnPropertyDescriptor(raw, matched);
    if (!descriptor?.enumerable || !Object.hasOwn(descriptor, "value"))
      throw new Error(`${label}.${matched} must be an own data property.`);
    fields.set(matched, descriptor.value);
  }
  return fields;
}

function parseOptionalString(
  value: unknown,
  option: string,
): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== "string")
    throw new Error(`${option} must be a string, or be left undefined.`);
  return value;
}

function parseOptionalBoolean(value: unknown, option: string): boolean {
  if (value === undefined) return false;
  if (typeof value !== "boolean")
    throw new Error(`${option} must be a boolean, or be left undefined.`);
  return value;
}

function parseEnvironment(raw: unknown): ProcessHostEnvironment | undefined {
  if (raw === undefined) return undefined;
  if (!record(raw))
    throw new Error(
      "runProcessRecorded options.env must be a plain object, or be left undefined.",
    );
  const fields = readKnownFields(
    raw,
    environmentKeys,
    "runProcessRecorded options.env",
  );
  const columns = parseOptionalString(
    fields.get("COLUMNS"),
    "runProcessRecorded options.env.COLUMNS",
  );
  const noOscStatus = parseOptionalString(
    fields.get("NO_OSC_STATUS"),
    "runProcessRecorded options.env.NO_OSC_STATUS",
  );
  return Object.freeze({
    ...(columns === undefined ? {} : { COLUMNS: columns }),
    ...(noOscStatus === undefined ? {} : { NO_OSC_STATUS: noOscStatus }),
  });
}

function parseRecordedRunOptions(raw: unknown): ParsedRecordedRunOptions {
  if (raw === undefined) return defaultRecordedRunOptions;
  if (!record(raw))
    throw new Error(
      "runProcessRecorded options must be a plain object, or be left undefined.",
    );
  const fields = readKnownFields(raw, optionKeys, "runProcessRecorded options");
  const stderrIsTerminal = parseOptionalBoolean(
    fields.get("stderrIsTerminal"),
    "runProcessRecorded options.stderrIsTerminal",
  );
  const env = parseEnvironment(fields.get("env"));
  return Object.freeze({ env, stderrIsTerminal });
}

function decodeJoined(
  chunks: readonly Uint8Array[],
  totalBytes: number,
): string {
  const joined = new Uint8Array(totalBytes);
  let offset = 0;
  for (const chunk of chunks) {
    joined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder("utf-8", { fatal: false }).decode(joined);
}

export function createRecordedHost(
  options: RecordedRunOptions | undefined,
  capBytes: number = recordedStreamCapBytes,
): {
  readonly host: ProcessHost;
  readonly finish: (returnedCode: number) => RecordedRun;
} {
  const parsed = parseRecordedRunOptions(options);
  const streams: Record<StreamName, { chunks: Uint8Array[]; bytes: number }> = {
    stdout: { chunks: [], bytes: 0 },
    stderr: { chunks: [], bytes: 0 },
  };
  let state: BufferState = { kind: "ok" };
  const recordedCodes: number[] = [];

  const host: ProcessHost = {
    write(stream, bytes) {
      if (state.kind === "overflow")
        return Promise.resolve({ kind: "failed", stream, code: "EFBIG" });
      const bucket = streams[stream];
      if (bucket.bytes + bytes.byteLength > capBytes) {
        state = { kind: "overflow", stream, cap: capBytes };
        return Promise.resolve({ kind: "failed", stream, code: "EFBIG" });
      }
      bucket.chunks.push(bytes.slice());
      bucket.bytes += bytes.byteLength;
      return Promise.resolve({ kind: "written" });
    },
    exit(code) {
      recordedCodes.push(code);
    },
    exitWhenDrained(code) {
      recordedCodes.push(code);
    },
    onSignal() {
      return;
    },
    onCrash() {
      return;
    },
    now: () => performance.now(),
    terminal: () => undefined,
    ...(parsed.env === undefined ? {} : { env: parsed.env }),
    stderrIsTerminal: parsed.stderrIsTerminal,
  };

  return {
    host,
    finish(returnedCode: number): RecordedRun {
      switch (state.kind) {
        case "overflow":
          throw new Error(
            `Recorded ${state.stream} exceeded the ${String(state.cap)}-byte cap.`,
          );
        case "ok":
          break;
        default: {
          const unhandled: never = state;
          return unhandled;
        }
      }
      if (recordedCodes.length !== 1 || recordedCodes[0] !== returnedCode) {
        const recorded =
          recordedCodes.length === 0
            ? "none"
            : recordedCodes.map(String).join(", ");
        throw new Error(
          `Recorded run exit code mismatch: run returned ${String(returnedCode)}, host recorded ${recorded}.`,
        );
      }
      return {
        exitCode: returnedCode,
        stdout: decodeJoined(streams.stdout.chunks, streams.stdout.bytes),
        stderr: decodeJoined(streams.stderr.chunks, streams.stderr.bytes),
      };
    },
  };
}
