import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { timingsPath } from "../../../scripts/planted-fault-shards.ts";
import { ownedFolders, write } from "../../support/fixture-files.ts";
import { processWatchdog, spawnBounded } from "../../support/process.ts";
import {
  type Job,
  jobOf,
  type Step,
  workflowOf,
  workflowText,
} from "../../support/workflows.ts";

const makeFolder = ownedFolders();
const workflowFile = "fault-timings.yml";

const job = (name: string): Job => jobOf(workflowFile, name);

function updatePrStep(): Step {
  const step = job("update-pr").steps.find((each) => each.id === "update-pr");
  if (step === undefined)
    throw new Error(`${workflowFile} update-pr has no step with id update-pr.`);
  return step;
}

describe("the scheduled fault-timings workflow", () => {
  test("triggers on a weekly schedule and workflow_dispatch with a concurrency group", () => {
    const workflow = workflowOf(workflowFile);

    expect(Object.keys(workflow.on).toSorted()).toEqual([
      "schedule",
      "workflow_dispatch",
    ]);
    const schedule = workflow.on.schedule;
    expect(Array.isArray(schedule)).toBe(true);
    expect(
      (schedule as readonly { readonly cron?: string }[]).length,
    ).toBeGreaterThanOrEqual(1);
    expect(workflow.concurrency?.group).toBeTruthy();
    expect(workflow.concurrency?.["cancel-in-progress"]).toBe(false);
    expect(workflow.permissions).toEqual({});
  });

  test("measure runs a 4-shard matrix with empty permissions, no secrets, and no --tooling-changed-since", () => {
    const measure = job("measure");

    expect(measure["runs-on"]).toBe("ubuntu-latest");
    expect(measure["timeout-minutes"]).toBeGreaterThanOrEqual(15);
    expect(measure.permissions).toEqual({});
    expect(measure.strategy).toEqual({
      "fail-fast": false,
      matrix: { shard: [1, 2, 3, 4] },
    });

    const measureText = JSON.stringify(measure);
    expect(measureText).not.toContain("secrets.");
    expect(measure.outputs?.sha).toBe("${{ steps.measured-ref.outputs.sha }}");

    const checkoutStep = measure.steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkoutStep?.with).toEqual({
      ref: "main",
      "fetch-depth": 0,
      "persist-credentials": false,
    });

    const replayStep = measure.steps.find((step) =>
      step.run?.includes("fault-replay"),
    );
    expect(replayStep?.run).toContain("--shard ${{ matrix.shard }}/4");
    expect(replayStep?.run).toContain(
      '--update-timings="$RUNNER_TEMP/fault-timings"',
    );
    expect(replayStep?.run).not.toContain("--tooling-changed-since");

    const uploadStep = measure.steps.find((step) =>
      step.uses?.startsWith("actions/upload-artifact@"),
    );
    expect(uploadStep?.with).toEqual({
      name: "fault-timings-${{ matrix.shard }}",
      path: "${{ runner.temp }}/fault-timings/",
    });
  });

  test("update-pr needs measure, restricts permissions to contents and pull-requests write, and mints the App token", () => {
    const updatePr = job("update-pr");

    expect(updatePr.needs).toEqual(["measure"]);
    expect(updatePr["runs-on"]).toBe("ubuntu-latest");
    expect(updatePr.permissions).toEqual({
      contents: "write",
      "pull-requests": "write",
    });

    const checkoutStep = updatePr.steps.find((step) =>
      step.uses?.startsWith("actions/checkout@"),
    );
    expect(checkoutStep?.with).toEqual({
      ref: "${{ needs.measure.outputs.sha }}",
      "persist-credentials": false,
    });

    const mergeIndex = updatePr.steps.findIndex((step) =>
      step.run?.includes("fault-replay merge-timings"),
    );
    const tokenIndex = updatePr.steps.findIndex((step) =>
      step.uses?.startsWith("actions/create-github-app-token@"),
    );
    expect(mergeIndex).toBeGreaterThan(-1);
    expect(tokenIndex).toBeGreaterThan(mergeIndex);

    const tokenStep = updatePr.steps[tokenIndex];
    expect(tokenStep?.if).toBe("steps.changes.outputs.changed == 'true'");
    expect(tokenStep?.with).toEqual({
      "app-id": 5965055,
      "private-key": "${{ secrets.TIMINGS_APP_PRIVATE_KEY }}",
    });
  });

  test("update-pr delegates timing merges to fault-replay merge-timings without hardcoding the timings path or pushing to main", () => {
    const raw = workflowText(workflowFile);
    expect(raw).not.toContain(timingsPath);
    expect(raw).not.toMatch(/git add\s+(?:\.|-A|--all)\b/);

    const updatePr = job("update-pr");
    const mergeStep = updatePr.steps.find((step) =>
      step.run?.includes("fault-replay merge-timings"),
    );
    expect(mergeStep?.run).toContain("bun run fault-replay merge-timings");

    const prStep = updatePrStep();
    expect(prStep.if).toBe("steps.changes.outputs.changed == 'true'");
    expect(prStep.env?.BRANCH).toBe("chore/fault-replay-timings");
    expect(prStep.env?.BRANCH).not.toBe("main");
    expect(prStep.env?.BASE).toBe("main");
    expect(prStep.run).toContain("http.https://github.com/.extraheader=");
    expect(prStep.run).toContain(
      'push --force-with-lease origin "HEAD:refs/heads/$BRANCH"',
    );
    expect(prStep.run).not.toMatch(/git push\b[^\n]*\bmain\b/);
  });

  test(
    "skips opening a pull request and exits 0 when git status is clean",
    async () => {
      const folder = makeFolder("fault-timings-wf-noop-");
      const ghCalled = join(folder, "gh-called");
      const gitLog = join(folder, "git-log");
      write(
        folder,
        "bin/git",
        [
          "#!/bin/sh",
          'printf "%s\\n" "$*" >> "$STUB_GIT_LOG"',
          'if [ "$1" = "status" ]; then exit 0; fi',
          "exit 1",
          "",
        ].join("\n"),
      );
      write(
        folder,
        "bin/gh",
        ["#!/bin/sh", 'echo called > "$STUB_GH_CALLED"', "exit 1", ""].join(
          "\n",
        ),
      );
      chmodSync(join(folder, "bin/git"), 0o755);
      chmodSync(join(folder, "bin/gh"), 0o755);

      const script = updatePrStep().run ?? "";
      const run = await spawnBounded(["bash", "-e", "-c", script], {
        env: {
          PATH: `${join(folder, "bin")}${delimiter}${process.env.PATH ?? ""}`,
          BRANCH: "chore/fault-replay-timings",
          BASE: "main",
          GH_TOKEN: "stub-token",
          STUB_GIT_LOG: gitLog,
          STUB_GH_CALLED: ghCalled,
        },
      });

      expect(run.exit).toBe(0);
      expect(run.stdout).toContain("No fault timings changed");
      expect(existsSync(ghCalled)).toBe(false);
      expect(readFileSync(gitLog, "utf8").trim()).toBe("status --porcelain");
    },
    processWatchdog(1),
  );
});
