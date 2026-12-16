import { ownProperty } from "../shared/secrets.ts";
import type { ProcessHost, ProcessHostEnvironment } from "./process-types.ts";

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

function readEnvironment(
  env: ProcessHostEnvironment | undefined,
): ProcessHostEnvironment | undefined {
  if (typeof env !== "object" || env === null) return undefined;
  const columns = ownProperty(env, "COLUMNS");
  const noOscStatus = ownProperty(env, "NO_OSC_STATUS");
  return {
    ...(columns === undefined ? {} : { COLUMNS: columns }),
    ...(noOscStatus === undefined ? {} : { NO_OSC_STATUS: noOscStatus }),
  };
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
  const streams: Record<StreamName, { chunks: Uint8Array[]; bytes: number }> = {
    stdout: { chunks: [], bytes: 0 },
    stderr: { chunks: [], bytes: 0 },
  };
  let state: BufferState = { kind: "ok" };
  const recordedCodes: number[] = [];

  const env =
    typeof options === "object" && options !== null
      ? readEnvironment(ownProperty(options, "env"))
      : undefined;
  const stderrIsTerminal =
    typeof options === "object" && options !== null
      ? ownProperty(options, "stderrIsTerminal") === true
      : false;

  const host: ProcessHost = {
    write(stream, bytes) {
      if (state.kind === "overflow") return Promise.resolve(false);
      const bucket = streams[stream];
      if (bucket.bytes + bytes.byteLength > capBytes) {
        state = { kind: "overflow", stream, cap: capBytes };
        return Promise.resolve(false);
      }
      bucket.chunks.push(bytes.slice());
      bucket.bytes += bytes.byteLength;
      return Promise.resolve(true);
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
    ...(env === undefined ? {} : { env }),
    stderrIsTerminal,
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
