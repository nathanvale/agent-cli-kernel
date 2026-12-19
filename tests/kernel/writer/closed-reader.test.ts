import { describe, expect, test } from "bun:test";
import { runProcessOn } from "../../../kernel/src/kernel/lifecycle.ts";
import { classifyWriteError } from "../../../kernel/src/kernel/process-host.ts";
import type {
  ProcessHost,
  ProcessStream,
  WriteResult,
} from "../../../kernel/src/kernel/process-types.ts";
import { spawnBounded } from "../kernel-repair/swarm-process.ts";
import { recordingHost } from "../lifecycle/recording-host.ts";
import { closedReaderContract } from "./fixtures/closed-reader-cli.ts";

const cliEntry = new URL("fixtures/closed-reader-cli.ts", import.meta.url)
  .pathname;
const probeEntry = new URL("fixtures/epipe-probe-cli.ts", import.meta.url)
  .pathname;

const overPipeBytes = 524_288;
const closeAfterBytes = 100;
const decoder = new TextDecoder();

function runCliClosedStdout(
  argv: readonly string[],
  closeAt = closeAfterBytes,
) {
  return spawnBounded([process.execPath, cliEntry, ...argv], {
    closeStdoutAfterBytes: closeAt,
  });
}

function runCliClosedMerged(
  argv: readonly string[],
  closeAt = closeAfterBytes,
) {
  return spawnBounded(
    ["sh", "-c", 'exec "$0" "$@" 2>&1', process.execPath, cliEntry, ...argv],
    { closeStdoutAfterBytes: closeAt },
  );
}

function mulberry32(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

function hostWithWrite(
  write: (stream: ProcessStream, bytes: Uint8Array) => Promise<WriteResult>,
) {
  const recorder = recordingHost();
  const host: ProcessHost = {
    ...recorder.host,
    write,
  };
  return { recorder, host };
}

describe("closed reader", () => {
  test("a success whose stdout reader closes early exits 0 with empty stderr in plain mode", async () => {
    const ran = await runCliClosedStdout([
      "big",
      "--bytes",
      String(overPipeBytes),
    ]);
    expect(ran.signal).toBeUndefined();
    expect(ran.stdout.length).toBe(closeAfterBytes);
    expect(ran.exit).toBe(0);
    expect(ran.stderr).toBe("");
  });

  test("a success whose stdout reader closes early exits 0 with empty stderr in json mode", async () => {
    const ran = await runCliClosedStdout([
      "big",
      "--bytes",
      String(overPipeBytes),
      "--json",
    ]);
    expect(ran.signal).toBeUndefined();
    expect(ran.stdout.length).toBe(closeAfterBytes);
    expect(ran.exit).toBe(0);
    expect(ran.stderr).toBe("");
  });

  test("a refusal whose stdout reader closes early keeps its exit code with empty stderr in json mode", async () => {
    const ran = await runCliClosedStdout([
      "refuse",
      "--station",
      "domain",
      "--bytes",
      String(overPipeBytes),
      "--json",
    ]);
    expect(ran.signal).toBeUndefined();
    expect(ran.stdout.length).toBe(closeAfterBytes);
    expect(ran.exit).toBe(3);
    expect(ran.stderr).toBe("");
  });

  test("a success with merged stderr whose reader closes early exits 0 in plain mode", async () => {
    const ran = await runCliClosedMerged([
      "big",
      "--bytes",
      String(overPipeBytes),
    ]);
    expect(ran.signal).toBeUndefined();
    expect(ran.stdout.length).toBe(closeAfterBytes);
    expect(ran.stdout.startsWith("Payload returned.\n")).toBe(true);
    expect(ran.stdout).not.toContain("failed to write");
    expect(ran.exit).toBe(0);
  });

  test("a success with merged stderr whose reader closes early exits 0 in json mode", async () => {
    const ran = await runCliClosedMerged([
      "big",
      "--bytes",
      String(overPipeBytes),
      "--json",
    ]);
    expect(ran.signal).toBeUndefined();
    expect(ran.stdout.length).toBe(closeAfterBytes);
    expect(ran.stdout.startsWith('{"contractVersion":')).toBe(true);
    expect(ran.stdout).not.toContain("failed to write");
    expect(ran.exit).toBe(0);
  });

  test("a refusal with merged stderr whose reader closes early keeps its exit code in plain mode", async () => {
    const ran = await runCliClosedMerged(
      ["refuse", "--station", "domain", "--bytes", String(overPipeBytes)],
      0,
    );
    expect(ran.signal).toBeUndefined();
    expect(ran.stdout).toBe("");
    expect(ran.exit).toBe(3);
  });

  test("a refusal with merged stderr whose reader closes early keeps its exit code in json mode", async () => {
    const ran = await runCliClosedMerged([
      "refuse",
      "--station",
      "domain",
      "--bytes",
      String(overPipeBytes),
      "--json",
    ]);
    expect(ran.signal).toBeUndefined();
    expect(ran.stdout.length).toBe(closeAfterBytes);
    expect(ran.stdout.startsWith('{"contractVersion":')).toBe(true);
    expect(ran.stdout).not.toContain("failed to write");
    expect(ran.exit).toBe(3);
  });

  test("pinned Bun write callback reports error.code === EPIPE when the reader closes", async () => {
    const ran = await spawnBounded([process.execPath, probeEntry], {
      closeStdoutAfterBytes: closeAfterBytes,
    });
    expect(ran.signal).toBeUndefined();
    expect(ran.stdout.length).toBe(closeAfterBytes);
    expect(ran.exit).toBe(0);
    expect(JSON.parse(ran.stderr.trim())).toEqual({ code: "EPIPE" });
  });

  test("a closed reader writes nothing more after the first reader-closed result", async () => {
    const calls: ProcessStream[] = [];
    const { recorder, host } = hostWithWrite((stream) => {
      calls.push(stream);
      return Promise.resolve({ kind: "reader-closed" });
    });
    const code = await runProcessOn(
      closedReaderContract,
      {},
      () => host,
    )(["big", "--bytes", "16"]);
    expect(code).toBe(0);
    expect(recorder.exits).toEqual([0]);
    expect(calls).toEqual(["stdout"]);
  });

  test("a non-EPIPE write failure exits 1 with exactly one stderr line naming stream and code", async () => {
    for (const argv of [
      ["big", "--bytes", "16"],
      ["big", "--bytes", "16", "--json"],
    ] as const) {
      const stderrLines: string[] = [];
      const { recorder, host } = hostWithWrite((stream, bytes) => {
        if (stream === "stdout")
          return Promise.resolve({ kind: "failed", stream, code: "ENOSPC" });
        stderrLines.push(decoder.decode(bytes));
        return Promise.resolve({ kind: "written" });
      });
      const code = await runProcessOn(
        closedReaderContract,
        {},
        () => host,
      )([...argv]);
      expect(code).toBe(1);
      expect(recorder.exits).toEqual([1]);
      expect(stderrLines).toEqual(["cr: failed to write stdout (ENOSPC)\n"]);
    }
  });

  test("a non-EPIPE failure on stderr exits 1 with one stderr line when the report write succeeds", async () => {
    let attempts = 0;
    const stderrLines: string[] = [];
    const { recorder, host } = hostWithWrite((stream, bytes) => {
      attempts += 1;
      if (attempts === 1)
        return Promise.resolve({ kind: "failed", stream, code: "ENOSPC" });
      stderrLines.push(decoder.decode(bytes));
      return Promise.resolve({ kind: "written" });
    });
    const code = await runProcessOn(
      closedReaderContract,
      {},
      () => host,
    )(["refuse", "--station", "domain", "--bytes", "16"]);
    expect(code).toBe(1);
    expect(recorder.exits).toEqual([1]);
    expect(stderrLines).toEqual(["cr: failed to write stderr (ENOSPC)\n"]);
  });

  test("when the write-failure stderr line also fails, the run exits 1 silently", async () => {
    const attempted: ProcessStream[] = [];
    const { recorder, host } = hostWithWrite((stream) => {
      attempted.push(stream);
      return Promise.resolve({
        kind: "failed",
        stream,
        code: stream === "stdout" ? "ENOSPC" : "EIO",
      });
    });
    const code = await runProcessOn(
      closedReaderContract,
      {},
      () => host,
    )(["big", "--bytes", "16", "--json"]);
    expect(code).toBe(1);
    expect(recorder.exits).toEqual([1]);
    expect(attempted).toEqual(["stdout", "stderr"]);
    expect(recorder.writes).toEqual([]);
  });

  test("write error classification reads error.code only, never error.message", () => {
    class CodedError extends Error {
      readonly code: string;
      constructor(message: string, code: string) {
        super(message);
        this.code = code;
      }
    }

    const nonEpipeWithEpipeMessage = new CodedError(
      "EPIPE: broken pipe, write",
      "EIO",
    );
    expect(classifyWriteError("stdout", nonEpipeWithEpipeMessage)).toEqual({
      kind: "failed",
      stream: "stdout",
      code: "EIO",
    });

    const epipeWithPlainMessage = new CodedError("write failed", "EPIPE");
    expect(classifyWriteError("stdout", epipeWithPlainMessage)).toEqual({
      kind: "reader-closed",
    });

    const codelessWithEpipeMessage = new Error("EPIPE: broken pipe");
    expect(classifyWriteError("stderr", codelessWithEpipeMessage)).toEqual({
      kind: "failed",
      stream: "stderr",
      code: "UNKNOWN",
    });
  });

  test("property: random outcomes, sizes around the pipe buffer, and close points always keep the result exit code with empty stderr", async () => {
    const next = mulberry32(0x0327c0de);
    const cases = [
      { kind: "success", expectedExit: 0 },
      { kind: "usage", expectedExit: 2 },
      { kind: "domain", expectedExit: 3 },
      { kind: "schema", expectedExit: 4 },
      { kind: "transient", expectedExit: 75 },
    ] as const;

    for (let trial = 0; trial < 12; trial++) {
      const picked = cases[Math.floor(next() * cases.length)] ?? cases[0];
      const jsonMode = next() < 0.5;
      const payloadBytes = 32_768 + Math.floor(next() * 491_520);
      const closeAt = Math.floor(next() * 131_072);
      const argv =
        picked.kind === "success"
          ? [
              "big",
              "--bytes",
              String(payloadBytes),
              ...(jsonMode ? ["--json"] : []),
            ]
          : [
              "refuse",
              "--station",
              picked.kind,
              "--bytes",
              String(payloadBytes),
              ...(jsonMode ? ["--json"] : []),
            ];
      const ran =
        picked.kind !== "success" && !jsonMode
          ? await runCliClosedMerged(argv, closeAt)
          : await runCliClosedStdout(argv, closeAt);
      expect(ran.signal).toBeUndefined();
      expect(ran.exit).toBe(picked.expectedExit);
      expect(ran.stderr).toBe("");
    }
  }, 30_000);
});
