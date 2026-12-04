import { describe, expect, test } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { ownedFolders, write } from "../../support/fixture-files.ts";
import { processWatchdog, spawnBounded } from "../../support/process.ts";
import {
  type Job,
  jobOf,
  type Step,
  workflowOf,
} from "../../support/workflows.ts";

const makeFolder = ownedFolders();
const workflowFile = "linux-nightly.yml";
const repository = "nathanvale/agent-cli-kernel";

const job = (name: string): Job => jobOf(workflowFile, name);

function gateStep(): Step {
  const step = job("nightly-gate").steps.find((each) => each.id === "gate");
  if (step === undefined)
    throw new Error(`${workflowFile} nightly-gate has no step with id gate.`);
  return step;
}

type GateRunOptions = {
  readonly eventName: string;
  readonly headSha: string;
  readonly ghStdout?: string;
  readonly ghStderr?: string;
  readonly ghExit?: number;
};

type GateRunResult = {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly replay: string | undefined;
  readonly ghArgs: string[];
};

function parseReplayOutput(content: string): string | undefined {
  const match = /^replay=(.*)$/m.exec(content);
  return match?.[1];
}

async function runGate(options: GateRunOptions): Promise<GateRunResult> {
  const folder = makeFolder("ack-249-gate-");
  const outputPath = join(folder, "github-output");
  const argsPath = join(folder, "gh-args");
  const stdoutPath = join(folder, "gh-stdout");
  const stderrPath = join(folder, "gh-stderr");
  writeFileSync(outputPath, "");
  writeFileSync(stdoutPath, options.ghStdout ?? "");
  writeFileSync(stderrPath, options.ghStderr ?? "");
  write(
    folder,
    "bin/gh",
    [
      "#!/bin/sh",
      'printf "%s\\n" "$@" > "$STUB_GH_ARGS"',
      'cat "$STUB_GH_STDOUT"',
      'cat "$STUB_GH_STDERR" >&2',
      `exit ${options.ghExit ?? 0}`,
      "",
    ].join("\n"),
  );
  chmodSync(join(folder, "bin/gh"), 0o755);

  const script = gateStep().run ?? "";
  const run = await spawnBounded(["bash", "-e", "-c", script], {
    env: {
      PATH: `${join(folder, "bin")}${delimiter}${process.env.PATH ?? ""}`,
      EVENT_NAME: options.eventName,
      HEAD_SHA: options.headSha,
      GH_REPO: repository,
      GH_TOKEN: "stub-token",
      GITHUB_OUTPUT: outputPath,
      STUB_GH_ARGS: argsPath,
      STUB_GH_STDOUT: stdoutPath,
      STUB_GH_STDERR: stderrPath,
    },
  });

  const output = readFileSync(outputPath, "utf8");
  const rawArgs = existsSync(argsPath)
    ? readFileSync(argsPath, "utf8").trim()
    : "";
  const ghArgs = rawArgs === "" ? [] : rawArgs.split("\n");

  return {
    exit: run.exit,
    stdout: run.stdout,
    stderr: run.stderr,
    replay: parseReplayOutput(output),
    ghArgs,
  };
}

function hexSha(seed: number): string {
  const digit = (seed % 16).toString(16);
  const tail = seed.toString(16).padStart(8, "0");
  return `${digit.repeat(32)}${tail}`;
}

describe("the nightly gate in Linux nightly", () => {
  test("nightly-gate holds only actions: read and contents: read permissions, has a time limit, and uses no cache", () => {
    const workflow = workflowOf(workflowFile);
    const gate = job("nightly-gate");

    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(gate.permissions).toEqual({
      actions: "read",
      contents: "read",
    });
    expect(gate["timeout-minutes"]).toBeGreaterThanOrEqual(1);
    expect(gate["timeout-minutes"]).toBeLessThanOrEqual(60);
    expect(gate.outputs).toEqual({
      replay: "${{ steps.gate.outputs.replay }}",
    });
    expect(
      gate.steps.some((step) => step.uses?.startsWith("actions/cache")),
    ).toBe(false);
  });

  test("fault-replay-all needs nightly-gate and runs unless replay is exactly false", () => {
    const replay = job("fault-replay-all");

    expect(replay.needs).toBe("nightly-gate");
    expect(replay.if).toContain("needs.nightly-gate.outputs.replay != 'false'");
  });

  test("fault-replay-all runs even when nightly-gate failed or timed out, unless the run was cancelled", () => {
    const replay = job("fault-replay-all");

    expect(replay.if).toBe(
      "${{ !cancelled() && needs.nightly-gate.outputs.replay != 'false' }}",
    );
  });

  test("nightly-gate passes event, head sha, repository and token to its gate step", () => {
    const step = gateStep();

    expect(step.env).toEqual({
      EVENT_NAME: "${{ github.event_name }}",
      HEAD_SHA: "${{ github.sha }}",
      GH_REPO: "${{ github.repository }}",
      GH_TOKEN: "${{ github.token }}",
    });
  });

  test(
    "a scheduled run on an unchanged main sets replay=false and names the matched run",
    async () => {
      const sha = hexSha(1);
      const runId = 987654321;
      const runUrl = `https://github.com/${repository}/actions/runs/${runId}`;
      const result = await runGate({
        eventName: "schedule",
        headSha: sha,
        ghStdout: JSON.stringify([
          { databaseId: runId, headSha: sha, url: runUrl },
        ]),
      });

      expect(result.exit).toBe(0);
      expect(result.replay).toBe("false");
      expect(result.stdout).toContain(String(runId));
      expect(result.stdout).toContain(runUrl);
      expect(result.stdout).toContain(sha);
      expect(result.ghArgs).toEqual([
        "run",
        "list",
        "--repo",
        repository,
        "--workflow",
        workflowFile,
        "--branch",
        "main",
        "--event",
        "schedule",
        "--status",
        "success",
        "--limit",
        "1",
        "--json",
        "databaseId,headSha,url",
      ]);
    },
    processWatchdog(1),
  );

  test(
    "a scheduled run on a changed main sets replay=true",
    async () => {
      const headSha = hexSha(2);
      const previousSha = hexSha(1);
      const result = await runGate({
        eventName: "schedule",
        headSha,
        ghStdout: JSON.stringify([
          {
            databaseId: 12345,
            headSha: previousSha,
            url: `https://github.com/${repository}/actions/runs/12345`,
          },
        ]),
      });

      expect(result.exit).toBe(0);
      expect(result.replay).toBe("true");
      expect(result.stdout).toContain(headSha);
      expect(result.stdout).toContain(previousSha);
    },
    processWatchdog(1),
  );

  test(
    "a scheduled run with no earlier successful run sets replay=true",
    async () => {
      const result = await runGate({
        eventName: "schedule",
        headSha: hexSha(3),
        ghStdout: "[]",
      });

      expect(result.exit).toBe(0);
      expect(result.replay).toBe("true");
    },
    processWatchdog(1),
  );

  test(
    "a scheduled run replays when gh returns an API error",
    async () => {
      const result = await runGate({
        eventName: "schedule",
        headSha: hexSha(4),
        ghStderr: "HTTP 503: Service Unavailable\n",
        ghExit: 1,
      });

      expect(result.exit).toBe(0);
      expect(result.replay).toBe("true");
    },
    processWatchdog(1),
  );

  test(
    "a scheduled run replays on an empty answer, invalid JSON, or missing headSha",
    async () => {
      const sha = hexSha(5);
      for (const payload of [
        "",
        "not json",
        "{}",
        JSON.stringify([{ databaseId: 100 }]),
        JSON.stringify([{ databaseId: 100, headSha: "" }]),
        JSON.stringify([{ databaseId: 100, headSha: null }]),
      ]) {
        const result = await runGate({
          eventName: "schedule",
          headSha: sha,
          ghStdout: payload,
        });
        expect(result.exit).toBe(0);
        expect(result.replay).toBe("true");
      }
    },
    processWatchdog(6),
  );

  test(
    "non-schedule events and an empty head sha always replay even when the latest run matches",
    async () => {
      const sha = hexSha(6);
      const matchingPayload = JSON.stringify([
        {
          databaseId: 200,
          headSha: sha,
          url: `https://github.com/${repository}/actions/runs/200`,
        },
      ]);

      for (const eventName of [
        "workflow_dispatch",
        "pull_request",
        "push",
        "",
      ]) {
        const result = await runGate({
          eventName,
          headSha: sha,
          ghStdout: matchingPayload,
        });
        expect(result.exit).toBe(0);
        expect(result.replay).toBe("true");
        expect(result.ghArgs).toEqual([]);
      }

      const emptyHead = await runGate({
        eventName: "schedule",
        headSha: "",
        ghStdout: JSON.stringify([{ databaseId: 201, headSha: "" }]),
      });
      expect(emptyHead.exit).toBe(0);
      expect(emptyHead.replay).toBe("true");
    },
    processWatchdog(5),
  );

  test(
    "generated sha pairs skip only on schedule with an exact head match and replay on every mismatch",
    async () => {
      const pairs = [
        { head: hexSha(10), previous: hexSha(10), runId: 7001, skip: true },
        { head: hexSha(11), previous: hexSha(11), runId: 7002, skip: true },
        { head: hexSha(12), previous: hexSha(13), runId: 7003, skip: false },
        { head: hexSha(14), previous: hexSha(15), runId: 7004, skip: false },
      ];

      for (const entry of pairs) {
        const result = await runGate({
          eventName: "schedule",
          headSha: entry.head,
          ghStdout: JSON.stringify([
            {
              databaseId: entry.runId,
              headSha: entry.previous,
              url: `https://github.com/${repository}/actions/runs/${entry.runId}`,
            },
          ]),
        });
        expect(result.exit).toBe(0);
        expect(result.replay).toBe(entry.skip ? "false" : "true");
        if (entry.skip) expect(result.stdout).toContain(String(entry.runId));
      }
    },
    processWatchdog(4),
  );
});
