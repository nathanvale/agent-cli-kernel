import { afterAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import {
  commandCounts,
  driveScenarios,
  scenarioConcurrency,
  unionOf,
} from "../../../skills/verify-cli/drive-scenarios.ts";
import type {
  Check,
  ScenarioOutcome,
  StationRow,
} from "../../../skills/verify-cli/drive-scenarios.ts";
import type { Environment } from "../../../skills/verify-cli/process-runner.ts";
import {
  failureLine,
  main,
  untrustedExit,
} from "../../../skills/verify-cli/verify.ts";
import { defaultLimits } from "../../../skills/verify-cli/process-runner.ts";
import type { Checked } from "../../../skills/verify-cli/verify.ts";
import {
  field,
  lsTree,
  ownedFolder,
  parsed,
  readOnlyScenario,
  releaseWorlds,
  viaKernelFreeCheck,
  watchdog,
  world,
} from "./harness.ts";

afterAll(releaseWorlds);

type Settings = Record<string, unknown>;

function consumer(
  scenarios: Readonly<Record<string, unknown>>,
  settings: Settings | string | undefined,
): { readonly folder: string; readonly settings: string } {
  const folder = realpathSync(ownedFolder("kernel-drive-scenarios-"));
  const verify = join(folder, "verify");
  mkdirSync(join(verify, "scenarios"), { recursive: true });
  for (const [name, scenario] of Object.entries(scenarios))
    writeFileSync(
      join(verify, "scenarios", `${name}.json`),
      `${JSON.stringify(scenario)}\n`,
    );
  const path = join(verify, "scenario-settings.json");
  if (settings !== undefined)
    writeFileSync(
      path,
      typeof settings === "string" ? settings : `${JSON.stringify(settings)}\n`,
    );
  return { folder, settings: path };
}

function settingsFor(entries: Readonly<Record<string, unknown>>): Settings {
  return { schema: "verify-scenario-settings/1", scenarios: entries };
}

const oneEntry = { target: "src/cli.ts" };

function envelope(
  causeCode: string,
  exitCode: number,
  message: string,
  data: unknown = null,
): string {
  return `${JSON.stringify({ message, result: { causeCode, exitCode, data } })}\n`;
}

type Call = {
  readonly command: string;
  readonly argv: readonly string[];
  readonly environment: Environment;
};

function fakeCheck(answer: (call: Call) => Checked, calls: Call[] = []): Check {
  return (argv, environment) => {
    const call = { command: argv[0] ?? "", argv, environment };
    calls.push(call);
    return Promise.resolve(answer(call));
  };
}

function trusted(stdout: string, exitCode: number): Checked {
  return {
    kind: "trusted",
    helper: {
      exitCode,
      signal: null,
      stdout,
      stderr: "",
      timedOut: false,
      truncated: false,
    },
  };
}

const metAnswer = (call: Call): Checked => {
  if (call.command === "drive")
    return trusted(envelope("SUCCESS_COMPLETED", 0, "1 steps met."), 0);
  if (call.command === "report")
    return trusted(
      envelope("SUCCESS_UNCHANGED", 0, "Stations: 0 swept, 1 driven, 0 owed.", {
        stations: [
          {
            command: "moons.show",
            cause: "SUCCESS_UNCHANGED",
            state: "driven",
            by: "f/s",
          },
        ],
      }),
      0,
    );
  return trusted(envelope("SUCCESS_COMPLETED", 0, `${call.command} done.`), 0);
};

const refuseCheck: Check = () => {
  throw new Error("a refused drive-scenarios started the helper");
};

function drive(
  args: readonly string[],
  cwd: string,
  check: Check = refuseCheck,
  stopped: () => boolean = () => false,
) {
  return driveScenarios(args, cwd, "bun verify.ts", {
    check,
    stopped,
    untrustedExit,
    failureLine,
  });
}

function stderrOf(ending: {
  readonly writes: readonly {
    readonly stream: string;
    readonly text: string;
  }[];
}): string {
  return ending.writes
    .filter((write) => write.stream === "stderr")
    .map((write) => write.text)
    .join("");
}

describe("drive-scenarios refusals", () => {
  test("drive-scenarios refuses a scenario with no settings", async () => {
    const at = consumer(
      { first: readOnlyScenario, second: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
    );
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain(
      "These scenarios have no settings: second.",
    );
    expect(existsSync(join(at.folder, "runs"))).toBe(false);
  });

  test("drive-scenarios refuses settings that name a missing scenario", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry, gone: oneEntry }),
    );
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
    );
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain(
      "The settings name scenarios with no file in",
    );
    expect(stderrOf(ended)).toContain(": gone.");
  });

  test("drive-scenarios refuses settings that set XDG_STATE_HOME", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({
        first: { ...oneEntry, environment: { XDG_STATE_HOME: "/elsewhere" } },
      }),
    );
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
    );
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain(
      "scenarios.first.environment sets XDG_STATE_HOME",
    );
  });

  test("drive-scenarios refuses settings without their schema", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      { scenarios: { first: oneEntry } },
    );
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
    );
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain(
      "The settings' schema is not verify-scenario-settings/1.",
    );
  });

  test("drive-scenarios refuses an unknown field in a scenario's settings", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: { ...oneEntry, folder: "elsewhere" } }),
    );
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
    );
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain(
      "scenarios.first has the unknown field folder.",
    );
  });

  test("drive-scenarios refuses a non-string environment value", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: { ...oneEntry, environment: { ON: true } } }),
    );
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
    );
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain(
      "scenarios.first.environment.ON is not a string.",
    );
  });

  const malformed: readonly (readonly [
    string,
    Settings | string | undefined,
    string,
  ])[] = [
    [
      "a missing settings file",
      undefined,
      "scenario-settings.json is missing.",
    ],
    [
      "settings that are not JSON",
      "{\n",
      "scenario-settings.json is not JSON.",
    ],
    [
      "an unknown field in the settings",
      { ...settingsFor({ first: oneEntry }), extra: 1 },
      "The settings have the unknown field extra.",
    ],
    [
      "scenarios that are not an object",
      { schema: "verify-scenario-settings/1", scenarios: [] },
      "The settings' scenarios is not an object.",
    ],
    [
      "a scenario entry that is not an object",
      settingsFor({ first: "src/cli.ts" }),
      "scenarios.first is not an object.",
    ],
    [
      "a scenario entry without a target",
      settingsFor({ first: { environment: {} } }),
      "scenarios.first.target is not a non-empty string.",
    ],
    [
      "settings that are not a JSON object",
      "[]\n",
      "The settings are not a JSON object.",
    ],
    [
      "an environment variable that is not a variable name",
      settingsFor({ first: { ...oneEntry, environment: { "A=B": "1" } } }),
      'scenarios.first.environment names "A=B", which is not a variable name.',
    ],
    [
      "an environment that is not an object",
      settingsFor({ first: { ...oneEntry, environment: ["ON=1"] } }),
      "scenarios.first.environment is not an object.",
    ],
  ];

  test.each(malformed)(
    "drive-scenarios refuses %s",
    async (_, settings, said) => {
      const at = consumer({ first: readOnlyScenario }, settings);
      const ended = await drive(
        [at.settings, join(at.folder, "runs")],
        at.folder,
      );
      expect(ended.exit).toBe(3);
      expect(stderrOf(ended)).toContain(said);
    },
  );

  test("drive-scenarios refuses a runs folder that is a file", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const runs = join(at.folder, "runs");
    writeFileSync(runs, "a file\n");
    const ended = await drive([at.settings, runs], at.folder);
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain(`${runs} is not a folder.`);
  });

  test("drive-scenarios refuses a scenario file whose name cannot name a run folder", async () => {
    const at = consumer(
      { first: readOnlyScenario, ".": readOnlyScenario },
      settingsFor({ first: oneEntry, ".": oneEntry }),
    );
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
    );
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain("The scenario file ..json in");
  });

  test.each(["summary", "summary.json"])(
    "drive-scenarios refuses a scenario file named %s.json",
    async (reserved) => {
      const at = consumer(
        { first: readOnlyScenario, [reserved]: readOnlyScenario },
        settingsFor({ first: oneEntry, [reserved]: oneEntry }),
      );
      const runs = join(at.folder, "runs");
      const ended = await drive([at.settings, runs], at.folder);
      expect(ended.exit).toBe(3);
      expect(stderrOf(ended)).toContain(
        `The scenario file ${reserved}.json in`,
      );
      expect(existsSync(runs)).toBe(false);
    },
  );

  test("drive-scenarios refuses a runs folder inside a git work tree before creating it", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const tree = join(at.folder, "work-tree");
    mkdirSync(join(tree, ".git"), { recursive: true });
    const link = join(at.folder, "alias");
    symlinkSync(tree, link);
    for (const runs of [join(tree, "runs"), join(link, "runs")]) {
      const plain = await drive([at.settings, runs], at.folder);
      expect(plain.exit).toBe(3);
      expect(stderrOf(plain)).toContain(
        `${runs} is inside the git work tree at ${tree}.`,
      );
      expect(existsSync(runs)).toBe(false);
      const json = await drive([at.settings, runs, "--json"], at.folder);
      expect(json.exit).toBe(3);
      expect(json.writes).toHaveLength(1);
      expect(json.writes[0]?.stream).toBe("stdout");
      expect(parsed(json.writes[0]?.text ?? "")).toEqual({
        schema: "verify-scenarios/1",
        ok: false,
        exitCode: 3,
        causeCode: "DOMAIN_VERIFY_RUN_IN_WORK_TREE",
        message: `The runs folder must sit outside every git work tree: ${runs} is inside the git work tree at ${tree}.`,
        data: null,
      });
      expect(existsSync(runs)).toBe(false);
    }
  });

  test("drive-scenarios refuses a runs folder it cannot read", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    writeFileSync(join(at.folder, "plain"), "a file\n");
    const runs = join(at.folder, "plain", "runs");
    const ended = await drive([at.settings, runs], at.folder);
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain(`${runs} cannot be read:`);
    const json = await drive([at.settings, runs, "--json"], at.folder);
    expect(json.exit).toBe(3);
    expect(json.writes).toHaveLength(1);
    expect(json.writes[0]?.stream).toBe("stdout");
    const envelope = parsed(json.writes[0]?.text ?? "");
    expect(field(envelope, "causeCode")).toBe("DOMAIN_PRECONDITION_UNMET");
    expect(field(envelope, "ok")).toBe(false);
    expect(field(envelope, "exitCode")).toBe(3);
    expect(String(field(envelope, "message"))).toContain(
      `${runs} cannot be read:`,
    );
  });

  test("drive-scenarios refuses a runs folder it cannot make", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const locked = join(at.folder, "locked");
    mkdirSync(locked, { mode: 0o500 });
    const runs = join(locked, "runs");
    try {
      const ended = await drive([at.settings, runs], at.folder);
      expect(ended.exit).toBe(3);
      expect(stderrOf(ended)).toContain(`${runs} cannot be made:`);
      const json = await drive([at.settings, runs, "--json"], at.folder);
      expect(json.exit).toBe(3);
      expect(json.writes).toHaveLength(1);
      expect(json.writes[0]?.stream).toBe("stdout");
      const envelope = parsed(json.writes[0]?.text ?? "");
      expect(field(envelope, "causeCode")).toBe("DOMAIN_PRECONDITION_UNMET");
      expect(field(envelope, "ok")).toBe(false);
      expect(field(envelope, "exitCode")).toBe(3);
      expect(String(field(envelope, "message"))).toContain(
        `${runs} cannot be made:`,
      );
    } finally {
      chmodSync(locked, 0o700);
    }
  });

  test("drive-scenarios gives a refusal as one JSON line with --json", async () => {
    const at = consumer({ first: readOnlyScenario }, settingsFor({}));
    const ended = await drive(
      [at.settings, join(at.folder, "runs"), "--json"],
      at.folder,
    );
    expect(ended.exit).toBe(3);
    expect(ended.writes).toHaveLength(1);
    expect(ended.writes[0]?.stream).toBe("stdout");
    expect(parsed(ended.writes[0]?.text ?? "")).toEqual({
      schema: "verify-scenarios/1",
      ok: false,
      exitCode: 3,
      causeCode: "DOMAIN_VERIFY_SETTINGS",
      message:
        "These scenarios have no settings: first. Add each to the settings' scenarios with its target.",
      data: null,
    });
  });

  test("drive-scenarios answers an unknown option with exit 2", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const ended = await drive(
      [at.settings, join(at.folder, "runs"), "--fast"],
      at.folder,
    );
    expect(ended.exit).toBe(2);
  });

  test("drive-scenarios refuses a missing scenario folder", async () => {
    const at = consumer({}, settingsFor({ first: oneEntry }));
    rmSync(join(at.folder, "verify", "scenarios"), { recursive: true });
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
    );
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain(
      `The scenario folder ${join(at.folder, "verify", "scenarios")} cannot be read:`,
    );
  });

  test("drive-scenarios refuses a scenario folder with no scenario", async () => {
    const at = consumer({}, settingsFor({}));
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
    );
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain(
      "holds no scenario, so there is nothing to drive.",
    );
  });

  test("drive-scenarios refuses a runs folder that is not empty", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const runs = join(at.folder, "runs");
    mkdirSync(runs);
    writeFileSync(join(runs, "left.txt"), "earlier\n");
    const ended = await drive([at.settings, runs], at.folder);
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain(
      `The runs folder must be new or empty: ${runs} is not empty.`,
    );
  });

  test("drive-scenarios answers a wrong argument count with exit 2", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const ended = await drive([at.settings], at.folder);
    expect(ended.exit).toBe(2);
    expect(stderrOf(ended)).toContain(
      "Usage: bun verify.ts drive-scenarios <settings file> <runs folder>",
    );
  });
});

describe("drive-scenarios orchestration", () => {
  test("drive-scenarios launches without XDG_STATE_HOME and drives and reports with it", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: { ...oneEntry, environment: { FLAG: "on" } } }),
    );
    const runs = join(at.folder, "runs");
    const calls: Call[] = [];
    const ended = await drive(
      [at.settings, runs],
      at.folder,
      fakeCheck(metAnswer, calls),
    );
    expect(ended.exit).toBe(0);
    const run = join(runs, "first");
    const state = join(run, "scratch", "state");
    expect(Object.hasOwn(calls[0]?.environment ?? {}, "XDG_STATE_HOME")).toBe(
      true,
    );
    expect(calls[0]?.environment["XDG_STATE_HOME"]).toBeUndefined();
    expect(calls.map((call) => [call.command, call.environment])).toEqual([
      ["launch", { FLAG: "on", XDG_STATE_HOME: undefined }],
      ["drive", { FLAG: "on", XDG_STATE_HOME: state }],
      ["report", { FLAG: "on", XDG_STATE_HOME: state }],
      ["cleanup", { FLAG: "on", XDG_STATE_HOME: state }],
    ]);
    expect(calls.map((call) => call.argv)).toEqual([
      ["launch", run, join(at.folder, "src/cli.ts")],
      ["drive", run, join(at.folder, "verify", "scenarios", "first.json")],
      ["report", run],
      ["cleanup", run],
    ]);
  });

  test("drive-scenarios does not drive a scenario whose launch is refused", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const calls: Call[] = [];
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
      fakeCheck(
        () =>
          trusted(
            envelope("DOMAIN_VERIFY_RUN_EXISTS", 3, "The run folder is taken."),
            3,
          ),
        calls,
      ),
    );
    expect(ended.exit).toBe(3);
    expect(calls.map((call) => call.command)).toEqual(["launch"]);
    expect(stderrOf(ended)).toContain(
      "refused first: launch said: The run folder is taken.",
    );
  });

  test.each(["report", "cleanup"])(
    "drive-scenarios fails a scenario whose %s is refused",
    async (refused) => {
      const at = consumer(
        { first: readOnlyScenario },
        settingsFor({ first: oneEntry }),
      );
      const ended = await drive(
        [at.settings, join(at.folder, "runs")],
        at.folder,
        fakeCheck((call) =>
          call.command === refused
            ? trusted(envelope("DOMAIN_VERIFY_RUN_MISSING", 3, "No run."), 3)
            : metAnswer(call),
        ),
      );
      expect(ended.exit).toBe(3);
      expect(stderrOf(ended)).toContain(
        `refused first: ${refused} said: No run.`,
      );
      expect(stderrOf(ended)).toContain("0 of 1 scenarios met.");
    },
  );

  test("drive-scenarios fails a drive refused for another cause than an unmet step", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
      fakeCheck((call) =>
        call.command === "drive"
          ? trusted(envelope("DOMAIN_VERIFY_SCENARIO", 3, "Bad file."), 3)
          : metAnswer(call),
      ),
    );
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain("refused first: drive said: Bad file.");
  });

  test("drive-scenarios does not drive a scenario whose launch is untrusted", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const calls: Call[] = [];
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
      fakeCheck(
        () => ({
          kind: "untrusted",
          failures: [{ id: "target-timeout", detail: "slow." }],
        }),
        calls,
      ),
    );
    expect(calls.map((call) => call.command)).toEqual(["launch"]);
    expect(ended.exit).toBe(3);
    expect(stderrOf(ended)).toContain(
      "TARGET FAIL target-timeout: scenario first, launch: slow.",
    );
  });

  test("drive-scenarios through main exits as a stopped run", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    let started = 0;
    const ran = await main(
      ["drive-scenarios", at.settings, join(at.folder, "runs")],
      at.folder,
      () => () => {
        started += 1;
        return Promise.reject(new Error("no helper may start"));
      },
      defaultLimits,
      () => "SIGINT",
    );
    expect(started).toBe(0);
    expect(ran.exit).toBe(130);
    expect(ran.writes.map((write) => write.text).join("")).toContain(
      "stopped by SIGINT",
    );
  });

  test("drive-scenarios starts no helper command when it is stopped before the first", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const calls: Call[] = [];
    await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
      fakeCheck(metAnswer, calls),
      () => true,
    );
    expect(calls).toEqual([]);
  });

  test("drive-scenarios stops starting helper commands once it is stopped", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const calls: Call[] = [];
    let stop = false;
    const ended = await drive(
      [at.settings, join(at.folder, "runs"), "--json"],
      at.folder,
      fakeCheck((call) => {
        stop = true;
        return metAnswer(call);
      }, calls),
      () => stop,
    );
    expect(calls.map((call) => call.command)).toEqual(["launch"]);
    expect(field(parsed(ended.writes[0]?.text ?? ""), "data", "stopped")).toBe(
      1,
    );
  });

  const stoppedSummary = async (
    stopAt: "launch" | "drive" | "report" | "cleanup",
    reply: (call: Call) => Checked,
  ) => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const runs = join(at.folder, "runs");
    const calls: Call[] = [];
    let stop = false;
    const ended = await drive(
      [at.settings, runs],
      at.folder,
      fakeCheck((call) => {
        if (call.command !== stopAt) return metAnswer(call);
        stop = true;
        return reply(call);
      }, calls),
      () => stop,
    );
    const summary = parsed(readFileSync(join(runs, "summary.json"), "utf8"));
    const scenarios = field(summary, "scenarios");
    const first: unknown = Array.isArray(scenarios) ? scenarios[0] : undefined;
    return { calls, ended, summary, first };
  };

  test("drive-scenarios marks a scenario stopped when a stop ends launch with a non-zero exit", async () => {
    const { calls, ended, summary, first } = await stoppedSummary(
      "launch",
      () => trusted(envelope("STOPPED", 130, "stopped."), 130),
    );
    expect(calls.map((call) => call.command)).toEqual(["launch"]);
    expect(ended.exit).toBe(0);
    expect(field(summary, "stopped")).toBe(1);
    expect(field(summary, "refused")).toBe(0);
    expect(field(first, "verdict")).toBe("stopped");
  });

  test("drive-scenarios marks a scenario stopped when a stop leaves launch untrusted", async () => {
    const { calls, ended, summary, first } = await stoppedSummary(
      "launch",
      () => ({
        kind: "untrusted",
        failures: [{ id: "helper-no-envelope", detail: "stopped." }],
      }),
    );
    expect(calls.map((call) => call.command)).toEqual(["launch"]);
    expect(ended.exit).toBe(0);
    expect(field(summary, "stopped")).toBe(1);
    expect(field(summary, "untrusted")).toBe(0);
    expect(field(first, "verdict")).toBe("stopped");
    expect(field(first, "failures")).toEqual([]);
  });

  test("drive-scenarios marks a scenario stopped when a stop ends cleanup with a non-zero exit", async () => {
    const { calls, ended, summary, first } = await stoppedSummary(
      "cleanup",
      () => trusted(envelope("STOPPED", 130, "stopped."), 130),
    );
    expect(calls.map((call) => call.command)).toEqual([
      "launch",
      "drive",
      "report",
      "cleanup",
    ]);
    expect(ended.exit).toBe(0);
    expect(field(summary, "stopped")).toBe(1);
    expect(field(summary, "refused")).toBe(0);
    expect(field(first, "verdict")).toBe("stopped");
  });

  test("drive-scenarios leaves out stations when a stop ends cleanup after an untrusted drive", async () => {
    const trustedStopped = await stoppedSummary("cleanup", metAnswer);
    expect(field(trustedStopped.first, "verdict")).toBe("stopped");
    expect(field(trustedStopped.summary, "stations")).toHaveLength(1);

    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const runs = join(at.folder, "runs");
    let stop = false;
    const ended = await drive(
      [at.settings, runs, "--json"],
      at.folder,
      fakeCheck((call) => {
        if (call.command === "drive")
          return {
            kind: "untrusted",
            failures: [{ id: "evidence-mismatch", detail: "moved." }],
          };
        if (call.command === "cleanup") {
          stop = true;
          return trusted(envelope("STOPPED", 130, "stopped."), 130);
        }
        return metAnswer(call);
      }),
      () => stop,
    );
    expect(ended.exit).toBe(70);
    const summary = parsed(readFileSync(join(runs, "summary.json"), "utf8"));
    const scenarios = field(summary, "scenarios");
    const first: unknown = Array.isArray(scenarios) ? scenarios[0] : undefined;
    expect(field(first, "verdict")).toBe("stopped");
    expect(field(first, "stations")).toEqual([]);
    expect(field(summary, "stations")).toEqual([]);
  });

  const helperSteps = ["launch", "drive", "report", "cleanup"] as const;
  const stoppedReplies = [
    ["met", metAnswer],
    ["non-zero", () => trusted(envelope("STOPPED", 130, "stopped."), 130)],
    [
      "untrusted",
      () => ({
        kind: "untrusted" as const,
        failures: [{ id: "helper-no-envelope" as const, detail: "stopped." }],
      }),
    ],
  ] as const;

  test.each(
    helperSteps.flatMap((step, index) =>
      stoppedReplies.map(
        ([kind, reply]) =>
          [step, kind, helperSteps.slice(0, index + 1), reply] as const,
      ),
    ),
  )(
    "drive-scenarios marks a scenario stopped when %s stops with %s",
    async (step, _kind, expectedCalls, reply) => {
      const { calls, ended, summary, first } = await stoppedSummary(
        step,
        reply,
      );
      expect(calls.map((call) => call.command)).toEqual([...expectedCalls]);
      expect(ended.exit).toBe(0);
      expect(field(summary, "stopped")).toBe(1);
      expect(field(summary, "met")).toBe(0);
      expect(field(summary, "unmet")).toBe(0);
      expect(field(summary, "refused")).toBe(0);
      expect(field(summary, "untrusted")).toBe(0);
      expect(field(first, "verdict")).toBe("stopped");
      expect(field(first, "failures")).toEqual([]);
    },
  );

  test("drive-scenarios drives no more scenarios at once than its bound", async () => {
    const names = ["a", "b", "c", "d", "e"];
    const at = consumer(
      Object.fromEntries(names.map((name) => [name, readOnlyScenario])),
      settingsFor(Object.fromEntries(names.map((name) => [name, oneEntry]))),
    );
    let running = 0;
    let most = 0;
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
      async (argv, environment) => {
        running += 1;
        most = Math.max(most, running);
        for (const turn of [1, 2, 3]) await Promise.resolve(turn);
        running -= 1;
        return metAnswer({ command: argv[0] ?? "", argv, environment });
      },
    );
    expect(ended.exit).toBe(0);
    expect(most).toBe(scenarioConcurrency);
  });

  test("drive-scenarios ends untrusted when its summary cannot be written", async () => {
    const at = consumer(
      { first: readOnlyScenario },
      settingsFor({ first: oneEntry }),
    );
    const runs = join(at.folder, "runs");
    const ended = await drive(
      [at.settings, runs],
      at.folder,
      fakeCheck((call) => {
        if (call.command === "cleanup") mkdirSync(join(runs, "summary.json"));
        return metAnswer(call);
      }),
    );
    expect(ended.exit).toBe(70);
    expect(stderrOf(ended)).toContain(
      `RAW FAIL check-internal: the summary ${join(runs, "summary.json")} could not be written:`,
    );
  });

  test("drive-scenarios keeps stations of each target apart and leaves out untrusted runs", async () => {
    const at = consumer(
      {
        first: readOnlyScenario,
        second: readOnlyScenario,
        third: readOnlyScenario,
      },
      settingsFor({
        first: oneEntry,
        second: { target: "src/other.ts" },
        third: { target: "src/third.ts" },
      }),
    );
    const ended = await drive(
      [at.settings, join(at.folder, "runs"), "--json"],
      at.folder,
      fakeCheck((call) =>
        call.command === "drive" && call.argv[1]?.endsWith("third") === true
          ? {
              kind: "untrusted",
              failures: [{ id: "evidence-mismatch", detail: "moved." }],
            }
          : metAnswer(call),
      ),
    );
    expect(ended.exit).toBe(70);
    const stations = field(
      parsed(ended.writes[0]?.text ?? ""),
      "data",
      "stations",
    );
    expect(
      Array.isArray(stations)
        ? stations.map((row) => field(row, "target"))
        : stations,
    ).toEqual([join(at.folder, "src/cli.ts"), join(at.folder, "src/other.ts")]);
  });

  test("drive-scenarios exits as the kernel-free check does when a helper run is untrusted", async () => {
    const at = consumer(
      { first: readOnlyScenario, second: readOnlyScenario },
      settingsFor({ first: oneEntry, second: oneEntry }),
    );
    const ended = await drive(
      [at.settings, join(at.folder, "runs")],
      at.folder,
      fakeCheck((call) =>
        call.command === "drive" && call.argv[1]?.endsWith("second") === true
          ? {
              kind: "untrusted",
              failures: [{ id: "evidence-mismatch", detail: "a file moved." }],
            }
          : metAnswer(call),
      ),
    );
    expect(ended.exit).toBe(70);
    expect(stderrOf(ended)).toContain(
      "RAW FAIL evidence-mismatch: scenario second, drive: a file moved.",
    );
    expect(stderrOf(ended)).toContain("untrusted second: evidence-mismatch");
  });

  test("drive-scenarios keeps the best state of each station across scenarios", () => {
    const row = (
      command: string,
      cause: string,
      state: StationRow["state"],
    ): StationRow => ({ target: "/t.ts", command, cause, state, by: null });
    const outcome = (
      scenario: string,
      stations: readonly StationRow[],
    ): ScenarioOutcome => ({
      scenario,
      target: "t",
      runFolder: scenario,
      verdict: "met",
      refusedBy: null,
      launch: null,
      drive: null,
      report: null,
      cleanup: null,
      firstUnmet: null,
      failures: [],
      stations,
    });
    const union = unionOf([
      outcome("a", [
        row("x.show", "SUCCESS_UNCHANGED", "owed"),
        row("x.list", "SUCCESS_UNCHANGED", "swept"),
      ]),
      outcome("b", [
        { ...row("x.show", "SUCCESS_UNCHANGED", "driven"), by: "f/s" },
        row("x.list", "SUCCESS_UNCHANGED", "owed"),
        row("x.show", "DOMAIN_X_GONE", "owed"),
      ]),
    ]);
    expect(union).toEqual([
      row("x.list", "SUCCESS_UNCHANGED", "swept"),
      row("x.show", "DOMAIN_X_GONE", "owed"),
      { ...row("x.show", "SUCCESS_UNCHANGED", "driven"), by: "b: f/s" },
    ]);
    expect(commandCounts(union)).toEqual([
      { target: "/t.ts", command: "x.list", driven: 0, swept: 1, owed: 0 },
      { target: "/t.ts", command: "x.show", driven: 1, swept: 0, owed: 1 },
    ]);
  });
});

const environmentScenario = {
  schema: "verify-scenario/1",
  feature: "scenario-environment",
  steps: [
    {
      name: "sees-its-variable",
      runner: "bun",
      argv: ["-e", "process.stdout.write(process.env.VERIFY_GREETING ?? '')"],
      expect: { exitCode: 0, stdout: "hello" },
    },
    {
      name: "sees-its-state-folder",
      runner: "bun",
      argv: ["-e", "process.stdout.write(process.env.XDG_STATE_HOME ?? '')"],
      expect: { exitCode: 0, stdout: "{scratch}/state" },
    },
  ],
};

const unmetScenario = {
  ...readOnlyScenario,
  steps: [
    {
      ...readOnlyScenario.steps[0],
      expect: {
        ...readOnlyScenario.steps[0].expect,
        result: { causeCode: "SUCCESS_COMPLETED" },
      },
    },
  ],
};

function realWorld(scenarios: Readonly<Record<string, unknown>>) {
  const at = world();
  const verify = join(at.repo, "verify");
  mkdirSync(join(verify, "scenarios"), { recursive: true });
  for (const [name, scenario] of Object.entries(scenarios))
    writeFileSync(
      join(verify, "scenarios", `${name}.json`),
      `${JSON.stringify(scenario)}\n`,
    );
  writeFileSync(
    join(verify, "scenario-settings.json"),
    `${JSON.stringify(
      settingsFor({
        "read-only": { target: "src/cli.ts" },
        "with-environment": {
          target: "src/cli.ts",
          environment: { VERIFY_GREETING: "hello" },
        },
      }),
    )}\n`,
  );
  return { at, runs: join(realpathSync(at.folder), "runs") };
}

describe("drive-scenarios through verify.ts", () => {
  test(
    "drive-scenarios drives every scenario with its own environment and keeps the evidence",
    async () => {
      const { at, runs } = realWorld({
        "read-only": readOnlyScenario,
        "with-environment": environmentScenario,
      });
      const ran = await viaKernelFreeCheck(at, [
        "drive-scenarios",
        "verify/scenario-settings.json",
        runs,
        "--json",
      ]);
      const out = parsed(ran.stdout);
      expect({ exit: ran.exit, stderr: ran.stderr }).toEqual({
        exit: 0,
        stderr: "",
      });
      expect(field(out, "message")).toBe(
        `2 of 2 scenarios met. Stations: 2 swept, 1 driven, 10 owed. Summary: ${join(runs, "summary.json")}.`,
      );
      const summary = parsed(readFileSync(join(runs, "summary.json"), "utf8"));
      expect(field(summary, "data")).toBeUndefined();
      expect(field(out, "data")).toEqual(summary);
      const stations = field(summary, "stations");
      expect(
        Array.isArray(stations)
          ? stations.filter((row) => field(row, "state") === "driven")
          : stations,
      ).toEqual([
        {
          target: join(at.repo, "src/cli.ts"),
          command: "moons.show",
          cause: "SUCCESS_UNCHANGED",
          state: "driven",
          by: "read-only: read-only-command/show-known-planet",
        },
      ]);
      for (const name of ["read-only", "with-environment"]) {
        expect(existsSync(join(runs, name, "scratch"))).toBe(false);
        expect(lsTree(join(runs, name, "evidence"))).toContain("index.jsonl");
      }
    },
    watchdog(0, 9),
  );

  test(
    "drive-scenarios names each unmet scenario, its first unmet step and its evidence",
    async () => {
      const { at, runs } = realWorld({
        "read-only": unmetScenario,
        "with-environment": environmentScenario,
      });
      const ran = await viaKernelFreeCheck(at, [
        "drive-scenarios",
        "verify/scenario-settings.json",
        runs,
      ]);
      expect(ran.exit).toBe(3);
      expect(ran.stdout).toBe("");
      const evidence = join(
        runs,
        "read-only",
        "evidence",
        "read-only-command",
        "show-known-planet.json",
      );
      expect(ran.stderr).toBe(
        [
          `unmet read-only: first unmet step show-known-planet at result.causeCode. Evidence: ${evidence}`,
          "met with-environment: 2 steps met.",
          `1 of 2 scenarios met. Stations: 2 swept, 0 driven, 11 owed. Summary: ${join(runs, "summary.json")}.`,
          "",
        ].join("\n"),
      );
      expect(existsSync(evidence)).toBe(true);
    },
    watchdog(0, 9),
  );
});
