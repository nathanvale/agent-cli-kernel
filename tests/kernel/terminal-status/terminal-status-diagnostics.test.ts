import { describe, expect, test } from "bun:test";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { command, contractFor } from "../../../kernel/src/kernel/index.ts";
import { runProcessOn } from "../../../kernel/src/kernel/lifecycle.ts";
import type { ProcessHost } from "../../../kernel/src/kernel/process-types.ts";
import { diagnosticsAddon } from "../../../kernel/src/addons/diagnostics/index.ts";
import { ownedFolders } from "../../support/fixture-files.ts";
import { runInPty } from "../../support/process.ts";
import { emptyInput, unchanged } from "../kernel-repair/shapes.ts";
import { recordingHost } from "../lifecycle/recording-host.ts";
import { statusReportsIn } from "./status-reports.ts";
import type { ParsedStatusReport } from "./status-reports.ts";
import { terminalStatus } from "agent-cli-kernel/terminal-status";

const folder = ownedFolders();
const secret = "hunter2-token";
const ptyCli = join(
  import.meta.dir,
  "fixtures/terminal-status-diagnostics-cli.ts",
);
function stripOsc7501(output: string): string {
  const opening = "\u001b]7501;";
  const terminator = "\u001b\\";
  let result = "";
  let cursor = 0;
  for (;;) {
    const start = output.indexOf(opening, cursor);
    if (start === -1) return `${result}${output.slice(cursor)}`;
    result += output.slice(cursor, start);
    const end = output.indexOf(terminator, start + opening.length);
    if (end === -1) return result;
    cursor = end + terminator.length;
  }
}

function plainPtyLines(output: string): readonly string[] {
  return stripOsc7501(output)
    .replaceAll("\r\n", "\n")
    .split("\n")
    .filter((line) => line !== "");
}

type BuildWork = (context: { readonly signal: AbortSignal }) => void;

type CrashRecord = {
  readonly seq: number;
  readonly event: string;
};

function ownField(value: unknown, key: string): unknown {
  return typeof value === "object" &&
    value !== null &&
    Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

function parseCrashRecords(
  entries: readonly unknown[],
): readonly CrashRecord[] {
  return entries.map((entry) => ({
    seq: Number(ownField(entry, "seq")),
    event: String(ownField(entry, "event")),
  }));
}

const expectedCrashRecords: readonly CrashRecord[] = [
  { seq: 1, event: "status-report" },
  { seq: 2, event: "status-report" },
  { seq: 3, event: "handler-step" },
  { seq: 4, event: "status-report" },
];

function expectCrashRecordsWithinBound(actual: readonly CrashRecord[]): void {
  expect(actual.length).toBeGreaterThanOrEqual(expectedCrashRecords.length - 1);
  expect(actual.length).toBeLessThanOrEqual(expectedCrashRecords.length);
  const seqs = actual.map((record) => record.seq);
  expect(new Set(seqs).size).toBe(actual.length);
  let cursor = -1;
  for (const record of actual) {
    const match = expectedCrashRecords.findIndex(
      (candidate) =>
        candidate.seq === record.seq && candidate.event === record.event,
    );
    expect(match).toBeGreaterThan(cursor);
    cursor = match;
  }
  expect(actual.some((record) => record.event === "handler-step")).toBe(true);
}

function reportBuild(context: { readonly signal: AbortSignal }): void {
  const status = terminalStatus(context);
  status.working({ message: `Using ${secret}.`, progress: 50 });
  status.span("upload").working({ message: "Uploading." });
  status.blocked({ kind: "auth" });
}

function recordingContract(work: BuildWork) {
  const build = command({
    identity: "dxs.build",
    route: ["build"],
    summary: "Build while reporting terminal status.",
    input: emptyInput,
    capabilities: { diagnostics: true },
    run: (_input, context) => {
      context.diagnostics.record("build", { step: 1 });
      work(context);
      return context.result(
        { commandIdentity: "dxs.build", causeCode: "SUCCESS_UNCHANGED" },
        { message: "Built.", data: null, effects: unchanged },
      );
    },
  });
  return contractFor({
    cli: "dxs",
    commands: [build],
    installedAddons: ["diagnostics"],
  });
}

function recordedStatusReports(state: string): unknown[] {
  const dir = join(state, "my-agent-dojo", "dxs", "diagnostics");
  const files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  expect(files.length).toBe(1);
  return readFileSync(join(dir, files[0] ?? ""), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line))
    .filter((line) => Reflect.get(Object(line), "event") === "status-report")
    .map((line): unknown => Reflect.get(Object(line), "facts"));
}

async function diagnosedRun(
  stderrIsTerminal: boolean,
  options: { readonly work?: BuildWork; readonly secret?: string } = {},
) {
  const state = folder("terminal-status-diagnostics-");
  const recorder = recordingHost();
  const host: ProcessHost = { ...recorder.host, stderrIsTerminal };
  const code = await runProcessOn(
    recordingContract(options.work ?? reportBuild),
    {
      addons: {
        diagnostics: diagnosticsAddon({
          cli: "dxs",
          environment: { XDG_STATE_HOME: state },
        }),
      },
      publicRedaction: {
        environment: { DXS_TOKEN: options.secret ?? secret },
        secrets: { environment: ["DXS_TOKEN"] },
      },
    },
    () => host,
  )(["build"]);
  const sent: readonly ParsedStatusReport[] = statusReportsIn(
    recorder.writes
      .filter((write) => write.stream === "stderr")
      .map((write) => write.text)
      .join(""),
  );
  return { code, state, sent };
}

describe("the diagnostics add-on keeps each status report as a diagnostic record", () => {
  test("every status report sent, the final done included, is a diagnostic record after redaction", async () => {
    const run = await diagnosedRun(true);
    expect(run.code).toBe(0);
    const root = { app: "dxs", title: "build" };
    expect(run.sent).toEqual([
      { state: "working", ...root },
      {
        state: "working",
        progress: "50",
        ...root,
        msg: "Using [REDACTED].",
      },
      { state: "working", id: "upload", app: "dxs", msg: "Uploading." },
      { state: "blocked", kind: "auth", ...root },
      { state: "clear", id: "upload", app: "dxs" },
      { state: "done", ...root },
    ]);
    expect(recordedStatusReports(run.state)).toEqual([...run.sent]);
  });

  test("nothing is recorded when stderr is not a terminal", async () => {
    const run = await diagnosedRun(false);
    expect(run.code).toBe(0);
    expect(run.sent).toEqual([]);
    expect(recordedStatusReports(run.state)).toEqual([]);
  });

  test("a declared secret only in a joined status span id is in no status report and no diagnostic record", async () => {
    const run = await diagnosedRun(true, {
      secret: "alpha/beta",
      work: (context) => {
        const span = terminalStatus(context).span("alpha").span("beta");
        span.working();
        span.clear();
      },
    });
    expect(run.code).toBe(0);
    const root = { app: "dxs", title: "build" };
    expect(run.sent).toEqual([
      { state: "working", ...root },
      { state: "done", ...root },
    ]);
    expect(recordedStatusReports(run.state)).toEqual([...run.sent]);
  });

  test("a terminal run whose handler records nothing and succeeds opens no log file and prints no Diagnostics line", async () => {
    const state = folder("ack-323-quiet-");
    const run = await runInPty([process.execPath, ptyCli, "quiet"], {
      env: { XDG_STATE_HOME: state, NO_OSC_STATUS: "" },
    });
    expect(run.exitCode).toBe(0);
    expect(statusReportsIn(run.output).length).toBeGreaterThanOrEqual(2);
    expect(plainPtyLines(run.output)).toEqual(["Quiet."]);
    expect(existsSync(join(state, "my-agent-dojo"))).toBe(false);
    expect(readdirSync(state)).toEqual([]);
  }, 20_000);

  test("a terminal run whose handler records nothing and refuses prints Diagnostics: no log file and opens no log file", async () => {
    const state = folder("ack-323-refuse-");
    const run = await runInPty([process.execPath, ptyCli, "refuse"], {
      env: { XDG_STATE_HOME: state, NO_OSC_STATUS: "" },
    });
    expect(run.exitCode).not.toBe(0);
    expect(statusReportsIn(run.output).length).toBeGreaterThanOrEqual(2);
    const lines = plainPtyLines(run.output);
    expect(lines).toContain("Diagnostics: no log file");
    expect(
      lines.some(
        (line) => line.startsWith("Diagnostics: ") && line.endsWith(".jsonl"),
      ),
    ).toBe(false);
    expect(existsSync(join(state, "my-agent-dojo"))).toBe(false);
    expect(readdirSync(state)).toEqual([]);
  }, 20_000);

  test("a terminal run whose handler records once writes held status reports ahead of the handler record in order", async () => {
    const state = folder("ack-323-record-");
    const run = await runInPty([process.execPath, ptyCli, "record"], {
      env: { XDG_STATE_HOME: state, NO_OSC_STATUS: "" },
    });
    expect(run.exitCode).toBe(0);
    const dir = join(state, "my-agent-dojo", "dxs", "diagnostics");
    const files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
    expect(files.length).toBe(1);
    const logPath = join(dir, files[0] ?? "");
    const lines = plainPtyLines(run.output);
    expect(lines).toContain(`Diagnostics: ${logPath}`);
    const entries: unknown[] = readFileSync(logPath, "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line));
    const events = entries.map((entry): unknown =>
      Reflect.get(Object(entry), "event"),
    );
    const seqs = entries.map((entry) =>
      Number(Reflect.get(Object(entry), "seq")),
    );
    const times = entries.map((entry) =>
      Date.parse(String(Reflect.get(Object(entry), "time"))),
    );
    expect(events).toEqual([
      "status-report",
      "status-report",
      "handler-step",
      "status-report",
      "status-report",
    ]);
    expect(seqs).toEqual([1, 2, 3, 4, 5]);
    for (let index = 1; index < times.length; index += 1) {
      const previous = times[index - 1] ?? 0;
      const current = times[index] ?? 0;
      expect(current).toBeGreaterThanOrEqual(previous);
    }
  }, 20_000);

  test("a terminal run that crashes with no handler record writes held status reports ahead of the emergency record", async () => {
    const state = folder("ack-323-crash-quiet-");
    const ledger = join(state, "emergency.json");
    const run = await runInPty([process.execPath, ptyCli, "crash-quiet"], {
      env: {
        XDG_STATE_HOME: state,
        NO_OSC_STATUS: "",
        DXS_EMERGENCY_LEDGER: ledger,
      },
    });
    expect(run.exitCode).toBe(1);
    expect(existsSync(ledger)).toBe(true);
    const snapshot: unknown = JSON.parse(readFileSync(ledger, "utf8"));
    expect(Reflect.get(Object(snapshot), "events")).toEqual([
      "status-report",
      "status-report",
    ]);
    const dir = join(state, "my-agent-dojo", "dxs", "diagnostics");
    const files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const entries: unknown[] = readFileSync(join(dir, files[0] ?? ""), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line));
    expect(
      entries.map((entry): unknown => Reflect.get(Object(entry), "event")),
    ).toEqual(["status-report", "status-report"]);
    expect(
      entries.map((entry) => Number(Reflect.get(Object(entry), "seq"))),
    ).toEqual([1, 2]);
  }, 20_000);

  test("a terminal run that crashes after a handler record writes held status reports and the handler record ahead of the emergency record, losing at most one in-flight record", async () => {
    const state = folder("ack-323-crash-record-");
    const ledger = join(state, "emergency.json");
    const run = await runInPty([process.execPath, ptyCli, "crash-record"], {
      env: {
        XDG_STATE_HOME: state,
        NO_OSC_STATUS: "",
        DXS_EMERGENCY_LEDGER: ledger,
      },
    });
    expect(run.exitCode).toBe(1);
    expect(existsSync(ledger)).toBe(true);
    const snapshot: unknown = JSON.parse(readFileSync(ledger, "utf8"));
    expect(ownField(snapshot, "phase")).toBe("handler-entered");
    const snapshotRecords = ownField(snapshot, "records");
    if (!Array.isArray(snapshotRecords))
      throw new Error("expected emergency snapshot records array");
    const emergencyRecords = parseCrashRecords(snapshotRecords);
    expectCrashRecordsWithinBound(emergencyRecords);
    const dir = join(state, "my-agent-dojo", "dxs", "diagnostics");
    const files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
    expect(files).toHaveLength(1);
    const entries: unknown[] = readFileSync(join(dir, files[0] ?? ""), "utf8")
      .split("\n")
      .filter((line) => line !== "")
      .map((line): unknown => JSON.parse(line));
    const fileRecords = parseCrashRecords(entries);
    expect(fileRecords.slice(0, emergencyRecords.length)).toEqual([
      ...emergencyRecords,
    ]);
    expect(fileRecords.length).toBeLessThanOrEqual(expectedCrashRecords.length);
    expect(new Set(fileRecords.map((record) => record.seq)).size).toBe(
      fileRecords.length,
    );
    for (const record of fileRecords) {
      expect(
        expectedCrashRecords.some(
          (candidate) =>
            candidate.seq === record.seq && candidate.event === record.event,
        ),
      ).toBe(true);
    }
  }, 20_000);
});
