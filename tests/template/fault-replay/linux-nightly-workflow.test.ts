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
const weekSeconds = 604_800;
const fixedNowEpoch = 1_798_361_861;

const job = (name: string): Job => jobOf(workflowFile, name);

function gateStep(): Step {
  const step = job("nightly-gate").steps.find((each) => each.id === "gate");
  if (step === undefined)
    throw new Error(`${workflowFile} nightly-gate has no step with id gate.`);
  return step;
}

type StubJob = { readonly name: string; readonly conclusion: string | null };

type StubJobsResponse =
  | { readonly kind: "jobs"; readonly jobs: readonly StubJob[] }
  | { readonly kind: "raw"; readonly stdout: string }
  | { readonly kind: "error"; readonly stderr: string; readonly exit: number };

type StubRun = {
  readonly databaseId: number;
  readonly createdAt: string;
  readonly conclusion: string;
  readonly event: string;
  readonly headSha?: string;
  readonly url?: string;
  readonly jobs?: StubJobsResponse;
};

type GateRunOptions = {
  readonly eventName: string;
  readonly headSha: string;
  readonly nowEpoch?: number;
  readonly runs?: readonly StubRun[];
  readonly listRawStdout?: string;
  readonly listStderr?: string;
  readonly listExit?: number;
};

type GateRunResult = {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly replay: string | undefined;
  readonly ghCalls: readonly (readonly string[])[];
};

const isoAt = (epochSeconds: number): string =>
  new Date(epochSeconds * 1000).toISOString().replace(".000Z", "Z");

const shards = (conclusions: readonly (string | null)[]): StubJobsResponse => ({
  kind: "jobs",
  jobs: [
    { name: "nightly-gate", conclusion: "success" },
    ...conclusions.map((conclusion, index) => ({
      name: `fault-replay-all (${index + 1})`,
      conclusion,
    })),
  ],
});

const passJobs = shards(["success", "success", "success", "success"]);
const skipJobs = shards(["skipped", "skipped", "skipped", "skipped"]);
const failJobs = shards(["success", "failure", "success", "success"]);

function makeRun(
  databaseId: number,
  ageSeconds: number,
  options: {
    readonly event?: string;
    readonly conclusion?: string;
    readonly headSha?: string;
    readonly jobs?: StubJobsResponse;
  } = {},
): StubRun {
  return {
    databaseId,
    createdAt: isoAt(fixedNowEpoch - ageSeconds),
    conclusion: options.conclusion ?? "success",
    event: options.event ?? "schedule",
    ...(options.headSha !== undefined ? { headSha: options.headSha } : {}),
    url: `https://github.com/${repository}/actions/runs/${databaseId}`,
    jobs: options.jobs ?? passJobs,
  };
}

const ghStubScript = [
  "#!/bin/sh",
  'printf "%s\\n" "$*" >> "$STUB_GH_LOG"',
  'if [ "$1" = "run" ] && [ "$2" = "list" ]; then',
  '  [ "${STUB_GH_LIST_EXIT:-0}" -ne 0 ] && cat "$STUB_GH_LIST_STDERR" >&2 && exit "$STUB_GH_LIST_EXIT"',
  '  [ -f "$STUB_GH_LIST_RAW" ] && cat "$STUB_GH_LIST_RAW" && exit 0',
  '  ev=""; st=""; sha=""; lim=""; shift 2',
  '  while [ "$#" -gt 0 ]; do',
  '    case "$1" in',
  '      --event) ev="$2"; shift 2 ;; --status) st="$2"; shift 2 ;;',
  '      --commit) sha="$2"; shift 2 ;; --limit) lim="$2"; shift 2 ;;',
  "      --repo|--workflow|--branch|--json) shift 2 ;; *) shift ;;",
  "    esac",
  "  done",
  '  jq --arg ev "$ev" --arg st "$st" --arg sha "$sha" --arg lim "$lim" \'',
  '    map(select($ev == "" or .event == $ev))',
  '    | map(select($st == "" or $st == "completed" or .conclusion == $st))',
  '    | map(select($sha == "" or .headSha == null or .headSha == $sha))',
  '    | if $lim != "" then .[:($lim | tonumber)] else . end',
  '  \' "$STUB_GH_LIST_JSON"; exit 0',
  "fi",
  'if [ "$1" = "run" ] && [ "$2" = "view" ]; then',
  '  id="$3"',
  '  if [ -f "$STUB_GH_JOBS_DIR/$id.exit" ]; then',
  '    [ -f "$STUB_GH_JOBS_DIR/$id.stderr" ] && cat "$STUB_GH_JOBS_DIR/$id.stderr" >&2',
  '    exit "$(cat "$STUB_GH_JOBS_DIR/$id.exit")"',
  "  fi",
  '  [ -f "$STUB_GH_JOBS_DIR/$id.json" ] && cat "$STUB_GH_JOBS_DIR/$id.json" && exit 0',
  '  printf "missing stub jobs for run %s\\n" "$id" >&2; exit 1',
  "fi",
  'printf "unexpected gh call: %s\\n" "$*" >&2; exit 1',
  "",
].join("\n");

async function runGate(options: GateRunOptions): Promise<GateRunResult> {
  const folder = makeFolder("ack-r269-gate-");
  const outputPath = join(folder, "github-output");
  const logPath = join(folder, "gh-calls.log");
  const listJson = join(folder, "gh-list.json");
  const listRaw = join(folder, "gh-list.raw");
  const listStderr = join(folder, "gh-list.stderr");

  writeFileSync(outputPath, "");
  writeFileSync(listStderr, options.listStderr ?? "");
  if (options.listRawStdout !== undefined) {
    writeFileSync(listRaw, options.listRawStdout);
  } else {
    writeFileSync(
      listJson,
      JSON.stringify(
        (options.runs ?? []).map((run) => ({
          databaseId: run.databaseId,
          createdAt: run.createdAt,
          conclusion: run.conclusion,
          event: run.event,
          headSha: run.headSha ?? options.headSha,
          url: run.url,
        })),
      ),
    );
  }

  for (const run of options.runs ?? []) {
    const res = run.jobs ?? passJobs;
    switch (res.kind) {
      case "jobs":
        write(
          folder,
          `jobs/${run.databaseId}.json`,
          JSON.stringify({ jobs: res.jobs }),
        );
        break;
      case "raw":
        write(folder, `jobs/${run.databaseId}.json`, res.stdout);
        break;
      case "error":
        write(folder, `jobs/${run.databaseId}.exit`, String(res.exit));
        write(folder, `jobs/${run.databaseId}.stderr`, res.stderr);
        break;
      default: {
        const unhandled: never = res;
        throw new Error(`Unhandled jobs response: ${String(unhandled)}`);
      }
    }
  }

  write(folder, "bin/gh", ghStubScript);
  chmodSync(join(folder, "bin/gh"), 0o755);
  write(folder, "bin/date", '#!/bin/sh\nprintf "%s\\n" "$STUB_NOW_EPOCH"\n');
  chmodSync(join(folder, "bin/date"), 0o755);

  const run = await spawnBounded(["bash", "-e", "-c", gateStep().run ?? ""], {
    env: {
      PATH: `${join(folder, "bin")}${delimiter}${process.env.PATH ?? ""}`,
      EVENT_NAME: options.eventName,
      HEAD_SHA: options.headSha,
      GH_REPO: repository,
      GH_TOKEN: "stub-token",
      GITHUB_OUTPUT: outputPath,
      STUB_NOW_EPOCH: String(options.nowEpoch ?? fixedNowEpoch),
      STUB_GH_LOG: logPath,
      STUB_GH_LIST_JSON: listJson,
      STUB_GH_LIST_RAW: listRaw,
      STUB_GH_LIST_STDERR: listStderr,
      STUB_GH_LIST_EXIT: String(options.listExit ?? 0),
      STUB_GH_JOBS_DIR: join(folder, "jobs"),
    },
  });

  const rawLog = existsSync(logPath)
    ? readFileSync(logPath, "utf8").trim()
    : "";
  return {
    exit: run.exit,
    stdout: run.stdout,
    stderr: run.stderr,
    replay: /^replay=(.*)$/m.exec(readFileSync(outputPath, "utf8"))?.[1],
    ghCalls: rawLog === "" ? [] : rawLog.split("\n").map((l) => l.split(" ")),
  };
}

function expectReplay(
  result: GateRunResult,
  expected: "true" | "false",
  reason?: string,
): void {
  expect(result.exit).toBe(0);
  expect(result.replay).toBe(expected);
  if (reason !== undefined) expect(result.stdout).toContain(reason);
}

const runScheduled = (
  headSha: string,
  runs: readonly StubRun[],
): Promise<GateRunResult> => runGate({ eventName: "schedule", headSha, runs });

const hexSha = (seed: number): string =>
  `${(seed % 16).toString(16).repeat(32)}${seed.toString(16).padStart(8, "0")}`;

describe("the nightly gate in Linux nightly", () => {
  test("nightly-gate holds only actions: read permission, has a time limit, and uses no cache", () => {
    const workflow = workflowOf(workflowFile);
    const gate = job("nightly-gate");

    expect(workflow.permissions).toEqual({ contents: "read" });
    expect(gate.permissions).toEqual({ actions: "read" });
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
    expect(job("fault-replay-all").if).toBe(
      "${{ !cancelled() && needs.nightly-gate.outputs.replay != 'false' }}",
    );
  });

  test("nightly-gate passes event, head sha, repository and token to its gate step", () => {
    expect(gateStep().env).toEqual({
      EVENT_NAME: "${{ github.event_name }}",
      HEAD_SHA: "${{ github.sha }}",
      GH_REPO: "${{ github.repository }}",
      GH_TOKEN: "${{ github.token }}",
    });
  });

  test(
    "a scheduled run skips when the newest real replay passed within 7 days and names the matched run",
    async () => {
      const sha = hexSha(1);
      const passRun = makeRun(987_654_321, 3_600);
      const result = await runScheduled(sha, [passRun]);

      expectReplay(result, "false");
      expect(result.stdout).toContain(String(passRun.databaseId));
      expect(result.stdout).toContain(passRun.url ?? "");
      expect(result.stdout).toContain(sha);
      expect(result.ghCalls[0]).toContain("--commit");
      expect(result.ghCalls[0]).toContain(sha);
      expect(result.ghCalls[0]).toContain("completed");
      expect(result.ghCalls[0]).not.toContain("--event");
    },
    processWatchdog(1),
  );

  test(
    "pass then a hand-started failure on the same commit, newest last, replays",
    async () => {
      const result = await runScheduled(hexSha(2), [
        makeRun(101, 172_800),
        makeRun(102, 86_400, {
          event: "workflow_dispatch",
          conclusion: "failure",
          jobs: failJobs,
        }),
      ]);
      expectReplay(result, "true");
      expect(result.stdout).toContain("102");
    },
    processWatchdog(1),
  );

  test(
    "pass then three skipped nights traces back to the real pass and skips",
    async () => {
      const result = await runScheduled(hexSha(3), [
        makeRun(204, 86_400, { jobs: skipJobs }),
        makeRun(203, 172_800, { jobs: skipJobs }),
        makeRun(202, 259_200, { jobs: skipJobs }),
        makeRun(201, 345_600),
      ]);
      expectReplay(result, "false");
      expect(result.stdout).toContain("201");
    },
    processWatchdog(1),
  );

  test(
    "a skipped night never counts as a pass when no newer real pass exists",
    async () => {
      const sha = hexSha(4);
      expectReplay(
        await runScheduled(sha, [makeRun(301, 3_600, { jobs: skipJobs })]),
        "true",
        "ran fault-replay-all",
      );
      expectReplay(
        await runScheduled(sha, [makeRun(304, 3_600, { jobs: shards([]) })]),
        "true",
        "ran fault-replay-all",
      );
      expectReplay(
        await runScheduled(sha, [
          makeRun(303, 3_600, { jobs: skipJobs }),
          makeRun(302, 86_400, { conclusion: "failure", jobs: failJobs }),
        ]),
        "true",
        "did not pass",
      );
    },
    processWatchdog(3),
  );

  test(
    "the deciding pass replays when 7 days old or older and skips when younger",
    async () => {
      const sha = hexSha(5);
      for (const [id, age, expected, reason] of [
        [401, weekSeconds, "true", "at least 7 days old"],
        [402, weekSeconds + 60, "true", "at least 7 days old"],
        [403, weekSeconds - 1, "false", "Skipping replay"],
      ] as const) {
        expectReplay(
          await runScheduled(sha, [makeRun(id, age)]),
          expected,
          reason,
        );
      }
    },
    processWatchdog(3),
  );

  test(
    "the newest real replay replays when it was cancelled",
    async () => {
      const result = await runScheduled(hexSha(6), [
        makeRun(502, 3_600, {
          conclusion: "cancelled",
          jobs: shards(["cancelled", "cancelled", "cancelled", "cancelled"]),
        }),
        makeRun(501, 86_400),
      ]);
      expectReplay(result, "true");
      expect(result.stdout).toContain("502");
    },
    processWatchdog(1),
  );

  test(
    "a scheduled run with no earlier completed run replays",
    async () => {
      expectReplay(
        await runScheduled(hexSha(7), []),
        "true",
        "no completed runs",
      );
    },
    processWatchdog(1),
  );

  test(
    "a scheduled run replays when gh returns an API error",
    async () => {
      expectReplay(
        await runGate({
          eventName: "schedule",
          headSha: hexSha(8),
          listStderr: "HTTP 503: Service Unavailable\n",
          listExit: 1,
        }),
        "true",
        "gh run list failed",
      );
    },
    processWatchdog(1),
  );

  test(
    "a scheduled run replays when the run list is not JSON or misses required fields",
    async () => {
      const sha = hexSha(9);
      for (const payload of [
        "",
        "not json",
        "{}",
        JSON.stringify([{ databaseId: 601, headSha: sha }]),
        JSON.stringify([
          {
            databaseId: 602,
            createdAt: "not-a-date",
            conclusion: "success",
            event: "schedule",
          },
        ]),
        JSON.stringify([
          {
            databaseId: 603,
            createdAt: isoAt(fixedNowEpoch - 60),
            conclusion: "",
            event: "schedule",
          },
        ]),
      ]) {
        expectReplay(
          await runGate({
            eventName: "schedule",
            headSha: sha,
            listRawStdout: payload,
          }),
          "true",
          "gh run list returned",
        );
      }
    },
    processWatchdog(6),
  );

  test(
    "a scheduled run replays when the jobs call fails",
    async () => {
      expectReplay(
        await runScheduled(hexSha(10), [
          makeRun(701, 3_600, {
            jobs: { kind: "error", stderr: "HTTP 502: Bad Gateway\n", exit: 1 },
          }),
        ]),
        "true",
        "gh run view failed",
      );
    },
    processWatchdog(1),
  );

  test(
    "a scheduled run replays when the jobs payload is not JSON or misses jobs",
    async () => {
      const sha = hexSha(11);
      for (const payload of [
        "",
        "not json",
        "{}",
        JSON.stringify({ jobs: "not-an-array" }),
        JSON.stringify({ jobs: [{ conclusion: "success" }] }),
      ]) {
        expectReplay(
          await runScheduled(sha, [
            makeRun(702, 3_600, { jobs: { kind: "raw", stdout: payload } }),
          ]),
          "true",
          "jobs payload for run",
        );
      }
    },
    processWatchdog(5),
  );

  test(
    "a workflow_dispatch run on the commit that passed counts as a pass",
    async () => {
      const result = await runScheduled(hexSha(12), [
        makeRun(801, 3_600, { event: "workflow_dispatch" }),
      ]);
      expectReplay(result, "false");
      expect(result.stdout).toContain("801");
    },
    processWatchdog(1),
  );

  test(
    "when gh returns runs oldest first, the newest real replay still decides",
    async () => {
      const sha = hexSha(13);
      const passThenFail = await runScheduled(sha, [
        makeRun(901, 172_800),
        makeRun(902, 3_600, {
          conclusion: "failure",
          jobs: shards(["success", "success", "timed_out", "success"]),
        }),
      ]);
      expectReplay(passThenFail, "true");

      const failThenPass = await runScheduled(sha, [
        makeRun(903, 172_800, { conclusion: "failure", jobs: failJobs }),
        makeRun(904, 3_600),
      ]);
      expectReplay(failThenPass, "false");
      expect(failThenPass.stdout).toContain("904");
    },
    processWatchdog(2),
  );

  test(
    "non-schedule events and an empty head sha always replay even when a recent pass exists",
    async () => {
      const sha = hexSha(14);
      const recentPass = makeRun(950, 600);
      for (const eventName of [
        "workflow_dispatch",
        "pull_request",
        "push",
        "",
      ]) {
        const result = await runGate({
          eventName,
          headSha: sha,
          runs: [recentPass],
        });
        expectReplay(result, "true", "not schedule");
        expect(result.ghCalls).toEqual([]);
      }

      const emptyHead = await runScheduled("", [
        makeRun(951, 600, { headSha: "" }),
      ]);
      expectReplay(emptyHead, "true", "HEAD_SHA is empty");
      expect(emptyHead.ghCalls).toEqual([]);
    },
    processWatchdog(5),
  );

  test(
    "generated run histories skip only when the newest real replay passed within 7 days regardless of order or skipped nights",
    async () => {
      const sha = hexSha(15);
      const outcomes = [
        { jobs: passJobs, allPassed: true },
        { jobs: failJobs, allPassed: false },
        {
          jobs: shards(["success", "cancelled", "success", "success"]),
          allPassed: false,
        },
        {
          jobs: shards(["success", "skipped", "success", "success"]),
          allPassed: false,
        },
      ] as const;
      const events = ["schedule", "workflow_dispatch"] as const;

      let nextId = 1000;
      for (const outcome of outcomes) {
        for (const [age, fresh] of [
          [weekSeconds - 1, true],
          [weekSeconds, false],
        ] as const) {
          for (const order of ["newest-first", "oldest-first"] as const) {
            const deciding = makeRun(nextId++, age, {
              event: events[nextId % events.length] ?? "schedule",
              conclusion: outcome.allPassed ? "success" : "failure",
              jobs: outcome.jobs,
            });
            const skip = makeRun(nextId++, 60, { jobs: skipJobs });
            const result = await runScheduled(
              sha,
              order === "newest-first" ? [skip, deciding] : [deciding, skip],
            );
            expectReplay(result, outcome.allPassed && fresh ? "false" : "true");
          }
        }
      }
    },
    processWatchdog(16),
  );
});
