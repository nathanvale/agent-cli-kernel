import { describe, expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { command, contractFor } from "../../../kernel/src/kernel/index.ts";
import { runProcessOn } from "../../../kernel/src/kernel/lifecycle.ts";
import type { ProcessHost } from "../../../kernel/src/kernel/process-types.ts";
import { diagnosticsAddon } from "../../../kernel/src/addons/diagnostics/index.ts";
import { ownedFolders } from "../../support/fixture-files.ts";
import { emptyInput, unchanged } from "../kernel-repair/shapes.ts";
import { recordingHost } from "../lifecycle/recording-host.ts";
import { statusReportsIn } from "./status-reports.ts";
import type { ParsedStatusReport } from "./status-reports.ts";
import { terminalStatus } from "agent-cli-kernel/terminal-status";

const folder = ownedFolders();
const secret = "hunter2-token";

type BuildWork = (context: { readonly signal: AbortSignal }) => void;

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
});
