import { afterAll, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  causeOf,
  changingScenario,
  field,
  fixture,
  helper,
  readJson,
  releaseWorlds,
  runFolder,
  scenarioFile,
  watchdog,
  world,
} from "./harness.ts";

const rounds = 25;
afterAll(releaseWorlds);

test(
  "measure how an interrupted step stops",
  async () => {
    for (let round = 0; round < rounds; round += 1) {
      const at = world();
      const run = runFolder(at, "r1");
      const launched = await helper(at, [
        "launch",
        run,
        fixture(at, "notes-cli.ts"),
      ]);
      expect(causeOf(launched)).toBe("SUCCESS_COMPLETED");
      const times = join(at.folder, "times.txt");
      const ran = await helper(
        at,
        [
          "drive",
          run,
          scenarioFile(at, {
            ...changingScenario,
            steps: changingScenario.steps.filter(
              (step) => step.name === "interrupted-run",
            ),
          }),
        ],
        {
          ...at.env,
          NOTES_STATE: join(run, "scratch", "notes-state"),
          NOTES_TIMES: times,
        },
      );
      process.stdout.write(
        `MEASURE_STOP ${String(causeOf(ran))} ${JSON.stringify(field(readJson(join(run, "evidence", "changing-command", "interrupted-run.json")), "observed", "exitCode"))} ${readFileSync(times, "utf8").trim().replaceAll("\n", " ")}\n`,
      );
    }
  },
  watchdog(rounds * 2),
);
