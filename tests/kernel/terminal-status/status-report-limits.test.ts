import { describe, expect, test } from "bun:test";
import {
  openTerminalStatus,
  terminalStatusOf,
} from "../../../kernel/src/kernel/terminal-status.ts";
import type { StatusGate } from "../../../kernel/src/kernel/terminal-status.ts";
import { seeded, statusReportsIn } from "./status-reports.ts";
import type { ParsedStatusReport } from "./status-reports.ts";

const openGate: StatusGate = {
  entry: "process",
  stderrIsTerminal: true,
  machineOutput: false,
  stdio: "envelope",
  optOut: undefined,
};
const decoder = new TextDecoder();
const encoder = new TextEncoder();

function reporting(cli = "tally") {
  const controller = new AbortController();
  const written: string[] = [];
  openTerminalStatus({
    signal: controller.signal,
    gate: openGate,
    cli,
    secrets: () => [],
    write: (bytes) => {
      written.push(decoder.decode(bytes));
      return Promise.resolve(true);
    },
  });
  const status = terminalStatusOf(controller.signal);
  if (status === undefined)
    throw new Error("An open gate registered no terminal status run.");
  return {
    status,
    written,
    async reports(): Promise<readonly ParsedStatusReport[]> {
      await new Promise((done) => setImmediate(done));
      return statusReportsIn(written.join(""));
    },
  };
}

async function spanIds(
  ids: readonly (readonly string[])[],
): Promise<readonly (string | undefined)[]> {
  const run = reporting();
  run.status.working(["site", "build"]);
  for (const id of ids) run.status.spanReport({ id, value: "working" });
  const reports = await run.reports();
  return reports.slice(1).map((report) => report.id);
}

describe("an id keeps to revision 0.4 limits at each byte edge", () => {
  test("an id segment of 32 bytes is kept and one of 33 bytes is dropped", async () => {
    expect(await spanIds([["a".repeat(32)], ["b".repeat(33)]])).toEqual([
      "a".repeat(32),
    ]);
  });

  test("an id of 8 segments is kept and one of 9 segments is dropped", async () => {
    const eight = ["s1", "s2", "s3", "s4", "s5", "s6", "s7", "s8"];
    expect(await spanIds([eight, [...eight, "s9"]])).toEqual([eight.join("/")]);
  });

  test("an id of 128 bytes is kept and one of 129 bytes is dropped", async () => {
    const full = ["a".repeat(32), "b".repeat(32), "c".repeat(32)];
    const kept = [...full, "d".repeat(29)];
    const over = [...full, "e".repeat(30)];
    expect(encoder.encode(kept.join("/")).byteLength).toBe(128);
    expect(await spanIds([kept, over])).toEqual([kept.join("/")]);
  });
});

async function finalMsg(message: string): Promise<string | undefined> {
  const run = reporting();
  run.status.working(["site", "build"]);
  await run.status.finish({ value: "error", message }, []);
  return (await run.reports()).at(-1)?.msg;
}

async function rootTitle(
  route: readonly string[],
): Promise<string | undefined> {
  const run = reporting();
  run.status.working(route);
  return (await run.reports()).at(0)?.title;
}

describe("msg and title keep to their decoded byte limits on a code point boundary", () => {
  test.each([
    ["2048 ASCII bytes kept whole", "m".repeat(2048), "m".repeat(2048)],
    ["2049 ASCII bytes cut to 2048", "m".repeat(2049), "m".repeat(2048)],
    [
      "an emoji ending at byte 2048 kept",
      `${"m".repeat(2044)}😀`,
      `${"m".repeat(2044)}😀`,
    ],
    [
      "an emoji crossing byte 2048 left out",
      `${"m".repeat(2045)}😀`,
      "m".repeat(2045),
    ],
    [
      "a CJK character crossing byte 2048 left out",
      `${"m".repeat(2047)}漢`,
      "m".repeat(2047),
    ],
  ])("msg: %s", async (_case, message, expected) => {
    expect(await finalMsg(message)).toBe(expected);
  });

  test.each([
    ["192 ASCII bytes kept whole", "t".repeat(192), "t".repeat(192)],
    ["193 ASCII bytes cut to 192", "t".repeat(193), "t".repeat(192)],
    [
      "64 CJK characters kept, the 65th left out",
      "漢".repeat(65),
      "漢".repeat(64),
    ],
    [
      "an emoji crossing byte 192 left out",
      `t${"😀".repeat(48)}`,
      `t${"😀".repeat(47)}`,
    ],
  ])("title: %s", async (_case, route, expected) => {
    expect(await rootTitle([route])).toBe(expected);
  });
});

describe("the 4096 byte status report limit", () => {
  test("the largest status reports the field limits allow stay within 4096 bytes", async () => {
    const run = reporting("a".repeat(32));
    run.status.working(["漢".repeat(200)]);
    run.status.spanReport({
      id: ["a".repeat(32), "b".repeat(32), "c".repeat(32), "d".repeat(29)],
      value: "working",
      message: "😀".repeat(1000),
    });
    await run.status.finish({ value: "error", message: "漢".repeat(1000) }, []);
    const reports = await run.reports();
    expect(reports.map((report) => report.state)).toEqual([
      "working",
      "working",
      "error",
    ]);
    const largest = Math.max(
      ...run.written.map((text) => encoder.encode(text).byteLength),
    );
    expect(largest).toBeGreaterThan(3000);
    expect(largest).toBeLessThanOrEqual(4096);
  });
});

const pieces = [
  "\n",
  "\t",
  "\u0000",
  "\u001b[31m",
  "\u0007",
  "\u007f",
  "\u0085",
  "\u009b",
  "😀",
  "👩‍💻",
  "漢字",
  "é",
  ":",
  "/",
  "word",
  "x".repeat(40),
  "-.+_",
];

function randomText(next: () => number, most: number): string {
  const count = Math.floor(next() * most);
  let text = "";
  for (let index = 0; index < count; index += 1)
    text += pieces[Math.floor(next() * pieces.length)] ?? "";
  return text;
}

function expectedField(text: string, limitBytes: number): string {
  let kept = "";
  let bytes = 0;
  for (const char of text) {
    const code = char.codePointAt(0) ?? 0;
    const shown = code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : char;
    const size = encoder.encode(shown).byteLength;
    if (bytes + size > limitBytes) break;
    bytes += size;
    kept += shown;
  }
  return kept;
}

function legalId(segments: readonly string[]): boolean {
  return (
    segments.length >= 1 &&
    segments.length <= 8 &&
    encoder.encode(segments.join("/")).byteLength <= 128 &&
    segments.every((segment) => /^[A-Za-z0-9_.+-]{1,32}$/.test(segment))
  );
}

describe("random field strings always encode within every limit", () => {
  test("300 seeded runs of controls, emoji, CJK and long runs keep every limit and never split a code point", async () => {
    const next = seeded(304);
    for (let run = 0; run < 300; run += 1) {
      const route = [`r${randomText(next, 60)}`];
      const message = `m${randomText(next, 400)}`;
      const segments = Array.from({ length: 1 + Math.floor(next() * 10) }, () =>
        randomText(next, 4),
      );
      const reporter = reporting();
      reporter.status.working(route);
      reporter.status.spanReport({ id: segments, value: "working", message });
      await reporter.status.finish({ value: "error", message }, []);
      const reports = await reporter.reports();
      const title = expectedField(route.join(" "), 192);
      const msg = expectedField(message, 2048);
      const span = legalId(segments)
        ? [{ state: "working", id: segments.join("/"), app: "tally", msg }]
        : [];
      expect({ run, reports }).toEqual({
        run,
        reports: [
          { state: "working", app: "tally", title },
          ...span,
          { state: "error", app: "tally", title, msg },
        ],
      });
    }
  }, 30_000);
});
