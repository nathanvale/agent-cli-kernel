import { afterAll, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { pidPresent, waitGone } from "../../support/signal.ts";
import {
  causeOf,
  field,
  helper,
  killInGroup,
  readJson,
  releaseWorlds,
  runFolder,
  scenarioFile,
  watchdog,
  world,
} from "./harness.ts";

afterAll(releaseWorlds);

const slowStop = 900;
const stepLimit = 2_000;
const frozenMacAllowance = 6_000;
const reapBound = 3_000;
const slow = `process.on("SIGTERM", () => setTimeout(() => process.exit(143), ${String(slowStop)})); setInterval(() => {}, 1000);`;
const deaf = `process.on("SIGTERM", () => {}); require("node:fs").appendFileSync(process.argv.at(-1), process.pid + " "); setInterval(() => {}, 1000);`;
const deafWithChild = `${deaf} Bun.spawn([process.execPath, "-e", process.argv.at(-2), process.argv.at(-1)]);`;

function step(name: string, argv: readonly string[]) {
  return {
    name,
    runner: "bun",
    timeoutMilliseconds: stepLimit,
    argv: ["-e", ...argv],
    expect: { exitCode: 143, timedOut: true, stdout: "" },
  };
}

test(
  "a program that stops slowly keeps its exit code, and one that never stops is killed with its child, on time",
  async () => {
    const at = world();
    const run = runFolder(at, "r1");
    const launched = await helper(at, ["launch", run, at.example]);
    expect(causeOf(launched)).toBe("SUCCESS_COMPLETED");
    const pids = join(run, "scratch", "pids");
    const started = () =>
      existsSync(pids)
        ? readFileSync(pids, "utf8").trim().split(" ").map(Number)
        : [];
    try {
      const from = performance.now();
      const ran = await helper(at, [
        "drive",
        run,
        scenarioFile(at, {
          schema: "verify-scenario/1",
          feature: "slow-stop",
          steps: [
            step("slow", [slow]),
            step("deaf", [deafWithChild, deaf, pids]),
          ],
        }),
      ]);
      const elapsed = performance.now() - from;
      expect(field(JSON.parse(ran.stdout), "message")).toContain(
        "1 of 2 steps unmet. First: deaf, unmet at exitCode.",
      );
      expect(
        field(
          readJson(join(run, "evidence", "slow-stop", "deaf.json")),
          "observed",
        ),
      ).toMatchObject({
        exitCode: null,
        timedOut: true,
        terminationConfirmed: true,
      });
      expect(started()).toHaveLength(2);
      for (const pid of started())
        expect(
          await waitGone(() => pidPresent(pid), reapBound),
          `Program ${String(pid)} still answers ${String(reapBound)} ms after the drive ended.`,
        ).toBe(true);
      expect(elapsed).toBeLessThan(
        2 * stepLimit + slowStop + 2_000 + frozenMacAllowance,
      );
    } finally {
      const [group] = started();
      for (const pid of started()) killInGroup(pid, group);
    }
  },
  watchdog(2),
);
