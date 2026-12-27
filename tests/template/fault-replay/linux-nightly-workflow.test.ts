import { describe, expect, test } from "bun:test";
import {
  expectReplay,
  failJobs,
  fixedNowEpoch,
  gateStep,
  hexSha,
  isoAt,
  job,
  makeRun,
  notPassedReason,
  passJobs,
  runGate,
  runScheduled,
  shards,
  skipJobs,
  skipReason,
  staleReason,
  weekSeconds,
  workflowFile,
} from "../../support/linux-nightly-fixture.ts";
import { processWatchdog } from "../../support/process.ts";
import { workflowOf } from "../../support/workflows.ts";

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

      expectReplay(result, "false", skipReason(sha, passRun));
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
      const sha = hexSha(2);
      const failRun = makeRun(102, 86_400, {
        event: "workflow_dispatch",
        conclusion: "failure",
        jobs: failJobs,
      });
      const result = await runScheduled(sha, [makeRun(101, 172_800), failRun]);
      expectReplay(result, "true", notPassedReason(sha, failRun));
    },
    processWatchdog(1),
  );

  test(
    "pass then three skipped nights traces back to the real pass and skips",
    async () => {
      const sha = hexSha(3);
      const passRun = makeRun(201, 345_600);
      const result = await runScheduled(sha, [
        makeRun(204, 86_400, { jobs: skipJobs }),
        makeRun(203, 172_800, { jobs: skipJobs }),
        makeRun(202, 259_200, { jobs: skipJobs }),
        passRun,
      ]);
      expectReplay(result, "false", skipReason(sha, passRun));
    },
    processWatchdog(1),
  );

  test(
    "a skipped night never counts as a pass when no newer real pass exists",
    async () => {
      const sha = hexSha(4);
      const failRun = makeRun(302, 86_400, {
        conclusion: "failure",
        jobs: failJobs,
      });
      expectReplay(
        await runScheduled(sha, [makeRun(301, 3_600, { jobs: skipJobs })]),
        "true",
        `Replaying: no completed run on main for ${sha} ran fault-replay-all.`,
      );
      expectReplay(
        await runScheduled(sha, [makeRun(304, 3_600, { jobs: shards([]) })]),
        "true",
        `Replaying: no completed run on main for ${sha} ran fault-replay-all.`,
      );
      expectReplay(
        await runScheduled(sha, [
          makeRun(303, 3_600, { jobs: skipJobs }),
          failRun,
        ]),
        "true",
        notPassedReason(sha, failRun),
      );
    },
    processWatchdog(3),
  );

  test(
    "the deciding pass replays when 7 days old or older and skips when younger",
    async () => {
      const sha = hexSha(5);
      for (const [id, age, expected] of [
        [401, weekSeconds, "true"],
        [402, weekSeconds + 60, "true"],
        [403, weekSeconds - 1, "false"],
      ] as const) {
        const run = makeRun(id, age);
        expectReplay(
          await runScheduled(sha, [run]),
          expected,
          expected === "false" ? skipReason(sha, run) : staleReason(sha, run),
        );
      }
    },
    processWatchdog(3),
  );

  test(
    "the newest real replay replays when it was cancelled",
    async () => {
      const sha = hexSha(6);
      const cancelledRun = makeRun(502, 3_600, {
        conclusion: "cancelled",
        jobs: shards(["cancelled", "cancelled", "cancelled", "cancelled"]),
      });
      const result = await runScheduled(sha, [
        cancelledRun,
        makeRun(501, 86_400),
      ]);
      expectReplay(result, "true", notPassedReason(sha, cancelledRun));
    },
    processWatchdog(1),
  );

  test(
    "a scheduled run with no earlier completed run replays",
    async () => {
      const sha = hexSha(7);
      expectReplay(
        await runScheduled(sha, []),
        "true",
        `Replaying: no completed runs on main for ${sha}.`,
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
        "Replaying: gh run list failed; replaying on doubt.",
      );
    },
    processWatchdog(1),
  );

  test(
    "a scheduled run replays when the run list is not JSON or misses required fields",
    async () => {
      const sha = hexSha(9);
      const recentIso = isoAt(fixedNowEpoch - 60);
      const unreadable =
        "Replaying: gh run list returned unreadable JSON; replaying on doubt.";
      const invalidFields =
        "Replaying: gh run list returned missing or invalid fields; replaying on doubt.";
      const validEntry = {
        databaseId: 600,
        createdAt: recentIso,
        startedAt: recentIso,
        conclusion: "success",
        event: "schedule",
      };
      for (const [payload, reason] of [
        ["", unreadable],
        ["not json", unreadable],
        ["{}", unreadable],
        [JSON.stringify([{ databaseId: 601, headSha: sha }]), invalidFields],
        [JSON.stringify([{ ...validEntry, databaseId: 0 }]), invalidFields],
        [
          JSON.stringify([
            { ...validEntry, databaseId: 602, createdAt: "not-a-date" },
          ]),
          invalidFields,
        ],
        [
          JSON.stringify([
            { ...validEntry, databaseId: 603, startedAt: "not-a-date" },
          ]),
          invalidFields,
        ],
        [
          JSON.stringify([
            {
              databaseId: 606,
              createdAt: recentIso,
              conclusion: "success",
              event: "schedule",
            },
          ]),
          invalidFields,
        ],
        [
          JSON.stringify([{ ...validEntry, databaseId: 604, conclusion: "" }]),
          invalidFields,
        ],
        [
          JSON.stringify([{ ...validEntry, databaseId: 605, event: "" }]),
          invalidFields,
        ],
      ] as const) {
        expectReplay(
          await runGate({
            eventName: "schedule",
            headSha: sha,
            listRawStdout: payload,
          }),
          "true",
          reason,
        );
      }
    },
    processWatchdog(10),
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
        "Replaying: gh run view failed for run 701; replaying on doubt.",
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
          "Replaying: jobs payload for run 702 is unreadable; replaying on doubt.",
        );
      }
    },
    processWatchdog(5),
  );

  test(
    "a workflow_dispatch run on the commit that passed counts as a pass",
    async () => {
      const sha = hexSha(12);
      const passRun = makeRun(801, 3_600, { event: "workflow_dispatch" });
      const result = await runScheduled(sha, [passRun]);
      expectReplay(result, "false", skipReason(sha, passRun));
    },
    processWatchdog(1),
  );

  test(
    "when gh returns runs oldest first, the newest real replay still decides",
    async () => {
      const sha = hexSha(13);
      const failRun = makeRun(902, 3_600, {
        conclusion: "failure",
        jobs: shards(["success", "success", "timed_out", "success"]),
      });
      const passThenFail = await runScheduled(sha, [
        makeRun(901, 172_800),
        failRun,
      ]);
      expectReplay(passThenFail, "true", notPassedReason(sha, failRun));

      const passRun = makeRun(904, 3_600);
      const failThenPass = await runScheduled(sha, [
        makeRun(903, 172_800, { conclusion: "failure", jobs: failJobs }),
        passRun,
      ]);
      expectReplay(failThenPass, "false", skipReason(sha, passRun));
    },
    processWatchdog(2),
  );

  test(
    "a re-run is ranked and aged by startedAt, not createdAt",
    async () => {
      const sha = hexSha(16);
      const rerunFail = makeRun(1101, 86_400, {
        createdAgeSeconds: 3 * 86_400,
        conclusion: "failure",
        jobs: failJobs,
      });
      const olderPass = makeRun(1102, 2 * 86_400);
      expectReplay(
        await runScheduled(sha, [olderPass, rerunFail]),
        "true",
        notPassedReason(sha, rerunFail),
      );

      const rerunPass = makeRun(1103, 86_400, {
        createdAgeSeconds: 3 * 86_400,
      });
      const olderFail = makeRun(1104, 2 * 86_400, {
        conclusion: "failure",
        jobs: failJobs,
      });
      expectReplay(
        await runScheduled(sha, [olderFail, rerunPass]),
        "false",
        skipReason(sha, rerunPass),
      );

      const agedRerunPass = makeRun(1105, 86_400, {
        createdAgeSeconds: weekSeconds + 86_400,
      });
      expectReplay(
        await runScheduled(sha, [agedRerunPass]),
        "false",
        skipReason(sha, agedRerunPass),
      );
    },
    processWatchdog(3),
  );

  test(
    "a scheduled run replays when the current UTC epoch cannot be read",
    async () => {
      const sha = hexSha(17);
      const recentPass = makeRun(1201, 600);
      const expectedReason =
        "Replaying: could not read current UTC epoch; replaying on doubt.";

      for (const overrides of [
        { dateExit: 1 },
        { nowEpochRaw: "not-a-number" },
        { nowEpochRaw: "" },
      ] as const) {
        expectReplay(
          await runGate({
            eventName: "schedule",
            headSha: sha,
            runs: [recentPass],
            ...overrides,
          }),
          "true",
          expectedReason,
        );
      }
    },
    processWatchdog(3),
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
        expectReplay(
          result,
          "true",
          `Replaying: event is ${eventName === "" ? "unknown" : eventName}, not schedule.`,
        );
        expect(result.ghCalls).toEqual([]);
      }

      const emptyHead = await runScheduled("", [
        makeRun(951, 600, { headSha: "" }),
      ]);
      expectReplay(emptyHead, "true", "Replaying: HEAD_SHA is empty.");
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
            const expectedReason = !outcome.allPassed
              ? notPassedReason(sha, deciding)
              : fresh
                ? skipReason(sha, deciding)
                : staleReason(sha, deciding);
            expectReplay(
              result,
              outcome.allPassed && fresh ? "false" : "true",
              expectedReason,
            );
          }
        }
      }
    },
    processWatchdog(16),
  );
});
