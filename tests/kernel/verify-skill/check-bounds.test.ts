import { afterAll, describe, expect, test } from "bun:test";
import { readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  defaultLimits,
  processRunner,
} from "../../../skills/verify-cli/process-runner.ts";
import {
  scenarioTimeLimit,
  targetLimits,
} from "../../../skills/verify-cli/helper/place.ts";
import {
  listenForStops,
  probeFailures,
} from "../../../skills/verify-cli/verify.ts";
import { spawnBounded } from "../kernel-repair/swarm-process.ts";
import { goneWithin, processGroup } from "../lifecycle/harness.ts";
import {
  checkBound,
  checkEntry,
  field,
  fixture,
  fixtures,
  helperBound,
  ledgerHolds,
  ledgeredPid,
  parsed,
  releaseWorlds,
  watchdog,
  world,
} from "./harness.ts";

afterAll(releaseWorlds);

// Platform: a pipe holds 65,536 bytes on macOS and on Linux (pipe(7)), so a
// check that exits before its write drains leaves at most this much behind.
const pipeCapacity = 65_536;
const readAfterCheckWaitsOrExits =
  'mkfifo "$4" && "$0" --preload "$3" "$1" findings "$2" --json 3>"$4" | { read -r _ <"$4"; cat; }';

function ledgeredValue(ledger: string, prefix: string): number | undefined {
  try {
    const line = readFileSync(ledger, "utf8")
      .split("\n")
      .find((entry) => entry.startsWith(prefix));
    const pid = Number(line?.slice(prefix.length));
    return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
  } catch {
    return undefined;
  }
}

function killInGroup(pid: number | undefined, group: number | undefined): void {
  if (pid === undefined || group === undefined || processGroup(pid) !== group)
    return;
  try {
    process.kill(pid, "SIGKILL");
  } catch (error) {
    if (field(error, "code") !== "ESRCH") throw error;
  }
}

describe("the check's own bounds", () => {
  test(
    "an envelope over 64 KiB reaches a slow reader whole",
    async () => {
      const at = world();
      const ran = await spawnBounded(
        [
          "sh",
          "-c",
          readAfterCheckWaitsOrExits,
          process.execPath,
          checkEntry,
          fixture(at, "loud-cli.ts"),
          fixture(at, "stdout-wait-preload.ts"),
          join(at.folder, "check-waiting"),
        ],
        {
          cwd: at.repo,
          env: at.env,
          boundMilliseconds: checkBound,
          processGroup: true,
        },
      );
      expect(ran.stdout.length).toBeGreaterThan(pipeCapacity);
      const findings = field(parsed(ran.stdout), "result", "data", "findings");
      expect(Array.isArray(findings) ? findings.length : 0).toBeGreaterThan(0);
    },
    watchdog(0, 1),
  );

  test(
    "a child's output is kept up to the check's output limit, cut on a whole character, and output past it is flagged truncated",
    async () => {
      const spawn = processRunner(process.env, {
        ...defaultLimits,
        outputBytes: 10,
      }).spawn;
      const seen = async (bytes: number, tail = "") => {
        const ran = await spawn(
          [
            "-e",
            `process.stdout.write('x'.repeat(${String(bytes)}) + ${JSON.stringify(tail)})`,
          ],
          fixtures,
          helperBound,
        );
        return {
          exitCode: ran.exitCode,
          stdout: ran.stdout,
          truncated: ran.truncated,
        };
      };
      expect(await seen(10)).toEqual({
        exitCode: 0,
        stdout: "x".repeat(10),
        truncated: false,
      });
      expect(await seen(11)).toEqual({
        exitCode: 0,
        stdout: "x".repeat(10),
        truncated: true,
      });
      expect(await seen(8, "\u20ac")).toEqual({
        exitCode: 0,
        stdout: "x".repeat(8),
        truncated: true,
      });
      expect(await seen(7, "\u20ac")).toEqual({
        exitCode: 0,
        stdout: `${"x".repeat(7)}\u20ac`,
        truncated: false,
      });
    },
    watchdog(4),
  );

  test(
    "a raw probe whose output splits a multibyte character at the target output limit matches the helper's capture",
    async () => {
      const at = world();
      const target = join(at.repo, "split-character-cli.ts");
      writeFileSync(
        target,
        `process.stdout.write("x".repeat(${String(targetLimits.outputLimitBytes - 1)}) + "\\u20ac");\n`,
      );
      const failures = await probeFailures(
        processRunner(at.env).spawn,
        target,
        at.repo,
        { ...defaultLimits, commandMilliseconds: helperBound },
      );
      expect(failures).toEqual([]);
    },
    watchdog(2, 1),
  );

  test(
    "a pipe a grandchild holds open is let go once the grace after the child's end runs out",
    async () => {
      const at = world();
      const ledger = join(at.folder, "holder-ledger");
      const started = performance.now();
      try {
        const ran = await processRunner(at.env, {
          ...defaultLimits,
          graceMilliseconds: 300,
        }).spawn(
          [join(fixtures, "holder-cli.ts"), ledger],
          fixtures,
          helperBound,
        );
        expect({ exitCode: ran.exitCode, timedOut: ran.timedOut }).toEqual({
          exitCode: 0,
          timedOut: false,
        });
        expect(performance.now() - started).toBeLessThan(10_000);
      } finally {
        const pid = ledgeredValue(ledger, "pid ");
        killInGroup(pid, pid);
      }
    },
    watchdog(1),
  );

  test(
    "a child that ends before its limit is not timed out while a grandchild still holds its pipe",
    async () => {
      const at = world();
      const ledger = join(at.folder, "holder-ledger");
      try {
        const ran = await processRunner(at.env, {
          ...defaultLimits,
          graceMilliseconds: 5_000,
        }).spawn([join(fixtures, "holder-cli.ts"), ledger], fixtures, 2_000);
        expect({ exitCode: ran.exitCode, timedOut: ran.timedOut }).toEqual({
          exitCode: 0,
          timedOut: false,
        });
      } finally {
        const pid = ledgeredValue(ledger, "pid ");
        killInGroup(pid, pid);
      }
    },
    watchdog(1),
  );

  test(
    "a child's stdin is closed to it, never the check's own",
    async () => {
      const driver = Bun.spawn(
        [process.execPath, join(fixtures, "stdin-cli.ts")],
        { cwd: fixtures, stdin: "pipe", stdout: "pipe", stderr: "pipe" },
      );
      const timer = setTimeout(() => driver.kill("SIGKILL"), helperBound);
      const stdout = await new Response(driver.stdout).text();
      await driver.exited;
      clearTimeout(timer);
      expect(stdout).toBe("device");
    },
    watchdog(1),
  );

  test(
    "a child that runs past its limit is stopped with the processes it started",
    async () => {
      const at = world();
      const ledger = join(at.folder, "hanging-ledger");
      const ran = await processRunner(at.env, {
        ...defaultLimits,
        graceMilliseconds: 300,
      }).spawn([join(fixtures, "hanging-cli.ts"), ledger], fixtures, 1_000);
      const pid = ledgeredPid(ledger);
      const gone = await goneWithin(pid, 2_000);
      if (!gone) process.kill(pid, "SIGKILL");
      expect({ timedOut: ran.timedOut, gone }).toEqual({
        timedOut: true,
        gone: true,
      });
    },
    watchdog(1),
  );

  test(
    "a stop signal ends each child at once, and kills it when the grace runs out",
    async () => {
      const at = world();
      const ledger = join(at.folder, "stop-ledger");
      const ran = await spawnBounded(
        [process.execPath, join(fixtures, "stop-cli.ts"), ledger],
        { cwd: fixtures, env: at.env, boundMilliseconds: helperBound },
      );
      const seen = parsed(ran.stdout);
      expect(field(seen, "signal")).toBe("SIGKILL");
      expect(Number(field(seen, "milliseconds"))).toBeLessThan(5_000);
    },
    watchdog(1),
  );

  test(
    "on the pinned Bun, a detached child leads its own process group, and stopping the group ends its grandchild",
    async () => {
      const at = world();
      const ledger = join(at.folder, "group-ledger");
      const running = processRunner(at.env, {
        ...defaultLimits,
        graceMilliseconds: 300,
      }).spawn([join(fixtures, "group-cli.ts"), ledger], fixtures, 2_000);
      let pid: number | undefined;
      let grandchild: number | undefined;
      let group: number | undefined;
      try {
        await ledgerHolds(ledger, "ready", helperBound);
        pid = ledgeredPid(ledger);
        grandchild = ledgeredValue(ledger, "grandchild ");
        group = processGroup(pid);
        const ran = await running;
        expect({
          group,
          timedOut: ran.timedOut,
          grandchildGone:
            grandchild !== undefined && (await goneWithin(grandchild, 2_000)),
        }).toEqual({ group: pid, timedOut: true, grandchildGone: true });
      } finally {
        await running.catch(() => undefined);
        const recordedPid = pid ?? ledgeredValue(ledger, "pid ");
        const recordedGrandchild =
          grandchild ?? ledgeredValue(ledger, "grandchild ");
        const expectedGroup = group ?? recordedPid;
        killInGroup(recordedGrandchild, expectedGroup);
        killInGroup(recordedPid, expectedGroup);
      }
    },
    watchdog(1),
  );

  test(
    "a reader that closes the check's stdout early still gets the check's stderr and exit code, on the pinned Bun",
    async () => {
      const at = world();
      const code = join(at.folder, "closed-pipe-exit");
      const stderr = join(at.folder, "closed-pipe-stderr");
      await spawnBounded(
        [
          "/bin/sh",
          "-c",
          `{ "$0" "$1" 2>"$2"; echo $? >"$3"; } | head -c 1 >/dev/null`,
          process.execPath,
          join(fixtures, "closed-pipe-cli.ts"),
          stderr,
          code,
        ],
        { cwd: fixtures, boundMilliseconds: helperBound },
      );
      expect({
        code: (await Bun.file(code).text()).trim(),
        stderr: await Bun.file(stderr).text(),
      }).toEqual({ code: "3", stderr: "after the closed pipe\n" });
    },
    watchdog(1),
  );

  test("only a command other than forensics forwards a stop to its children; forensics keeps the default stop", () => {
    const heard = (argv: readonly string[]) => {
      let calls = 0;
      listenForStops(argv, {
        forwardStops: () => {
          calls += 1;
        },
      });
      return calls;
    };
    expect([
      heard(["forensics", "run", "/r"]),
      heard(["ready", "src/cli.ts"]),
      heard([]),
    ]).toEqual([0, 1, 1]);
  });

  test("the check gives drive more time than the longest scenario the helper admits, with its grace", () => {
    expect(defaultLimits.driveMilliseconds).toBeGreaterThan(
      scenarioTimeLimit + defaultLimits.graceMilliseconds,
    );
  });

  test("the check listens for SIGTERM and SIGINT, and for nothing else", () => {
    const heard: string[] = [];
    processRunner(process.env, defaultLimits).forwardStops((signal) =>
      heard.push(signal),
    );
    expect(heard).toEqual(["SIGTERM", "SIGINT"]);
  });
});
