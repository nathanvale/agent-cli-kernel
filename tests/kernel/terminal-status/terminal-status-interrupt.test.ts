import { describe, expect, jest, spyOn, test } from "bun:test";
import type { Mock } from "bun:test";
import { runProcessOn } from "../../../kernel/src/kernel/lifecycle.ts";
import type {
  ProcessHost,
  StopSignal,
  WriteResult,
} from "../../../kernel/src/kernel/process-types.ts";
import { terminalStatusOf } from "../../../kernel/src/kernel/terminal-status.ts";
import type { TerminalStatusRun } from "../../../kernel/src/kernel/terminal-status.ts";
import { exactStopBound } from "../lifecycle/oracle.ts";
import {
  advance,
  aborted,
  deferred,
  recordingHost,
  turns,
  until,
} from "../lifecycle/recording-host.ts";
import { statusReportsIn } from "./status-reports.ts";
import { holdingContract } from "./terminal-status-contract.ts";

function stderrReports(recorder: ReturnType<typeof recordingHost>) {
  return statusReportsIn(
    recorder.writes
      .filter((write) => write.stream === "stderr")
      .map((write) => write.text)
      .join(""),
  );
}

const root = { app: "rc", title: "hold" };

describe("an interrupted run ends on idle", () => {
  test.each([
    ["SIGINT", 130],
    ["SIGTERM", 143],
  ] as const)(
    "%s while the handler runs clears the open status span, reports idle on the root status record, and a later handler report sends nothing",
    async (signal: StopSignal, code) => {
      const recorder = recordingHost();
      const host: ProcessHost = { ...recorder.host, stderrIsTerminal: true };
      const entered = deferred();
      void runProcessOn(
        holdingContract(async ({ signal: abort }) => {
          const status = terminalStatusOf(abort);
          status?.report({ id: ["upload"], raw: ["upload"], value: "working" });
          status?.report({
            id: ["upload", "part"],
            raw: ["upload", "part"],
            value: "working",
          });
          status?.report({ id: ["verify"], raw: ["verify"], value: "working" });
          status?.report({ id: ["verify"], raw: ["verify"], value: "clear" });
          entered.resolve();
          await aborted(abort);
          status?.report({ id: ["late"], raw: ["late"], value: "working" });
        }),
        {},
        () => host,
      )(["hold"]);
      await entered.promise;
      await until(() => stderrReports(recorder).length === 5);
      recorder.signal(signal);
      expect(await until(() => recorder.exits.length > 0)).toBe(true);
      expect(recorder.exits).toEqual([code]);
      expect(stderrReports(recorder)).toEqual([
        { state: "working", ...root },
        { state: "working", id: "upload", app: "rc" },
        { state: "working", id: "upload/part", app: "rc" },
        { state: "working", id: "verify", app: "rc" },
        { state: "clear", id: "verify", app: "rc" },
        { state: "clear", id: "upload", app: "rc" },
        { state: "idle", ...root },
      ]);
    },
  );

  test("a signal after the final status report is decided but before it is written sends idle in its place", async () => {
    const recorder = recordingHost();
    let envelopeStarted = false;
    const host: ProcessHost = {
      ...recorder.host,
      stderrIsTerminal: true,
      write(stream, bytes) {
        const text = new TextDecoder().decode(bytes);
        if (text.includes("]7501;")) return recorder.host.write(stream, bytes);
        envelopeStarted = true;
        return new Promise<WriteResult>(() => undefined);
      },
    };
    void runProcessOn(
      holdingContract(() => Promise.resolve()),
      {},
      () => host,
    )(["hold"]);
    expect(await until(() => envelopeStarted)).toBe(true);
    recorder.signal("SIGINT");
    expect(await until(() => recorder.exits.length > 0)).toBe(true);
    expect(recorder.exits).toEqual([130]);
    expect(stderrReports(recorder)).toEqual([
      { state: "working", ...root },
      { state: "idle", ...root },
    ]);
  });

  test("a status report still queued behind a slow write when the signal arrives is never written after idle", async () => {
    const recorder = recordingHost();
    const slow = deferred();
    const host: ProcessHost = {
      ...recorder.host,
      stderrIsTerminal: true,
      async write(stream, bytes) {
        const text = new TextDecoder().decode(bytes);
        const written = await recorder.host.write(stream, bytes);
        if (text.includes("state=working:app")) await slow.promise;
        return written;
      },
    };
    const entered = deferred();
    void runProcessOn(
      holdingContract(async ({ signal: abort }) => {
        terminalStatusOf(abort)?.report({
          id: ["upload"],
          raw: ["upload"],
          value: "working",
        });
        entered.resolve();
        await aborted(abort);
      }),
      {},
      () => host,
    )(["hold"]);
    await entered.promise;
    recorder.signal("SIGINT");
    expect(await until(() => recorder.exits.length > 0)).toBe(true);
    slow.resolve();
    await turns();
    expect(stderrReports(recorder)).toEqual([
      { state: "working", ...root },
      { state: "clear", id: "upload", app: "rc" },
      { state: "idle", ...root },
    ]);
  });

  test("a status span clear still queued behind a slow write when the signal arrives is sent by the interrupt before idle", async () => {
    const recorder = recordingHost();
    const slow = deferred();
    const host: ProcessHost = {
      ...recorder.host,
      stderrIsTerminal: true,
      async write(stream, bytes) {
        const text = new TextDecoder().decode(bytes);
        const written = await recorder.host.write(stream, bytes);
        if (text.includes("state=working:id=upload")) await slow.promise;
        return written;
      },
    };
    const entered = deferred();
    void runProcessOn(
      holdingContract(async ({ signal: abort }) => {
        const status = terminalStatusOf(abort);
        status?.report({ id: ["upload"], raw: ["upload"], value: "working" });
        status?.report({ id: ["upload"], raw: ["upload"], value: "clear" });
        entered.resolve();
        await aborted(abort);
      }),
      {},
      () => host,
    )(["hold"]);
    await entered.promise;
    expect(await until(() => stderrReports(recorder).length === 2)).toBe(true);
    recorder.signal("SIGINT");
    expect(await until(() => recorder.exits.length > 0)).toBe(true);
    slow.resolve();
    await turns();
    expect(stderrReports(recorder)).toEqual([
      { state: "working", ...root },
      { state: "working", id: "upload", app: "rc" },
      { state: "clear", id: "upload", app: "rc" },
      { state: "idle", ...root },
    ]);
  });

  test("a final status report decided and queued behind a slow write when the signal arrives is replaced by idle", async () => {
    const recorder = recordingHost();
    const slow = deferred();
    const host: ProcessHost = {
      ...recorder.host,
      stderrIsTerminal: true,
      async write(stream, bytes) {
        const text = new TextDecoder().decode(bytes);
        const written = await recorder.host.write(stream, bytes);
        if (text.includes("state=working:app")) await slow.promise;
        return written;
      },
    };
    let finishing: Mock<TerminalStatusRun["finish"]> | undefined;
    void runProcessOn(
      holdingContract(({ signal }) => {
        const status = terminalStatusOf(signal);
        if (status) finishing = spyOn(status, "finish");
      }),
      {},
      () => host,
    )(["hold"]);
    expect(await until(() => finishing?.mock.calls.length === 1)).toBe(true);
    expect(
      recorder.writes.some((write) => write.text.includes("Released.")),
    ).toBe(true);
    recorder.signal("SIGINT");
    expect(await until(() => recorder.exits.length > 0)).toBe(true);
    slow.resolve();
    await turns();
    expect(recorder.exits).toEqual([130]);
    expect(stderrReports(recorder)).toEqual([
      { state: "working", ...root },
      { state: "idle", ...root },
    ]);
  });

  test("an idle status write that never resolves still lets the run exit 450 ms after the signal", async () => {
    const recorder = recordingHost();
    let idleStarted = false;
    const host: ProcessHost = {
      ...recorder.host,
      stderrIsTerminal: true,
      write(stream, bytes) {
        const text = new TextDecoder().decode(bytes);
        if (!text.includes("state=idle"))
          return recorder.host.write(stream, bytes);
        idleStarted = true;
        return new Promise<WriteResult>(() => undefined);
      },
    };
    const entered = deferred();
    jest.useFakeTimers();
    try {
      void runProcessOn(
        holdingContract(async ({ signal: abort }) => {
          entered.resolve();
          await aborted(abort);
        }),
        {},
        () => host,
      )(["hold"]);
      await entered.promise;
      recorder.signal("SIGINT");
      expect(await until(() => idleStarted)).toBe(true);
      await advance(exactStopBound - 1);
      expect(recorder.exits).toEqual([]);
      await advance(1);
      expect(recorder.exits).toEqual([130]);
    } finally {
      jest.useRealTimers();
    }
  });
});
