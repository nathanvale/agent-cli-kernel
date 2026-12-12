import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { command, contractFor } from "../../../kernel/src/kernel/index.ts";
import { runProcessOn } from "../../../kernel/src/kernel/lifecycle.ts";
import type { ProcessHost } from "../../../kernel/src/kernel/process-types.ts";
import { menuAddon } from "../../../kernel/src/addons/menu/index.ts";
import { emptyInput } from "../kernel-repair/shapes.ts";
import { spawnPtyBounded } from "../kernel-repair/swarm-process.ts";
import { exitBound } from "../lifecycle/harness.ts";
import { recordingHost, until } from "../lifecycle/recording-host.ts";
import {
  baseStations,
  menuCauses,
  pickFromMenu,
  waitingTerminal,
} from "../menu/menu-helpers.ts";
import { statusReportsIn } from "./status-reports.ts";
import { terminalStatus } from "agent-cli-kernel/terminal-status";

const menuCli = join(import.meta.dir, "../menu/fixtures/menu-cli.ts");
const root = { app: "doorway", title: "menu" };
const caseBound = exitBound * 2 + 5_000;

function choosingContract() {
  const choose = command({
    identity: "doorway.menu",
    route: ["menu"],
    summary: "Show a menu after reporting progress.",
    input: emptyInput,
    capabilities: { menu: true },
    notInteractiveCause: "DOMAIN_DOORWAY_NEEDS_TERMINAL",
    stations: baseStations("doorway.menu"),
    run: (_input, context) => {
      terminalStatus(context).working({ message: "Choosing.", progress: 40 });
      return pickFromMenu(context, {
        commandIdentity: "doorway.menu",
        rows: [{ label: "alpha", value: "val-alpha" }],
        onPicked: (value) => ({ message: `Picked ${value}.`, data: null }),
      });
    },
  });
  return contractFor({
    cli: "doorway",
    commands: [choose],
    causes: menuCauses,
    installedAddons: ["menu"],
  });
}

function menuRun() {
  const terminal = waitingTerminal();
  const recorder = recordingHost({ terminal: terminal.adapter });
  const host: ProcessHost = { ...recorder.host, stderrIsTerminal: true };
  const ran = runProcessOn(
    choosingContract(),
    { addons: { menu: menuAddon() } },
    () => host,
  )(["menu"]);
  const reports = () =>
    statusReportsIn(
      recorder.writes
        .filter((write) => write.stream === "stderr")
        .map((write) => write.text)
        .join(""),
    );
  return { terminal, recorder, ran, reports };
}

const choosing = { msg: "Choosing.", progress: "40" };

describe("the menu add-on reports terminal status while it waits", () => {
  test("a menu wait reports blocked with kind question, then working with the earlier msg and progress once a row is picked", async () => {
    const run = menuRun();
    await run.terminal.opened;
    expect(await until(() => run.reports().at(-1)?.state === "blocked")).toBe(
      true,
    );
    run.terminal.send("\r");
    expect(await run.ran).toBe(0);
    expect(run.reports()).toEqual([
      { state: "working", ...root },
      { state: "working", ...root, ...choosing },
      { state: "blocked", kind: "question", ...root },
      { state: "working", ...root, ...choosing },
      { state: "done", ...root },
    ]);
  });

  test("a stop signal while the menu waits ends with idle as the last status report and restores no working after it", async () => {
    const run = menuRun();
    await run.terminal.opened;
    expect(await until(() => run.reports().at(-1)?.state === "blocked")).toBe(
      true,
    );
    run.recorder.signal("SIGINT");
    expect(await until(() => run.recorder.exits.length > 0)).toBe(true);
    expect(run.recorder.exits).toEqual([130]);
    expect(run.reports()).toEqual([
      { state: "working", ...root },
      { state: "working", ...root, ...choosing },
      { state: "blocked", kind: "question", ...root },
      { state: "idle", ...root },
    ]);
  });

  test(
    "Ctrl-C at a menu on a real PTY ends with idle as the last status report",
    async () => {
      let sentInterrupt = false;
      const ran = await spawnPtyBounded([process.execPath, menuCli, "menu"], {
        boundMilliseconds: caseBound,
        onOutput(output, terminal) {
          if (!sentInterrupt && output.includes("state=blocked")) {
            sentInterrupt = true;
            terminal.write("\x03");
          }
        },
      });
      expect(ran.exitCode).toBe(130);
      expect(statusReportsIn(ran.output)).toEqual([
        { state: "working", ...root },
        { state: "blocked", kind: "question", ...root },
        { state: "idle", ...root },
      ]);
    },
    caseBound,
  );
});
