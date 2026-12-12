import { describe, expect, test } from "bun:test";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runProcessOn } from "../../../kernel/src/kernel/lifecycle.ts";
import type {
  ProcessHost,
  RunSetup,
} from "../../../kernel/src/kernel/process-types.ts";
import { ownedFolders } from "../../support/fixture-files.ts";
import { recordingHost } from "../lifecycle/recording-host.ts";
import { reporting, seeded, statusReportsIn } from "./status-reports.ts";
import type { ParsedStatusReport } from "./status-reports.ts";
import { holdingContract } from "./terminal-status-contract.ts";
import type { StatusWork } from "./terminal-status-contract.ts";
import { terminalStatus } from "agent-cli-kernel/terminal-status";

const folder = ownedFolders();
const root = { app: "rc", title: "hold" };
const secret = "hunter2-token";
const encoder = new TextEncoder();

function tokenSetup(): RunSetup {
  return {
    publicRedaction: {
      environment: { RC_TOKEN: secret },
      secrets: { environment: ["RC_TOKEN"], fileOptions: ["--token-file"] },
    },
  };
}

async function heldReports(
  work: StatusWork,
  options: {
    readonly argv?: readonly string[];
    readonly setup?: RunSetup;
    readonly code?: number;
  } = {},
): Promise<readonly ParsedStatusReport[]> {
  const recorder = recordingHost();
  const host: ProcessHost = { ...recorder.host, stderrIsTerminal: true };
  const code = await runProcessOn(
    holdingContract(work),
    options.setup ?? {},
    () => host,
  )(["hold", ...(options.argv ?? [])]);
  expect(code).toBe(options.code ?? 0);
  return statusReportsIn(
    recorder.writes
      .filter((write) => write.stream === "stderr")
      .map((write) => write.text)
      .join(""),
  );
}

describe("terminalStatus(context) reports through the run's status handle", () => {
  test("an auth wait reports blocked with kind auth on the root status record, with app and title", async () => {
    const reports = await heldReports((context) => {
      terminalStatus(context).blocked({ kind: "auth", message: "Sign in." });
    });
    expect(reports).toEqual([
      { state: "working", ...root },
      { state: "blocked", kind: "auth", ...root, msg: "Sign in." },
      { state: "done", ...root },
    ]);
  });

  test("progress -5, 150, 2.6 and NaN give 0, 100, 3 and no progress", async () => {
    const reports = await heldReports((context) => {
      const status = terminalStatus(context);
      for (const progress of [-5, 150, 2.6, Number.NaN])
        status.working({ message: "Copying.", progress });
    });
    expect(reports.slice(1, -1)).toEqual([
      { state: "working", progress: "0", ...root, msg: "Copying." },
      { state: "working", progress: "100", ...root, msg: "Copying." },
      { state: "working", progress: "3", ...root, msg: "Copying." },
      { state: "working", ...root, msg: "Copying." },
    ]);
  });

  test("a blocked kind outside question, auth and permission sends nothing", async () => {
    const reports = await heldReports((context) => {
      const status = terminalStatus(context);
      Reflect.apply(status.blocked, status, [{ kind: "done" }]);
      Reflect.apply(status.span("upload").blocked, status, [{ kind: "idle" }]);
    });
    expect(reports.map((report) => report.state)).toEqual(["working", "done"]);
  });

  test("the status handle offers only working, blocked, span and clear, so an author cannot send done, error or idle", async () => {
    const keys: string[][] = [];
    await heldReports((context) => {
      const status = terminalStatus(context);
      keys.push(Object.keys(status), Object.keys(status.span("upload")));
    });
    expect(keys).toEqual([
      ["working", "blocked", "span", "clear"],
      ["working", "blocked", "span", "clear"],
    ]);
  });

  test("a span clear removes only its own subtree, the root clear sends nothing, and no status report is a bare clear", async () => {
    const reports = await heldReports((context) => {
      const status = terminalStatus(context);
      const upload = status.span("upload");
      upload.working({ message: "Uploading." });
      upload.span("part").working();
      status.span("verify").blocked({ kind: "permission" });
      upload.clear();
      status.clear();
    });
    expect(reports).toEqual([
      { state: "working", ...root },
      { state: "working", id: "upload", app: "rc", msg: "Uploading." },
      { state: "working", id: "upload/part", app: "rc" },
      { state: "blocked", id: "verify", kind: "permission", app: "rc" },
      { state: "clear", id: "upload", app: "rc" },
      { state: "clear", id: "verify", app: "rc" },
      { state: "done", ...root },
    ]);
  });

  test("a run that ends with an open top-level status span clears it by id before done", async () => {
    const reports = await heldReports((context) => {
      terminalStatus(context).span("upload").span("part").working();
    });
    expect(reports).toEqual([
      { state: "working", ...root },
      { state: "working", id: "upload/part", app: "rc" },
      { state: "clear", id: "upload", app: "rc" },
      { state: "done", ...root },
    ]);
  });

  test("an illegal segment is mapped to _ and cut to 32 bytes", async () => {
    const reports = await heldReports((context) => {
      const status = terminalStatus(context);
      status.span("build step:1/ü😀").working();
      status.span("x".repeat(40)).working();
    });
    expect(reports.slice(1, 3)).toEqual([
      { state: "working", id: "build_step_1___", app: "rc" },
      { state: "working", id: "x".repeat(32), app: "rc" },
    ]);
  });

  test("span() reports at depth 8 and returns a status handle that does nothing past it", async () => {
    const run = reporting({ cli: "rc" });
    run.status.working(["hold"]);
    let handle = terminalStatus({ signal: run.signal });
    for (const segment of ["a", "b", "c", "d", "e", "f", "g", "h"])
      handle = handle.span(segment);
    const inert = terminalStatus({ signal: new AbortController().signal });
    expect(handle).not.toBe(inert);
    expect(handle.span("i")).toBe(inert);
    handle.working();
    expect((await run.reports()).at(-1)).toEqual({
      state: "working",
      id: "a/b/c/d/e/f/g/h",
      app: "rc",
    });
  });
});

describe("a status span segment holding a declared secret", () => {
  test.each([
    ["inside a legal segment", `deploy-${secret}`],
    ["longer than 32 bytes", `${secret}-${"x".repeat(40)}`],
    ["with illegal characters around it", `a:${secret}/b c`],
  ])(
    "%s drops the status report and shows no prefix of the secret",
    async (_case, segment) => {
      const reports = await heldReports(
        (context) => {
          const span = terminalStatus(context).span(segment);
          span.working({ message: "Deploying." });
          span.span("child").working();
          span.clear();
        },
        { setup: tokenSetup() },
      );
      expect(reports).toEqual([
        { state: "working", ...root },
        { state: "done", ...root },
      ]);
    },
  );

  test("a declared secret with illegal characters is checked before mapping", async () => {
    const spaced = "tok en/42";
    const reports = await heldReports(
      (context) => {
        terminalStatus(context).span(spaced).working();
      },
      {
        setup: {
          publicRedaction: {
            environment: { RC_TOKEN: spaced },
            secrets: { environment: ["RC_TOKEN"] },
          },
        },
      },
    );
    expect(reports.map((report) => report.state)).toEqual(["working", "done"]);
  });

  test.each([
    ["only in the joined id", "alpha/beta", ["alpha", "beta"]],
    ["only in the joined mapped id", "a_b/c", ["a b", "c"]],
  ])(
    "a declared secret %s drops every status report of the nested status span",
    async (_case, joined, [parent = "", child = ""]) => {
      const reports = await heldReports(
        (context) => {
          const span = terminalStatus(context).span(parent).span(child);
          span.working({ message: "Deploying." });
          span.clear();
        },
        {
          setup: {
            publicRedaction: {
              environment: { RC_TOKEN: joined },
              secrets: { environment: ["RC_TOKEN"] },
            },
          },
        },
      );
      expect(reports).toEqual([
        { state: "working", ...root },
        { state: "done", ...root },
      ]);
    },
  );

  test("with redaction unavailable no status report with a span id is sent", async () => {
    const reports = await heldReports(
      (context) => {
        const status = terminalStatus(context);
        status.span("upload").working();
        status.span("verify").blocked({ kind: "question" });
        status.working({ message: "Still going." });
      },
      {
        setup: tokenSetup(),
        argv: ["--token-file", join(folder("terminal-status"), "missing")],
        code: 1,
      },
    );
    expect(reports).toEqual([
      { state: "working", app: "rc" },
      { state: "working", app: "rc" },
      { state: "error", app: "rc" },
    ]);
  });

  test("an open status span whose segment became a declared secret before the run ends is not cleared", async () => {
    const tokenFile = join(folder("terminal-status"), "token");
    writeFileSync(tokenFile, "first-secret\n");
    const reports = await heldReports(
      (context) => {
        const status = terminalStatus(context);
        status.span("deploy-alpha").working();
        status.span("verify").working();
        writeFileSync(tokenFile, "alpha\n");
      },
      { setup: tokenSetup(), argv: ["--token-file", tokenFile] },
    );
    expect(reports.slice(1)).toEqual([
      { state: "working", id: "deploy-alpha", app: "rc" },
      { state: "working", id: "verify", app: "rc" },
      { state: "clear", id: "verify", app: "rc" },
      { state: "done", ...root },
    ]);
  });

  test("open status spans are not cleared when redaction becomes unavailable before the run ends", async () => {
    const tokenFile = join(folder("terminal-status"), "token");
    writeFileSync(tokenFile, "first-secret\n");
    const reports = await heldReports(
      (context) => {
        terminalStatus(context).span("verify").working();
        rmSync(tokenFile);
      },
      { setup: tokenSetup(), argv: ["--token-file", tokenFile], code: 1 },
    );
    expect(reports.slice(1)).toEqual([
      { state: "working", id: "verify", app: "rc" },
      { state: "error", app: "rc" },
    ]);
  });
});

const pieces = [
  "a",
  "B7",
  "_.+-",
  " ",
  ":",
  "/",
  "\n",
  "\u001b",
  "é",
  "😀",
  "漢",
  "x".repeat(20),
  secret,
];

function randomSegment(next: () => number): string {
  const count = Math.floor(next() * 4);
  let segment = "";
  for (let index = 0; index < count; index += 1)
    segment += pieces[Math.floor(next() * pieces.length)] ?? "";
  return segment;
}

function expectedId(raw: readonly string[]): string | undefined {
  if (raw.some((segment) => segment.includes(secret))) return undefined;
  const wire = raw.map((segment) =>
    segment.replace(/[^A-Za-z0-9_.+-]/gu, "_").slice(0, 32),
  );
  const id = wire.join("/");
  return wire.every((segment) => segment.length > 0) &&
    encoder.encode(id).byteLength <= 128
    ? id
    : undefined;
}

describe("random status span paths always give status reports that parse", () => {
  test("300 seeded paths of legal, illegal, long and secret segments report exactly the mapped ids within the grammar", async () => {
    const next = seeded(305);
    for (let run = 0; run < 300; run += 1) {
      const raw = Array.from({ length: 1 + Math.floor(next() * 10) }, () =>
        randomSegment(next),
      );
      const reporter = reporting({ cli: "rc", secrets: () => [secret] });
      reporter.status.working(["hold"]);
      let handle = terminalStatus({ signal: reporter.signal });
      const expected: ParsedStatusReport[] = [{ state: "working", ...root }];
      for (let depth = 1; depth <= raw.length; depth += 1) {
        handle = handle.span(raw[depth - 1] ?? "");
        handle.working();
        const id = depth <= 8 ? expectedId(raw.slice(0, depth)) : undefined;
        if (id !== undefined)
          expected.push({ state: "working", id, app: "rc" });
      }
      const reports = await reporter.reports();
      expect({ run, raw, reports }).toEqual({ run, raw, reports: expected });
      expect(reporter.written.join("")).not.toContain("hunter2");
    }
  }, 30_000);
});
