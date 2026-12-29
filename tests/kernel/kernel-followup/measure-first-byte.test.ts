import { afterAll, beforeAll, expect, test } from "bun:test";
import { readFile, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { processWatchdog } from "../kernel-repair/swarm-process.ts";
import { materialiseKf, runKf } from "./harness.ts";

const rounds = 40;
let entry = "";
beforeAll(async () => {
  entry = await materialiseKf();
});
afterAll(async () => {
  await rm(join(dirname(entry), "../../../.."), {
    recursive: true,
    force: true,
  });
});

for (const scenario of ["watch", "programs-apply"] as const)
  test(
    `measure ${scenario} first byte`,
    async () => {
      for (let round = 0; round < rounds; round += 1) {
        const times = join(dirname(entry), `times-${scenario}-${round}.txt`);
        const run = await runKf(
          entry,
          scenario,
          [
            scenario === "watch" ? "watch" : "apply",
            "--deadline-ms",
            "300",
            "--json",
          ],
          {
            KF_PROOF: "completed",
            KF_SETTLE: "throw",
            KF_WAIT: "2000",
            KF_TIMES: times,
          },
        );
        const seen = await readFile(times, "utf8").catch(() => "");
        process.stdout.write(
          `MEASURE_KF ${scenario} received=${run.firstByteAt} start=${run.startAt} first=${run.firstByte} ${seen.trim().replaceAll("\n", " ")}\n`,
        );
        expect(run.exit).toBe(3);
      }
    },
    processWatchdog(rounds),
  );
