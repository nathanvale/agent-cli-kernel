import { fingersCrossed } from "@logtape/logtape";
import type { FingersCrossedSink, LogRecord } from "@logtape/logtape";
import type {
  AttachedAddon,
  Diagnostics,
  DiagnosticsCapability,
  DiagnosticsLevel,
  JsonValue,
  RunAddon,
  RunControl,
} from "../../kernel/index.ts";
import { terminalStatusOf } from "../../kernel/terminal-status.ts";
import { secretValues } from "../../shared/secrets.ts";
import type { SecretSources } from "../../shared/secrets.ts";
import {
  allocate,
  allocateSync,
  confirmClosed,
  locate,
  prepare,
} from "./custody.ts";
import type { Opened } from "./custody.ts";
import type { DiagnosticsIo } from "./io.ts";
import { limits } from "./limits.ts";
import { lineMaker, pipelineFor } from "./records.ts";
import type { Line, RunPipeline } from "./records.ts";

type Available = Extract<Diagnostics, { readonly status: "available" }>;
type SinkFailure = NonNullable<Available["sinkFailure"]>;
type Trusted = Extract<
  Diagnostics,
  { readonly status: "unavailable" }
>["trusted"];

export type DiagnosticsOptions = {
  readonly cli: string;
  readonly suite?: string;
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly argv?: readonly string[];
  readonly secrets?: SecretSources;
};

export type DiagnosticsAttached = AttachedAddon<DiagnosticsCapability> & {
  // Interface: Once, after the result is frozen: stop input, flush and close within the
  // limit, then resolve the frozen status. It never rejects.
  readonly freeze: (limitMilliseconds: number) => Promise<Diagnostics>;
};
export type DiagnosticsAddon = {
  readonly reportsStatus: true;
  readonly attach: (run: RunControl) => DiagnosticsAttached;
};

/** @deprecated Use DiagnosticsAttached; accepted decision N11 keeps this alias. */
export type StatusAttached = DiagnosticsAttached;
/** @deprecated Use DiagnosticsAddon; accepted decision N11 keeps this alias. */
export type StatusAddon = DiagnosticsAddon;

const maxHeldStatusReports =
  Math.floor(
    limits.bufferBytes / (limits.recordBytes + limits.recordOverheadBytes),
  ) - 1;

const listedLevels: Readonly<Record<DiagnosticsLevel, true>> = {
  trace: true,
  debug: true,
  info: true,
  warning: true,
  error: true,
  fatal: true,
};

function budgetFor(milliseconds: number): number {
  return Number.isFinite(milliseconds)
    ? Math.min(
        Math.max(0, milliseconds - limits.flushMarginMilliseconds),
        limits.flushMilliseconds - limits.flushMarginMilliseconds,
      )
    : limits.flushMilliseconds - limits.flushMarginMilliseconds;
}

async function race(work: Promise<void>, milliseconds: number) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const expiry = new Promise<boolean>((resolve) => {
    timer = setTimeout(() => resolve(false), milliseconds);
  });
  try {
    return await Promise.race([work.then(() => true), expiry]);
  } finally {
    clearTimeout(timer);
  }
}

function counter(value: number): boolean {
  return Number.isSafeInteger(value) && value >= 0;
}

function session(
  options: DiagnosticsOptions,
  io: DiagnosticsIo,
  run: RunControl,
): DiagnosticsAttached {
  const started = run.now();
  const secrets = secretValues(options);
  let sequence = 0;
  let handed = 0;
  let arrived = 0;
  let dropped = 0;
  let admitted = 0;
  let written = 0;
  let truncated = 0;
  let writtenBytes = 0;
  let reservedBytes = 0;
  let full = false;
  let failure: SinkFailure | null = null;
  let inputClosed = false;
  let frozen = false;
  let state: "idle" | "pending" | "open" | "failed" = "idle";
  let accounting: "ok" | "invalid" | "unavailable" = "ok";
  let opened: Opened | undefined;
  let closed = false;
  let released = false;
  let pipeline: RunPipeline | undefined;
  let makeLine: ((record: LogRecord) => Line) | undefined;
  let bufferedSink: FingersCrossedSink | undefined;
  let recordingStatus = false;
  let handlerRecorded = false;
  let heldStatusReports = 0;
  let crashing = false;
  let setup: Promise<void> | undefined;
  let pumping: Promise<void> | undefined;
  let inFlightOffset = 0;
  let finishing: Promise<void> | undefined;
  let freezing: Promise<Diagnostics> | undefined;
  const queue: Line[] = [];
  let queuedBytes = 0;
  let selfReports = 0;

  function fail(kind: SinkFailure) {
    failure ??= kind;
  }

  function admit(line: Line) {
    const charge = line.bytes.length + limits.recordOverheadBytes;
    if (inputClosed || state === "failed" || full) dropped += 1;
    else if (
      queue.length >= limits.bufferRecords ||
      queuedBytes + charge > limits.bufferBytes
    )
      dropped += 1;
    else if (reservedBytes + line.bytes.length > limits.runBytes) {
      full = true;
      fail("capacity");
      dropped += 1;
    } else {
      queue.push(line);
      queuedBytes += charge;
      reservedBytes += line.bytes.length;
      admitted += 1;
      if (line.truncated) truncated += 1;
      if (!crashing) pump();
    }
  }

  function writeHeadSync(descriptor: number, line: Line) {
    const writeNow = io.writeSync;
    if (!writeNow) throw new Error("Synchronous write is unavailable.");
    let offset = 0;
    while (offset < line.bytes.length) {
      const remaining = line.bytes.length - offset;
      const accepted = writeNow(descriptor, line.bytes.subarray(offset));
      if (!Number.isSafeInteger(accepted) || accepted <= 0)
        throw new Error("The file descriptor accepted no bytes.");
      if (accepted > remaining) accounting = "invalid";
      writtenBytes += accepted;
      offset += accepted;
    }
  }

  function drainQueueSync(descriptor: number) {
    try {
      for (let head = queue[0]; head; head = queue[0]) {
        writeHeadSync(descriptor, head);
        queue.shift();
        queuedBytes -= head.bytes.length + limits.recordOverheadBytes;
        written += 1;
      }
    } catch {
      fail("write");
      state = "failed";
    }
  }

  function drainQueuedAfterInFlightSync(descriptor: number) {
    const pending = queue.splice(1);
    let index = 0;
    try {
      for (; index < pending.length; index += 1) {
        const line = pending[index];
        if (!line) continue;
        writeHeadSync(descriptor, line);
        queuedBytes -= line.bytes.length + limits.recordOverheadBytes;
        written += 1;
      }
    } catch {
      queue.push(...pending.slice(index));
      fail("write");
      state = "failed";
    }
  }

  async function writeHead(descriptor: number, line: Line) {
    let offset = 0;
    inFlightOffset = 0;
    try {
      while (offset < line.bytes.length) {
        const remaining = line.bytes.length - offset;
        const accepted = await io.write(
          descriptor,
          line.bytes.subarray(offset),
        );
        if (!Number.isSafeInteger(accepted) || accepted <= 0)
          throw new Error("The file descriptor accepted no bytes.");
        if (accepted > remaining) accounting = "invalid";
        writtenBytes += accepted;
        offset += accepted;
        inFlightOffset = offset;
      }
    } finally {
      inFlightOffset = 0;
    }
  }

  async function drainQueue(descriptor: number) {
    try {
      for (let head = queue[0]; head && !frozen; head = queue[0]) {
        await writeHead(descriptor, head);
        queue.shift();
        queuedBytes -= head.bytes.length + limits.recordOverheadBytes;
        written += 1;
      }
    } catch {
      fail("write");
      state = "failed";
    }
  }

  function pump() {
    if (pumping || state !== "open" || !opened || frozen || !queue.length)
      return;
    pumping = drainQueue(opened.descriptor).finally(() => {
      pumping = undefined;
    });
  }

  function discardLateOpen(descriptor: number) {
    try {
      io.close(descriptor);
    } catch {
      return;
    }
  }

  async function prepareSink() {
    const directory = locate(options.environment, options.cli, options.suite);
    const place = directory === undefined ? undefined : prepare(directory);
    if (!place) {
      fail("setup");
      state = "failed";
      return;
    }
    await Promise.resolve();
    if (frozen || opened || state === "failed") return;
    const immediate = allocateSync(place, run.runId, io);
    const result =
      immediate === "capacity"
        ? await allocate(place, run.runId, io, () => frozen, run.now)
        : immediate;
    if (typeof result === "string") {
      if (!opened) {
        if (result !== "abandoned") fail(result);
        state = "failed";
      }
      return;
    }
    if (frozen || opened) {
      discardLateOpen(result.descriptor);
      return;
    }
    opened = result;
    state = "open";
    pump();
  }

  function prepareLineMaker(): boolean {
    if (makeLine) return true;
    if (secrets === undefined) {
      fail("setup");
      state = "failed";
      return false;
    }
    try {
      makeLine = lineMaker(secrets);
      return true;
    } catch {
      fail("setup");
      state = "failed";
      return false;
    }
  }

  function openSink() {
    if (state !== "idle") return;
    state = "pending";
    if (!prepareLineMaker()) return;
    setup = prepareSink();
  }

  function openSinkSync(): boolean {
    if (opened) return true;
    if (state === "failed" || !io.writeSync) return false;
    if (!prepareLineMaker()) return false;
    const directory = locate(options.environment, options.cli);
    const place = directory === undefined ? undefined : prepare(directory);
    if (!place) {
      fail("setup");
      state = "failed";
      return false;
    }
    const result = allocateSync(place, run.runId, io);
    if (typeof result === "string") {
      if (result !== "abandoned") fail(result);
      state = "failed";
      return false;
    }
    opened = result;
    state = "open";
    return true;
  }

  function pipelineWith(): RunPipeline | undefined {
    try {
      const sink = (record: LogRecord) => {
        if (!crashing) openSink();
        if (!makeLine) {
          dropped += 1;
          return;
        }
        try {
          admit(makeLine(record));
        } catch {
          dropped += 1;
        }
      };
      // Interface: LogTape 2.4.2 resets the buffer lifecycle after bufferAction("flush")
      // rather than entering passthrough mode, and triggerLevel defaults to "error";
      // setting triggerLevel to "fatal" and returning "flush" once a handler record
      // arrives keeps later status reports flowing to the open log.
      bufferedSink = fingersCrossed(sink, {
        triggerLevel: "fatal",
        afterTrigger: "passthrough",
        maxBufferSize: maxHeldStatusReports,
        bufferAction() {
          if (recordingStatus) {
            if (handlerRecorded) return "flush";
            heldStatusReports += 1;
            return undefined;
          }
          arrived += 1;
          if (!handlerRecorded) {
            dropped += Math.max(0, heldStatusReports - maxHeldStatusReports);
            heldStatusReports = 0;
            handlerRecorded = true;
          }
          return "flush";
        },
      });
      return pipelineFor([options.cli, "diagnostics"], bufferedSink, () => {
        selfReports += 1;
      });
    } catch {
      bufferedSink = undefined;
      return undefined;
    }
  }

  function ensurePipeline() {
    if (pipeline || state === "failed") return;
    pipeline = pipelineWith();
    if (!pipeline) {
      fail("setup");
      state = "failed";
    }
  }

  function submit(
    kind: "handler" | "status",
    event: string,
    facts: JsonValue,
    level: DiagnosticsLevel,
  ) {
    if (frozen) return;
    if (kind === "status" && (inputClosed || run.signal.aborted)) return;
    sequence += 1;
    if (
      inputClosed ||
      run.signal.aborted ||
      !Object.hasOwn(listedLevels, level)
    ) {
      dropped += 1;
      return;
    }
    ensurePipeline();
    if (!pipeline) {
      if (kind === "handler") dropped += 1;
      return;
    }
    if (kind === "handler") handed += 1;
    recordingStatus = kind === "status";
    try {
      pipeline(level, {
        runId: run.runId,
        commandIdentity: run.commandIdentity,
        event,
        facts,
        seq: sequence,
        elapsedMilliseconds: Math.round(run.now() - started),
      });
    } finally {
      recordingStatus = false;
    }
  }

  function record(
    event: string,
    facts: JsonValue,
    level: DiagnosticsLevel = "info",
  ) {
    submit("handler", event, facts, level);
  }

  function checkedSize(descriptor: number): number | undefined {
    let size: number;
    try {
      size = io.size(descriptor);
    } catch {
      accounting = "unavailable";
      return undefined;
    }
    if (size !== writtenBytes && accounting === "ok") accounting = "invalid";
    return accounting === "ok" ? size : undefined;
  }

  function closeSink() {
    if (!opened || released) return;
    const size = checkedSize(opened.descriptor);
    released = true;
    try {
      io.close(opened.descriptor);
      closed = true;
    } catch {
      fail("close");
    }
    if (closed && size !== undefined) confirmClosed(opened, size);
  }

  function closeWithoutMarker() {
    if (!opened || released) return;
    released = true;
    try {
      io.close(opened.descriptor);
    } catch {
      return;
    }
  }

  async function finishWork() {
    if (setup) await setup;
    while (state === "open" && queue.length > 0 && !frozen) {
      pump();
      await pumping;
    }
    if (pumping) await pumping;
    if (!frozen) closeSink();
    else closeWithoutMarker();
  }

  function finish(limitMilliseconds: number) {
    if (!inputClosed) {
      if (handlerRecorded) bufferedSink?.flush();
      else {
        heldStatusReports = 0;
        bufferedSink?.discard();
      }
    }
    inputClosed = true;
    finishing ??= finishWork();
    return race(finishing, budgetFor(limitMilliseconds));
  }

  function flushHeldStatusOnCrash() {
    if (!openSinkSync()) {
      dropped += heldStatusReports;
      heldStatusReports = 0;
      bufferedSink?.discard();
      return;
    }
    dropped += Math.max(0, heldStatusReports - maxHeldStatusReports);
    heldStatusReports = 0;
    crashing = true;
    try {
      bufferedSink?.flush();
    } finally {
      crashing = false;
    }
    if (opened && !pumping && queue.length > 0 && io.writeSync)
      drainQueueSync(opened.descriptor);
  }

  function flushRecordedOnCrash() {
    if (queue.length === 0 || !io.writeSync) return;
    if (!opened && !openSinkSync()) return;
    if (!opened) return;
    if (!pumping) {
      drainQueueSync(opened.descriptor);
      return;
    }
    if (inFlightOffset === 0 && queue.length > 1)
      drainQueuedAfterInFlightSync(opened.descriptor);
  }

  function flushOnCrash() {
    if (inputClosed || frozen) return;
    if (!handlerRecorded && heldStatusReports > 0) {
      flushHeldStatusOnCrash();
      return;
    }
    if (handlerRecorded) flushRecordedOnCrash();
  }

  function facts(complete: boolean): Available {
    return {
      status: "available",
      file: opened?.file ?? null,
      sinkFailure: failure,
      droppedRecords: dropped + Math.max(0, handed - arrived),
      unflushedRecords: queue.length,
      truncatedRecords: truncated,
      countsComplete: complete,
      closed,
    };
  }

  function build(): Diagnostics {
    const available = facts(selfReports === 0);
    const consistent =
      [
        available.droppedRecords,
        available.unflushedRecords,
        available.truncatedRecords,
        admitted,
        written,
      ].every(counter) &&
      admitted === written + queue.length &&
      truncated <= admitted &&
      arrived <= handed;
    if (accounting === "ok" && consistent) return available;
    const base: Trusted = {
      file: available.file,
      sinkFailure: failure,
      closed,
      countsComplete: false,
    };
    const trusted: Trusted = consistent
      ? {
          ...base,
          droppedRecords: available.droppedRecords,
          truncatedRecords: available.truncatedRecords,
        }
      : base;
    return {
      status: "unavailable",
      reason:
        accounting === "unavailable" ? "status-unavailable" : "status-invalid",
      trusted,
    };
  }

  async function freezeOnce(limitMilliseconds: number) {
    const done = await finish(limitMilliseconds);
    frozen = true;
    if (!done) fail("flush-timeout");
    return build();
  }

  terminalStatusOf(run.signal)?.observe((fields) => {
    submit("status", "status-report", { ...fields }, "info");
  });

  return {
    capability: Object.freeze({ record }),
    freeze(limitMilliseconds) {
      freezing ??= freezeOnce(limitMilliseconds).catch(
        (): Diagnostics => ({
          status: "unavailable",
          reason: "status-unavailable",
          trusted: { file: opened?.file ?? null },
        }),
      );
      return freezing;
    },
    async settle(limitMilliseconds) {
      await finish(limitMilliseconds ?? limits.flushMilliseconds);
      return true;
    },
    killNow() {
      flushOnCrash();
      inputClosed = true;
      frozen = true;
      if (!pumping) closeWithoutMarker();
      finishing ??= finishWork();
    },
  };
}

export function createDiagnostics(
  options: DiagnosticsOptions,
  io: DiagnosticsIo,
): DiagnosticsAddon {
  const addon: DiagnosticsAddon = {
    reportsStatus: true,
    attach: (run) => session(options, io, run),
  };
  const seam: RunAddon<DiagnosticsCapability> = addon;
  void seam;
  return addon;
}
