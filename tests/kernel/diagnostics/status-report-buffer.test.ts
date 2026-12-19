import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { fingersCrossed } from "@logtape/logtape";
import type { LogLevel, LogRecord } from "@logtape/logtape";
import {
  locate,
  prepare,
} from "../../../kernel/src/addons/diagnostics/custody.ts";
import { nodeIo } from "../../../kernel/src/addons/diagnostics/io.ts";
import type { DiagnosticsIo } from "../../../kernel/src/addons/diagnostics/io.ts";
import { limits } from "../../../kernel/src/addons/diagnostics/limits.ts";
import { createDiagnostics } from "../../../kernel/src/addons/diagnostics/run.ts";
import type { JsonValue } from "../../../kernel/src/kernel/index.ts";
import {
  openTerminalStatus,
  terminalStatusOf,
} from "../../../kernel/src/kernel/terminal-status.ts";
import { ownedFolders } from "../../support/fixture-files.ts";
import { seeded } from "../terminal-status/status-reports.ts";

const folder = ownedFolders();

const expectedMaxHeldStatusReports = 14;

function makeLogRecord(
  event: string,
  level: LogLevel,
  timestamp: number,
  seq: number,
): LogRecord {
  return {
    category: ["dxs", "diagnostics"],
    level,
    timestamp,
    rawMessage: "{event}",
    message: ["", event, ""],
    properties: { event, seq },
  };
}

function logFilesUnder(state: string): readonly string[] {
  const dir = join(state, "my-agent-dojo", "dxs", "diagnostics");
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .map((name) => join(dir, name));
}

function readEntries(path: string): readonly unknown[] {
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line));
}

function fieldOf(entry: unknown, key: string): unknown {
  return typeof entry === "object" && entry !== null
    ? Reflect.get(entry, key)
    : undefined;
}

function throwingFacts(): JsonValue {
  const value: { readonly [key: string]: JsonValue } = {};
  Object.defineProperty(value, "broken", {
    enumerable: true,
    get() {
      throw new Error("redaction refusal");
    },
  });
  return value;
}

function attachWithTerminalStatus(
  state: string,
  io: DiagnosticsIo = nodeIo,
  extra: {
    readonly argv?: readonly string[];
    readonly secrets?: {
      readonly options?: readonly string[];
      readonly fileOptions?: readonly string[];
      readonly environment?: readonly string[];
    };
  } = {},
) {
  const controller = new AbortController();
  let current = 100;
  openTerminalStatus({
    signal: controller.signal,
    gate: {
      entry: "process",
      stderrIsTerminal: true,
      machineOutput: false,
      stdio: "envelope",
      optOut: undefined,
    },
    cli: "dxs",
    secrets: () => [],
    write: () => Promise.resolve({ kind: "written" }),
  });
  const attached = createDiagnostics(
    {
      cli: "dxs",
      environment: { XDG_STATE_HOME: state },
      ...extra,
    },
    io,
  ).attach({
    runId: crypto.randomUUID(),
    commandIdentity: "dxs.check",
    summary: "Check status report buffering.",
    signal: controller.signal,
    now: () => current,
  });
  const status = terminalStatusOf(controller.signal);
  if (!status) throw new Error("expected terminal status run");
  return {
    attached,
    status,
    controller,
    advance: (milliseconds: number) => {
      current += milliseconds;
    },
  };
}

describe("pinned LogTape 2.4.2 fingersCrossed behaviour relied on by diagnostics", () => {
  test("bufferAction flush emits held records before the trigger record in order with original timestamps", () => {
    const emitted: LogRecord[] = [];
    const sink = fingersCrossed((record) => emitted.push(record), {
      triggerLevel: "fatal",
      afterTrigger: "passthrough",
      maxBufferSize: expectedMaxHeldStatusReports,
      bufferAction(record) {
        return record.properties.event === "status-report"
          ? undefined
          : "flush";
      },
    });
    sink(makeLogRecord("status-report", "info", 1_000, 1));
    sink(makeLogRecord("status-report", "info", 2_000, 2));
    expect(emitted).toHaveLength(0);
    sink(makeLogRecord("handler", "info", 3_000, 3));
    expect(
      emitted.map((record) => ({
        event: record.properties.event,
        seq: record.properties.seq,
        timestamp: record.timestamp,
      })),
    ).toEqual([
      { event: "status-report", seq: 1, timestamp: 1_000 },
      { event: "status-report", seq: 2, timestamp: 2_000 },
      { event: "handler", seq: 3, timestamp: 3_000 },
    ]);
  });

  test("maxBufferSize drops the oldest records first on overflow", () => {
    const emitted: LogRecord[] = [];
    const sink = fingersCrossed((record) => emitted.push(record), {
      triggerLevel: "fatal",
      maxBufferSize: 3,
      bufferAction(record) {
        return record.properties.event === "status-report"
          ? undefined
          : "flush";
      },
    });
    for (let seq = 1; seq <= 5; seq += 1)
      sink(makeLogRecord("status-report", "info", seq * 1_000, seq));
    sink(makeLogRecord("handler", "info", 6_000, 6));
    expect(emitted.map((record) => record.properties.seq)).toEqual([
      3, 4, 5, 6,
    ]);
  });

  test("discard writes nothing", () => {
    const emitted: LogRecord[] = [];
    const sink = fingersCrossed((record) => emitted.push(record), {
      triggerLevel: "fatal",
      maxBufferSize: expectedMaxHeldStatusReports,
      bufferAction(record) {
        return record.properties.event === "status-report"
          ? undefined
          : "flush";
      },
    });
    sink(makeLogRecord("status-report", "info", 1_000, 1));
    sink(makeLogRecord("status-report", "info", 2_000, 2));
    sink.discard();
    expect(emitted).toHaveLength(0);
  });
});

describe("diagnostics status-report buffering", () => {
  test("a handler record refused by redaction does not flush held status reports or open a log file", async () => {
    const state = folder("ack-323-redact-");
    const { attached, status } = attachWithTerminalStatus(state);
    status.working(["check"]);
    attached.capability.record("secret-throw", throwingFacts());
    status.decide({ value: "done" });
    const frozen = await attached.freeze(500);
    expect(fieldOf(frozen, "status")).toBe("available");
    expect(fieldOf(frozen, "file")).toBeNull();
    expect(fieldOf(frozen, "closed")).toBe(false);
    expect(fieldOf(frozen, "droppedRecords")).toBe(1);
    expect(fieldOf(frozen, "countsComplete")).toBe(false);
    expect(logFilesUnder(state)).toEqual([]);
  });

  test("a long run with many status reports and no handler record stays within byte limits and opens no file", async () => {
    const state = folder("ack-323-long-quiet-");
    const { attached, status } = attachWithTerminalStatus(state);
    status.working(["check"]);
    for (let index = 0; index < 300; index += 1)
      status.report({
        id: [],
        raw: [],
        value: "working",
        message: `step ${String(index)} ${"x".repeat(512)}`,
      });
    status.decide({ value: "done" });
    const frozen = await attached.freeze(500);
    expect(fieldOf(frozen, "status")).toBe("available");
    expect(fieldOf(frozen, "file")).toBeNull();
    expect(fieldOf(frozen, "closed")).toBe(false);
    expect(fieldOf(frozen, "droppedRecords")).toBe(0);
    expect(fieldOf(frozen, "sinkFailure")).toBeNull();
    expect(logFilesUnder(state)).toEqual([]);
  });

  test("a long run with many status reports before a handler record drops oldest reports and stays within byte limits", async () => {
    const state = folder("ack-323-long-flush-");
    const { attached, status } = attachWithTerminalStatus(state);
    status.working(["check"]);
    const totalReports = expectedMaxHeldStatusReports + 25;
    for (let index = 1; index < totalReports; index += 1)
      status.report({
        id: [],
        raw: [],
        value: "working",
        message: `step-${String(index)}`,
      });
    attached.capability.record("first-handler", { ok: true });
    status.decide({ value: "done" });
    const frozen = await attached.freeze(500);
    expect(fieldOf(frozen, "status")).toBe("available");
    expect(fieldOf(frozen, "file")).not.toBeNull();
    expect(fieldOf(frozen, "closed")).toBe(true);
    expect(fieldOf(frozen, "sinkFailure")).toBeNull();
    expect(fieldOf(frozen, "droppedRecords")).toBe(
      totalReports - expectedMaxHeldStatusReports,
    );
    expect(fieldOf(frozen, "countsComplete")).toBe(true);
    const files = logFilesUnder(state);
    expect(files).toHaveLength(1);
    const logPath = files[0] ?? "";
    expect(statSync(logPath).size).toBeLessThanOrEqual(limits.runBytes);
    const entries = readEntries(logPath);
    expect(entries).toHaveLength(expectedMaxHeldStatusReports + 2);
    expect(fieldOf(entries[0], "event")).toBe("status-report");
    expect(fieldOf(entries[expectedMaxHeldStatusReports - 1], "event")).toBe(
      "status-report",
    );
    expect(fieldOf(entries[expectedMaxHeldStatusReports], "event")).toBe(
      "first-handler",
    );
    expect(fieldOf(entries[expectedMaxHeldStatusReports + 1], "event")).toBe(
      "status-report",
    );
  });

  test("held status reports keep their original elapsed times ahead of the first handler record", async () => {
    const state = folder("ack-323-times-");
    const { attached, status, advance } = attachWithTerminalStatus(state);
    advance(10);
    status.working(["check"]);
    advance(15);
    status.report({ id: [], raw: [], value: "working", message: "mid" });
    advance(75);
    attached.capability.record("handler-event", { ok: true });
    advance(60);
    status.decide({ value: "done" });
    const frozen = await attached.freeze(500);
    expect(fieldOf(frozen, "status")).toBe("available");
    const files = logFilesUnder(state);
    expect(files).toHaveLength(1);
    const entries = readEntries(files[0] ?? "");
    expect(entries.map((entry) => fieldOf(entry, "event"))).toEqual([
      "status-report",
      "status-report",
      "handler-event",
      "status-report",
    ]);
    expect(
      entries.map((entry) => fieldOf(entry, "elapsedMilliseconds")),
    ).toEqual([10, 25, 100, 160]);
  });

  test("status reports after abort or closed input are ignored without counting as dropped records", async () => {
    const abortedState = folder("ack-323-aborted-status-");
    const abortedRun = attachWithTerminalStatus(abortedState);
    abortedRun.status.working(["check"]);
    abortedRun.controller.abort();
    abortedRun.status.report({
      id: [],
      raw: [],
      value: "working",
      message: "after-abort",
    });
    const abortedFrozen = await abortedRun.attached.freeze(500);
    expect(fieldOf(abortedFrozen, "status")).toBe("available");
    expect(fieldOf(abortedFrozen, "file")).toBeNull();
    expect(fieldOf(abortedFrozen, "droppedRecords")).toBe(0);

    const closedState = folder("ack-323-closed-status-");
    const closedRun = attachWithTerminalStatus(closedState);
    closedRun.status.working(["check"]);
    await closedRun.attached.settle(500);
    closedRun.status.report({
      id: [],
      raw: [],
      value: "working",
      message: "after-close",
    });
    const closedFrozen = await closedRun.attached.freeze(500);
    expect(fieldOf(closedFrozen, "status")).toBe("available");
    expect(fieldOf(closedFrozen, "file")).toBeNull();
    expect(fieldOf(closedFrozen, "droppedRecords")).toBe(0);

    const controlState = folder("ack-323-aborted-handler-");
    const controlRun = attachWithTerminalStatus(controlState);
    controlRun.controller.abort();
    controlRun.attached.capability.record("after-abort", { ok: true });
    const controlFrozen = await controlRun.attached.freeze(500);
    expect(fieldOf(controlFrozen, "status")).toBe("available");
    expect(fieldOf(controlFrozen, "droppedRecords")).toBe(1);
  });

  test("seeded random sequences of status reports, handler records, redaction refusals, freeze and killNow match the model", async () => {
    const next = seeded(323_202_617);
    const trials = 24;
    for (let trial = 0; trial < trials; trial += 1) {
      const state = folder(`ack-323-prop-${String(trial)}-`);
      const { attached, status } = attachWithTerminalStatus(state);
      status.working(["check"]);
      let buffered: string[] = ["status:init"];
      const emitted: string[] = [];
      let opened = false;
      let refused = 0;
      let evicted = 0;
      const steps = 1 + Math.floor(next() * 35);
      for (let step = 0; step < steps; step += 1) {
        const roll = next();
        if (roll < 0.65) {
          const tag = `s-${String(step)}`;
          status.report({
            id: [],
            raw: [],
            value: "working",
            message: tag,
          });
          if (opened) emitted.push(`status:${tag}`);
          else {
            buffered.push(`status:${tag}`);
            if (buffered.length > expectedMaxHeldStatusReports) {
              evicted += buffered.length - expectedMaxHeldStatusReports;
              buffered = buffered.slice(
                buffered.length - expectedMaxHeldStatusReports,
              );
            }
          }
        } else if (roll < 0.85) {
          attached.capability.record("refused", throwingFacts());
          refused += 1;
        } else {
          const event = `h-${String(step)}`;
          attached.capability.record(event, { step });
          if (!opened) {
            emitted.push(...buffered);
            buffered = [];
            opened = true;
          }
          emitted.push(`handler:${event}`);
        }
      }
      const killPath = next() < 0.25;
      if (killPath) {
        attached.killNow();
        const frozen = await attached.freeze(500);
        expect(fieldOf(frozen, "status")).toBe("available");
        expect(fieldOf(frozen, "closed")).toBe(false);
        const files = logFilesUnder(state);
        if (!opened) {
          expect(files).toHaveLength(1);
          const logPath = files[0] ?? "";
          expect(fieldOf(frozen, "file")).toBe(logPath);
          expect(fieldOf(frozen, "droppedRecords")).toBe(refused + evicted);
          expect(statSync(logPath).size).toBeLessThanOrEqual(limits.runBytes);
          const entries = readEntries(logPath);
          expect(entries).toHaveLength(buffered.length);
          const actual = entries.map((entry) => {
            const facts = fieldOf(entry, "facts");
            const msg = fieldOf(facts, "msg");
            return typeof msg === "string" && msg !== ""
              ? `status:${msg}`
              : "status:init";
          });
          expect(actual).toEqual(buffered);
        } else if (files[0] !== undefined) {
          expect(statSync(files[0]).size).toBeLessThanOrEqual(limits.runBytes);
        }
        continue;
      }
      status.decide({ value: "done" });
      if (opened) emitted.push("status:done");
      const frozen = await attached.freeze(500);
      expect(fieldOf(frozen, "status")).toBe("available");
      const files = logFilesUnder(state);
      if (!opened) {
        expect(files).toEqual([]);
        expect(fieldOf(frozen, "file")).toBeNull();
        expect(fieldOf(frozen, "closed")).toBe(false);
        expect(fieldOf(frozen, "droppedRecords")).toBe(refused);
      } else {
        expect(files).toHaveLength(1);
        const logPath = files[0] ?? "";
        expect(fieldOf(frozen, "file")).toBe(logPath);
        expect(fieldOf(frozen, "closed")).toBe(true);
        expect(fieldOf(frozen, "droppedRecords")).toBe(refused + evicted);
        expect(statSync(logPath).size).toBeLessThanOrEqual(limits.runBytes);
        const entries = readEntries(logPath);
        expect(entries).toHaveLength(emitted.length);
        const actual = entries.map((entry) => {
          const event = fieldOf(entry, "event");
          if (event !== "status-report") return `handler:${String(event)}`;
          const facts = fieldOf(entry, "facts");
          if (fieldOf(facts, "state") === "done") return "status:done";
          const msg = fieldOf(facts, "msg");
          return typeof msg === "string" && msg !== ""
            ? `status:${msg}`
            : "status:init";
        });
        expect(actual).toEqual(emitted);
        let previousSeq = 0;
        for (const entry of entries) {
          const seq = Number(fieldOf(entry, "seq"));
          expect(seq).toBeGreaterThan(previousSeq);
          previousSeq = seq;
        }
      }
    }
  });

  test("crashing after a handler record while the asynchronous open is pending writes held status reports and the handler record once into one log file", async () => {
    const state = folder("ack-323-crash-open-pending-");
    let openCalls = 0;
    let closeCalls = 0;
    const io: DiagnosticsIo = {
      ...nodeIo,
      open: (path, flags, mode) => {
        openCalls += 1;
        return nodeIo.open(path, flags, mode);
      },
      close: (descriptor) => {
        closeCalls += 1;
        nodeIo.close(descriptor);
      },
    };
    const { attached, status } = attachWithTerminalStatus(state, io);
    status.working(["check"]);
    status.report({ id: [], raw: [], value: "working", message: "before" });
    attached.capability.record("handler-step", { ok: true });
    status.report({ id: [], raw: [], value: "working", message: "after" });
    attached.killNow();

    const immediateFiles = logFilesUnder(state);
    expect(immediateFiles).toHaveLength(1);
    const immediateEntries = readEntries(immediateFiles[0] ?? "");
    expect(immediateEntries.map((entry) => fieldOf(entry, "event"))).toEqual([
      "status-report",
      "status-report",
      "handler-step",
      "status-report",
    ]);
    expect(immediateEntries.map((entry) => fieldOf(entry, "seq"))).toEqual([
      1, 2, 3, 4,
    ]);

    const frozen = await attached.freeze(500);
    await new Promise((resolve) => setImmediate(resolve));
    expect(openCalls).toBe(1);
    expect(closeCalls).toBe(1);
    expect(logFilesUnder(state)).toHaveLength(1);
    const settledEntries = readEntries(immediateFiles[0] ?? "");
    expect(settledEntries.map((entry) => fieldOf(entry, "seq"))).toEqual([
      1, 2, 3, 4,
    ]);
    expect(fieldOf(frozen, "status")).toBe("available");
    expect(fieldOf(frozen, "file")).toBe(immediateFiles[0]);
    expect(fieldOf(frozen, "sinkFailure")).toBeNull();
    expect(fieldOf(frozen, "unflushedRecords")).toBe(0);
    expect(fieldOf(frozen, "closed")).toBe(false);
  });

  test("crashing while a contested allocation lock keeps the asynchronous open pending writes all queued records once without a second open", async () => {
    const state = folder("ack-323-crash-lock-pending-");
    const directory = locate({ XDG_STATE_HOME: state }, "dxs");
    if (!directory) throw new Error("expected diagnostics directory");
    const place = prepare(directory);
    if (!place) throw new Error("expected prepared diagnostics directory");
    const lock = join(place.directory, ".allocation-lock");
    mkdirSync(lock, { mode: 0o700 });
    writeFileSync(join(lock, "holder"), "");

    let openCalls = 0;
    let closeCalls = 0;
    const io: DiagnosticsIo = {
      ...nodeIo,
      open: (path, flags, mode) => {
        openCalls += 1;
        return nodeIo.open(path, flags, mode);
      },
      close: (descriptor) => {
        closeCalls += 1;
        nodeIo.close(descriptor);
      },
    };
    const { attached, status } = attachWithTerminalStatus(state, io);
    try {
      status.working(["check"]);
      status.report({ id: [], raw: [], value: "working", message: "before" });
      attached.capability.record("handler-step", { ok: true });
      status.report({ id: [], raw: [], value: "working", message: "after" });
      await new Promise((resolve) => setImmediate(resolve));
      expect(openCalls).toBe(0);
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
    attached.killNow();

    const immediateFiles = logFilesUnder(state);
    expect(immediateFiles).toHaveLength(1);
    const immediateEntries = readEntries(immediateFiles[0] ?? "");
    expect(immediateEntries.map((entry) => fieldOf(entry, "event"))).toEqual([
      "status-report",
      "status-report",
      "handler-step",
      "status-report",
    ]);
    expect(immediateEntries.map((entry) => fieldOf(entry, "seq"))).toEqual([
      1, 2, 3, 4,
    ]);

    const frozen = await attached.freeze(500);
    expect(openCalls).toBe(1);
    expect(closeCalls).toBe(1);
    expect(logFilesUnder(state)).toHaveLength(1);
    expect(
      readEntries(immediateFiles[0] ?? "").map((entry) =>
        fieldOf(entry, "seq"),
      ),
    ).toEqual([1, 2, 3, 4]);
    expect(fieldOf(frozen, "status")).toBe("available");
    expect(fieldOf(frozen, "sinkFailure")).toBeNull();
    expect(fieldOf(frozen, "unflushedRecords")).toBe(0);
    expect(fieldOf(frozen, "closed")).toBe(false);
  });

  test("crashing while an asynchronous write is in flight writes queued records behind it synchronously with at most the single in-flight record deferred and no duplicate writes", async () => {
    const state = folder("ack-323-crash-write-in-flight-");
    let resolveEntered!: () => void;
    const firstWriteEntered = new Promise<void>((resolve) => {
      resolveEntered = resolve;
    });
    let releaseFirstWrite!: () => void;
    const holdFirstWrite = new Promise<void>((resolve) => {
      releaseFirstWrite = resolve;
    });
    let asyncWrites = 0;
    let closeCalls = 0;
    const io: DiagnosticsIo = {
      ...nodeIo,
      write: async (descriptor, bytes) => {
        asyncWrites += 1;
        if (asyncWrites === 1) {
          resolveEntered();
          await holdFirstWrite;
        }
        return nodeIo.write(descriptor, bytes);
      },
      close: (descriptor) => {
        closeCalls += 1;
        nodeIo.close(descriptor);
      },
    };
    const { attached, status } = attachWithTerminalStatus(state, io);
    status.working(["check"]);
    status.report({ id: [], raw: [], value: "working", message: "before" });
    attached.capability.record("handler-step", { ok: true });
    status.report({ id: [], raw: [], value: "working", message: "after" });
    await firstWriteEntered;
    attached.killNow();

    expect(closeCalls).toBe(0);
    const files = logFilesUnder(state);
    expect(files).toHaveLength(1);
    const immediateEntries = readEntries(files[0] ?? "");
    expect(immediateEntries.map((entry) => fieldOf(entry, "event"))).toEqual([
      "status-report",
      "handler-step",
      "status-report",
    ]);
    expect(immediateEntries.map((entry) => fieldOf(entry, "seq"))).toEqual([
      2, 3, 4,
    ]);

    releaseFirstWrite();
    const frozen = await attached.freeze(500);
    expect(closeCalls).toBe(1);
    expect(logFilesUnder(state)).toHaveLength(1);
    const settledEntries = readEntries(files[0] ?? "");
    expect(settledEntries).toHaveLength(4);
    expect(
      settledEntries
        .map((entry) => Number(fieldOf(entry, "seq")))
        .sort((left, right) => left - right),
    ).toEqual([1, 2, 3, 4]);
    expect(fieldOf(frozen, "status")).toBe("available");
    expect(fieldOf(frozen, "sinkFailure")).toBeNull();
    expect(fieldOf(frozen, "unflushedRecords")).toBe(0);
    expect(fieldOf(frozen, "droppedRecords")).toBe(0);
    expect(fieldOf(frozen, "closed")).toBe(false);
  });

  test("crashing while a partial asynchronous write is in flight skips synchronous writes to avoid byte interleaving", async () => {
    const state = folder("ack-323-crash-partial-write-");
    let resolveSecondChunk!: () => void;
    const secondChunkEntered = new Promise<void>((resolve) => {
      resolveSecondChunk = resolve;
    });
    let releaseSecondChunk!: () => void;
    const holdSecondChunk = new Promise<void>((resolve) => {
      releaseSecondChunk = resolve;
    });
    let asyncWrites = 0;
    let writeSyncCalls = 0;
    let closeCalls = 0;
    const io: DiagnosticsIo = {
      ...nodeIo,
      write: async (descriptor, bytes) => {
        asyncWrites += 1;
        if (asyncWrites === 1) {
          const half = Math.max(1, Math.floor(bytes.length / 2));
          const writeNow = nodeIo.writeSync;
          if (!writeNow) throw new Error("expected nodeIo.writeSync");
          return writeNow(descriptor, bytes.subarray(0, half));
        }
        if (asyncWrites === 2) {
          resolveSecondChunk();
          await holdSecondChunk;
        }
        return nodeIo.write(descriptor, bytes);
      },
      writeSync: (descriptor, bytes) => {
        writeSyncCalls += 1;
        const writeNow = nodeIo.writeSync;
        if (!writeNow) throw new Error("expected nodeIo.writeSync");
        return writeNow(descriptor, bytes);
      },
      close: (descriptor) => {
        closeCalls += 1;
        nodeIo.close(descriptor);
      },
    };
    const { attached, status } = attachWithTerminalStatus(state, io);
    status.working(["check"]);
    status.report({ id: [], raw: [], value: "working", message: "before" });
    attached.capability.record("handler-step", { ok: true });
    await secondChunkEntered;
    attached.killNow();

    expect(writeSyncCalls).toBe(0);
    expect(closeCalls).toBe(0);

    releaseSecondChunk();
    const frozen = await attached.freeze(500);
    expect(closeCalls).toBe(1);
    const files = logFilesUnder(state);
    expect(files).toHaveLength(1);
    const entries = readEntries(files[0] ?? "");
    expect(entries).toHaveLength(1);
    expect(fieldOf(entries[0], "event")).toBe("status-report");
    expect(fieldOf(entries[0], "seq")).toBe(1);
    expect(fieldOf(frozen, "status")).toBe("available");
    expect(fieldOf(frozen, "sinkFailure")).toBeNull();
    expect(fieldOf(frozen, "unflushedRecords")).toBe(2);
    expect(fieldOf(frozen, "closed")).toBe(false);
  });

  test("reads declared secret files before the handler can replace them while keeping log allocation deferred", async () => {
    const state = folder("ack-323-secret-read-early-");
    const secretFile = join(state, "token.txt");
    const originalSecret = `T5SYNTHMARKER-original-${crypto.randomUUID()}`;
    const replacementSecret = `T5SYNTHMARKER-replacement-${crypto.randomUUID()}`;
    writeFileSync(secretFile, `${originalSecret}\n`, { mode: 0o600 });

    const { attached, status } = attachWithTerminalStatus(state, nodeIo, {
      argv: ["check", "--token-file", secretFile],
      secrets: { fileOptions: ["--token-file"] },
    });
    status.working(["check"]);
    expect(logFilesUnder(state)).toEqual([]);

    const capturedByHandler = readFileSync(secretFile, "utf8").trim();
    writeFileSync(secretFile, `${replacementSecret}\n`, { mode: 0o600 });
    attached.capability.record("handler-step", {
      contents: capturedByHandler,
    });

    const frozen = await attached.freeze(500);
    const files = logFilesUnder(state);
    expect(files).toHaveLength(1);
    const text = readFileSync(files[0] ?? "", "utf8");
    expect(text).not.toContain(originalSecret);
    expect(text).toContain("[REDACTED]");
    expect(fieldOf(frozen, "status")).toBe("available");
    expect(fieldOf(frozen, "sinkFailure")).toBeNull();
    expect(fieldOf(frozen, "droppedRecords")).toBe(0);
    expect(fieldOf(frozen, "closed")).toBe(true);
  });

  test("crashing while another process holds the allocation lock fails synchronous allocation with capacity and discards held status reports", async () => {
    const state = folder("ack-323-crash-lock-held-");
    const directory = locate({ XDG_STATE_HOME: state }, "dxs");
    if (!directory) throw new Error("expected diagnostics directory");
    const place = prepare(directory);
    if (!place) throw new Error("expected prepared diagnostics directory");
    const lock = join(place.directory, ".allocation-lock");
    mkdirSync(lock, { mode: 0o700 });
    writeFileSync(join(lock, "holder"), "");

    const { attached, status } = attachWithTerminalStatus(state, nodeIo);
    try {
      status.working(["check"]);
      status.report({ id: [], raw: [], value: "working", message: "before" });
      attached.killNow();

      expect(logFilesUnder(state)).toEqual([]);
      const frozen = await attached.freeze(500);
      expect(fieldOf(frozen, "status")).toBe("available");
      expect(fieldOf(frozen, "file")).toBeNull();
      expect(fieldOf(frozen, "sinkFailure")).toBe("capacity");
      expect(fieldOf(frozen, "droppedRecords")).toBe(2);
      expect(fieldOf(frozen, "unflushedRecords")).toBe(0);
      expect(fieldOf(frozen, "closed")).toBe(false);
    } finally {
      rmSync(lock, { recursive: true, force: true });
    }
  });
});
