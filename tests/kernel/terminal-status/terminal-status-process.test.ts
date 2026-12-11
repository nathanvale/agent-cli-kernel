import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { ownedFolders } from "../../support/fixture-files.ts";
import {
  spawnBounded,
  spawnPtyBounded,
} from "../kernel-repair/swarm-process.ts";
import { exitBound } from "../lifecycle/harness.ts";
import { relayBytes } from "./terminal-status-contract.ts";
import { osc7501Count, statusReportsIn } from "./status-reports.ts";

const statusCli = join(import.meta.dir, "fixtures/terminal-status-cli.ts");
const folder = ownedFolders();
const caseBound = exitBound * 2 + 5_000;
const stdoutToFile = 'exec "$0" "$@" > "$TALLY_STDOUT"';

function cleanEnvironment(
  extra: Readonly<Record<string, string>> = {},
): Readonly<Record<string, string>> {
  const kept: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env))
    if (value !== undefined && name !== "NO_OSC_STATUS") kept[name] = value;
  return { ...kept, ...extra };
}

async function onPtyWithStdoutInFile(
  argv: readonly string[],
  extra: Readonly<Record<string, string>> = {},
) {
  const stdoutFile = join(folder("terminal-status-pty"), "stdout.txt");
  const ran = await spawnPtyBounded(
    ["/bin/sh", "-c", stdoutToFile, process.execPath, statusCli, ...argv],
    { env: cleanEnvironment({ ...extra, TALLY_STDOUT: stdoutFile }) },
  );
  return { ...ran, stdout: readFileSync(stdoutFile, "utf8") };
}

describe("terminal status from a real CLI", () => {
  test(
    "on a PTY with stdout redirected to a file, the CLI writes working then done on the PTY",
    async () => {
      const ran = await onPtyWithStdoutInFile(["site", "build"]);
      expect(ran.exitCode).toBe(0);
      expect(ran.stdout).toContain("Built.");
      expect(osc7501Count(ran.stdout)).toBe(0);
      expect(statusReportsIn(ran.output)).toEqual([
        { state: "working", app: "tally", title: "site build" },
        { state: "done", app: "tally", title: "site build" },
      ]);
    },
    caseBound,
  );

  test(
    "the same CLI on a PTY with NO_OSC_STATUS=1 in its environment writes zero OSC 7501 bytes",
    async () => {
      const ran = await onPtyWithStdoutInFile(["site", "build"], {
        NO_OSC_STATUS: "1",
      });
      expect(ran.exitCode).toBe(0);
      expect(ran.stdout).toContain("Built.");
      expect(osc7501Count(ran.output)).toBe(0);
    },
    caseBound,
  );

  test(
    "the same CLI over pipes writes zero OSC 7501 bytes",
    async () => {
      const ran = await spawnBounded(
        [process.execPath, statusCli, "site", "build"],
        { env: cleanEnvironment() },
      );
      expect(ran.exit).toBe(0);
      expect(ran.stdout).toContain("Built.");
      expect(osc7501Count(ran.stdout + ran.stderr)).toBe(0);
    },
    caseBound,
  );

  test(
    "a raw passthrough command on a PTY writes nothing from the kernel and its program's bytes pass identical",
    async () => {
      const ran = await onPtyWithStdoutInFile(["relay"]);
      expect(ran.stdout).toBe(relayBytes);
      expect(ran.output).toContain("Relay declined.");
      expect(osc7501Count(ran.output)).toBe(0);
    },
    caseBound,
  );

  test(
    "a command on a PTY with every stream on the terminal still reports",
    async () => {
      const ran = await spawnPtyBounded(
        [process.execPath, statusCli, "site", "build"],
        { env: cleanEnvironment() },
      );
      expect(ran.exitCode).toBe(0);
      expect(statusReportsIn(ran.output).map((report) => report.state)).toEqual(
        ["working", "done"],
      );
    },
    caseBound,
  );

  test.each([
    ["--help"],
    ["--version"],
    ["--discover"],
    ["site build --bogus"],
  ])(
    "navigation or a usage refusal on a PTY writes nothing: %s",
    async (words) => {
      const ran = await spawnPtyBounded(
        [process.execPath, statusCli, ...words.split(" ")],
        { env: cleanEnvironment() },
      );
      expect(ran.output.trim()).not.toBe("");
      expect(osc7501Count(ran.output)).toBe(0);
    },
    caseBound,
  );
});
