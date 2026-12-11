import { describe, expect, jest, spyOn, test } from "bun:test";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  runInProcessOn,
  runProcessOn,
} from "../../../kernel/src/kernel/lifecycle.ts";
import type {
  ProcessHost,
  ProcessHostEnvironment,
  RunSetup,
} from "../../../kernel/src/kernel/process-types.ts";
import { ownedFolders } from "../../support/fixture-files.ts";
import { exactStopBound } from "../lifecycle/oracle.ts";
import { advance, recordingHost, until } from "../lifecycle/recording-host.ts";
import { tallyContract, tallySetup } from "./terminal-status-contract.ts";
import type { Behaviour } from "./terminal-status-contract.ts";
import { osc7501Count, statusReportsIn } from "./status-reports.ts";
import { terminalStatus } from "agent-cli-kernel/terminal-status";

const built: Behaviour = { kind: "success" };
const folder = ownedFolders();
const title = "site build";

type Observed = {
  readonly code: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly order: readonly string[];
};

function observe(recorder: ReturnType<typeof recordingHost>, code: number) {
  const of = (stream: "stdout" | "stderr") =>
    recorder.writes
      .filter((write) => write.stream === stream)
      .map((write) => write.text)
      .join("");
  return {
    code,
    stdout: of("stdout"),
    stderr: of("stderr"),
    order: recorder.writes.map((write) =>
      osc7501Count(write.text) > 0 ? "status" : write.stream,
    ),
  };
}

async function processRun(
  argv: readonly string[],
  options: {
    readonly behaviour?: Behaviour;
    readonly stderrIsTerminal?: boolean;
    readonly env?: ProcessHostEnvironment;
    readonly setup?: RunSetup;
  } = {},
): Promise<Observed> {
  const recorder = recordingHost(
    options.env === undefined ? {} : { env: options.env },
  );
  const host: ProcessHost = {
    ...recorder.host,
    stderrIsTerminal: options.stderrIsTerminal ?? true,
  };
  const code = await runProcessOn(
    tallyContract(options.behaviour ?? built),
    options.setup ?? tallySetup(),
    () => host,
  )(argv);
  return observe(recorder, code);
}

function reports(observed: Observed) {
  expect(osc7501Count(observed.stdout)).toBe(0);
  return statusReportsIn(observed.stderr);
}

describe("terminal status on a process run whose stderr is a terminal", () => {
  test("a success reports working, then done after the envelope, each with app and title so it replaces the root status record whole", async () => {
    const observed = await processRun(["site", "build"]);
    expect(observed.code).toBe(0);
    expect(reports(observed)).toEqual([
      { state: "working", app: "tally", title },
      { state: "done", app: "tally", title },
    ]);
    expect(observed.order.at(0)).toBe("status");
    expect(observed.order.at(-1)).toBe("status");
    expect(observed.order.slice(1, -1)).not.toContain("status");
    expect(observed.order.length).toBeGreaterThan(2);
  });

  test("a refused run ends with error and its one-line redacted message", async () => {
    const observed = await processRun(["site", "build"], {
      behaviour: { kind: "refused", message: "Declined for now." },
    });
    expect(observed.code).toBe(3);
    expect(reports(observed)).toEqual([
      { state: "working", app: "tally", title },
      { state: "error", app: "tally", title, msg: "Declined for now." },
    ]);
  });

  test("a failed run ends with error and its message", async () => {
    const observed = await processRun(["site", "build"], {
      behaviour: { kind: "failed", message: "The site broke." },
    });
    expect(reports(observed).at(-1)).toEqual({
      state: "error",
      app: "tally",
      title,
      msg: "The site broke.",
    });
  });

  test("a success whose data the kernel cannot build into an envelope ends with error and run failed", async () => {
    const observed = await processRun(["site", "build"], {
      behaviour: { kind: "success", data: { ratio: Number.NaN } },
    });
    expect(observed.code).toBe(1);
    expect(reports(observed)).toEqual([
      { state: "working", app: "tally", title },
      { state: "error", app: "tally", title, msg: "run failed" },
    ]);
  });

  test("a success the writer falls back on, because redaction became unavailable, ends with error", async () => {
    const root = folder("terminal-status");
    const observed = await processRun(
      ["site", "build", "--token-file", join(root, "missing-token")],
      { behaviour: { kind: "success" }, setup: secretSetup() },
    );
    expect(observed.code).toBe(1);
    expect(reports(observed)).toEqual([
      { state: "working", app: "tally" },
      { state: "error", app: "tally" },
    ]);
  });

  test("a final status write that never resolves still lets the run exit 450 ms after the write starts", async () => {
    const recorder = recordingHost();
    let finalStarted = false;
    const host: ProcessHost = {
      ...recorder.host,
      stderrIsTerminal: true,
      write(stream, bytes) {
        const text = new TextDecoder().decode(bytes);
        if (!text.includes("state=done"))
          return recorder.host.write(stream, bytes);
        finalStarted = true;
        return new Promise<boolean>(() => undefined);
      },
    };
    jest.useFakeTimers();
    try {
      const done = runProcessOn(
        tallyContract(built),
        tallySetup(),
        () => host,
      )(["site", "build"]);
      expect(await until(() => finalStarted)).toBe(true);
      expect(recorder.writes.map((write) => write.stream)).toContain("stdout");
      await advance(exactStopBound - 1);
      expect(recorder.exits).toEqual([]);
      await advance(1);
      expect(recorder.exits).toEqual([0]);
      expect(await done).toBe(0);
    } finally {
      jest.useRealTimers();
    }
  });

  test("a handler that throws with no envelope ends with error and run failed", async () => {
    const observed = await processRun(["site", "build"], {
      behaviour: { kind: "throw" },
    });
    expect(reports(observed).at(-1)).toEqual({
      state: "error",
      app: "tally",
      title,
      msg: "run failed",
    });
  });

  test("an approval refusal before the handler starts writes no status report", async () => {
    const observed = await processRun(["guarded"]);
    expect(observed.stderr).toContain(
      "The required authority was not confirmed.",
    );
    expect(osc7501Count(observed.stderr + observed.stdout)).toBe(0);
  });

  test("a usage refusal writes no status report", async () => {
    const observed = await processRun(["site", "build", "--bogus"]);
    expect(observed.code).toBe(2);
    expect(osc7501Count(observed.stderr + observed.stdout)).toBe(0);
  });

  test.each([["--help"], ["--version"], ["--discover"], ["--discover-all"]])(
    "navigation %s writes no status report",
    async (flag) => {
      const observed = await processRun([flag]);
      expect(observed.code).toBe(0);
      expect(observed.stdout + observed.stderr).not.toBe("");
      expect(osc7501Count(observed.stderr + observed.stdout)).toBe(0);
    },
  );
});

describe("agent-cli-kernel/terminal-status before spans ship", () => {
  test("terminalStatus returns a status handle whose calls, a status span included, write nothing and return nothing", () => {
    const controller = new AbortController();
    const written: string[] = [];
    const stdout = spyOn(process.stdout, "write").mockImplementation(
      (chunk) => {
        written.push(`stdout:${String(chunk)}`);
        return true;
      },
    );
    const stderr = spyOn(process.stderr, "write").mockImplementation(
      (chunk) => {
        written.push(`stderr:${String(chunk)}`);
        return true;
      },
    );
    let returned: readonly unknown[];
    let status: ReturnType<typeof terminalStatus>;
    let span: ReturnType<typeof terminalStatus>;
    try {
      status = terminalStatus({ signal: controller.signal });
      span = status.span("upload");
      returned = [
        status.working({ message: "Building." }),
        status.blocked({ kind: "question" }),
        span.working(),
        span.clear(),
        status.clear(),
      ];
    } finally {
      stdout.mockRestore();
      stderr.mockRestore();
    }
    expect(written).toEqual([]);
    expect(returned).toEqual([
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
    ]);
    expect(span.span("nested")).toBe(span);
    expect(Object.isFrozen(status)).toBe(true);
  });
});

describe("each gate condition alone turns terminal status off", () => {
  test("stderr that is not a terminal writes nothing", async () => {
    const observed = await processRun(["site", "build"], {
      stderrIsTerminal: false,
    });
    expect(observed.code).toBe(0);
    expect(osc7501Count(observed.stderr + observed.stdout)).toBe(0);
  });

  test("a host with no stderr fact reads as not a terminal", async () => {
    const recorder = recordingHost();
    const code = await runProcessOn(
      tallyContract(built),
      tallySetup(),
      () => recorder.host,
    )(["site", "build"]);
    const observed = observe(recorder, code);
    expect(observed.code).toBe(0);
    expect(osc7501Count(observed.stderr + observed.stdout)).toBe(0);
  });

  test("--json writes nothing on either stream", async () => {
    const observed = await processRun(["site", "build", "--json"]);
    expect(observed.stdout).toContain('"commandIdentity":"tally.site.build"');
    expect(osc7501Count(observed.stderr + observed.stdout)).toBe(0);
  });

  test("a raw passthrough command writes nothing from the kernel", async () => {
    const observed = await processRun(["relay"]);
    expect(observed.stderr).toContain("Relay declined.");
    expect(osc7501Count(observed.stderr + observed.stdout)).toBe(0);
  });

  test("an in-process run writes nothing to its host", async () => {
    const recorder = recordingHost();
    const host: ProcessHost = { ...recorder.host, stderrIsTerminal: true };
    const result = await runInProcessOn(
      tallyContract(built),
      tallySetup(),
      () => host,
    )(["site", "build"]);
    expect(result.kind).toBe("envelope");
    expect(recorder.writes).toEqual([]);
  });

  test("NO_OSC_STATUS=1 writes nothing", async () => {
    const observed = await processRun(["site", "build"], {
      env: { NO_OSC_STATUS: "1" },
    });
    expect(observed.code).toBe(0);
    expect(osc7501Count(observed.stderr + observed.stdout)).toBe(0);
  });

  test("an empty NO_OSC_STATUS still reports", async () => {
    const observed = await processRun(["site", "build"], {
      env: { NO_OSC_STATUS: "" },
    });
    expect(reports(observed).map((report) => report.state)).toEqual([
      "working",
      "done",
    ]);
  });
});

const secret = "hunter2-token";

function secretSetup(): RunSetup {
  return tallySetup({
    environment: { TALLY_TOKEN: secret, TALLY_WORD: "build" },
    secrets: {
      environment: ["TALLY_TOKEN", "TALLY_WORD"],
      fileOptions: ["--token-file"],
    },
  });
}

describe("the msg and title field pipeline", () => {
  test("a declared secret never appears decoded in msg or title", async () => {
    const observed = await processRun(["site", "build"], {
      behaviour: { kind: "refused", message: `Token ${secret} was refused.` },
      setup: secretSetup(),
    });
    const parsed = reports(observed);
    expect(parsed).toEqual([
      { state: "working", app: "tally", title: "site [REDACTED]" },
      {
        state: "error",
        app: "tally",
        title: "site [REDACTED]",
        msg: "Token [REDACTED] was refused.",
      },
    ]);
    expect(JSON.stringify(parsed)).not.toContain(secret);
  });

  test("unavailable redaction leaves msg and title out", async () => {
    const root = folder("terminal-status");
    const withheld = await processRun(
      ["site", "build", "--token-file", join(root, "missing-token")],
      {
        behaviour: { kind: "refused", message: "Declined." },
        setup: secretSetup(),
      },
    );
    expect(reports(withheld)).toEqual([
      { state: "working", app: "tally" },
      { state: "error", app: "tally" },
    ]);
    const present = join(root, "token");
    writeFileSync(present, "file-secret\n");
    const kept = await processRun(["site", "build", "--token-file", present], {
      behaviour: { kind: "refused", message: "Declined file-secret." },
      setup: secretSetup(),
    });
    expect(reports(kept).at(-1)).toEqual({
      state: "error",
      app: "tally",
      title: "site [REDACTED]",
      msg: "Declined [REDACTED].",
    });
  });

  test("a secret file replaced after the envelope is written still redacts the final msg with the value the envelope used", async () => {
    const root = folder("terminal-status");
    const tokenFile = join(root, "token");
    writeFileSync(tokenFile, "first-secret\n");
    const recorder = recordingHost();
    const host: ProcessHost = {
      ...recorder.host,
      stderrIsTerminal: true,
      write(stream, bytes) {
        const text = new TextDecoder().decode(bytes);
        if (osc7501Count(text) === 0)
          writeFileSync(tokenFile, "second-secret\n");
        return recorder.host.write(stream, bytes);
      },
    };
    const code = await runProcessOn(
      tallyContract({
        kind: "refused",
        message: "Declined first-secret and second-secret.",
      }),
      secretSetup(),
      () => host,
    )(["site", "build", "--token-file", tokenFile]);
    const observed = observe(recorder, code);
    expect(observed.stdout + observed.stderr).toContain(
      "Declined [REDACTED] and second-secret.",
    );
    expect(reports(observed).at(-1)).toEqual({
      state: "error",
      app: "tally",
      title: "site [REDACTED]",
      msg: "Declined [REDACTED] and second-secret.",
    });
    expect(JSON.stringify(reports(observed))).not.toContain("first-secret");
  });

  test("newline, tab, ESC, BEL, DEL and U+0085 in msg become spaces", async () => {
    const message = "a\nb\tc\u001bd\u0007e\u007ff\u0085g";
    const observed = await processRun(["site", "build"], {
      behaviour: { kind: "failed", message },
    });
    expect(reports(observed).at(-1)?.msg).toBe("a b c d e f g");
  });
});

function seeded(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed);
    return ((mixed ^ (mixed >>> 14)) >>> 0) / 4_294_967_296;
  };
}

const pieces = [
  "\n",
  "\t",
  "\r",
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
  secret,
  ":",
  "=",
  ";",
  "\\",
  "word ",
];

function randomMessage(next: () => number): string {
  const count = 1 + Math.floor(next() * 400);
  let message = "x";
  for (let index = 0; index < count; index += 1)
    message += pieces[Math.floor(next() * pieces.length)] ?? "";
  return message;
}

const encoder = new TextEncoder();

function expectedMsg(message: string): string {
  const visible = Array.from(
    message.split(secret).join("[REDACTED]"),
    (char) => {
      const code = char.codePointAt(0) ?? 0;
      return code < 0x20 || (code >= 0x7f && code <= 0x9f) ? " " : char;
    },
  );
  let kept = "";
  let bytes = 0;
  for (const char of visible) {
    const size = encoder.encode(char).byteLength;
    if (bytes + size > 2048) break;
    bytes += size;
    kept += char;
  }
  return kept;
}

describe("random messages always give a status report that parses", () => {
  test("200 seeded messages with controls, emoji, CJK and a secret parse, stay within limits and hide the secret", async () => {
    const next = seeded(7501);
    for (let run = 0; run < 200; run += 1) {
      const message = randomMessage(next);
      const observed = await processRun(["site", "build"], {
        behaviour: { kind: "refused", message },
        setup: secretSetup(),
      });
      const final = reports(observed).at(-1);
      expect({ run, msg: final?.msg }).toEqual({
        run,
        msg: expectedMsg(message),
      });
      expect(final?.msg).not.toContain(secret);
    }
  }, 30_000);
});
