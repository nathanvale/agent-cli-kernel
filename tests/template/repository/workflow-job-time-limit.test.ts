import { describe, expect, test } from "bun:test";
import { workflowFiles, workflowOf } from "../../support/workflows.ts";

const minTimeLimitMinutes = 1;
const maxTimeLimitMinutes = 60;

type JobWithTimeLimit = { readonly "timeout-minutes"?: unknown };
type WorkflowJobs = Readonly<
  Record<string, Readonly<Record<string, JobWithTimeLimit>>>
>;

function isValidTimeLimit(limit: unknown): limit is number {
  return (
    typeof limit === "number" &&
    Number.isInteger(limit) &&
    limit >= minTimeLimitMinutes &&
    limit <= maxTimeLimitMinutes
  );
}

function formatLimit(limit: unknown): string {
  if (limit === undefined) return "missing";
  if (typeof limit === "number") return String(limit);
  return JSON.stringify(limit);
}

function jobTimeLimitViolations(workflows: WorkflowJobs): string[] {
  const violations: string[] = [];
  for (const [file, jobs] of Object.entries(workflows)) {
    for (const [jobId, job] of Object.entries(jobs)) {
      const limit: unknown = job["timeout-minutes"];
      if (!isValidTimeLimit(limit)) {
        violations.push(
          `${file} job "${jobId}": timeout-minutes is ${formatLimit(limit)} (expected an integer from ${minTimeLimitMinutes} to ${maxTimeLimitMinutes}). Repair: set timeout-minutes to an integer from ${minTimeLimitMinutes} to ${maxTimeLimitMinutes} on job "${jobId}" in .github/workflows/${file}, then rerun bun test tests/template/repository/workflow-job-time-limit.test.ts.`,
        );
      }
    }
  }
  return violations;
}

describe("workflow job time limits", () => {
  test("every job in every workflow has timeout-minutes as an integer from 1 to 60", () => {
    const files = workflowFiles();
    expect(files).toContain("ci.yml");

    const workflows: Record<string, Record<string, JobWithTimeLimit>> = {};
    for (const file of files) {
      workflows[file] = workflowOf(file).jobs;
    }

    expect(jobTimeLimitViolations(workflows)).toEqual([]);
  });

  test("accepts every integer from 1 to 60 across generated workflow jobs", () => {
    const jobs: Record<string, JobWithTimeLimit> = {};
    for (
      let minutes = minTimeLimitMinutes;
      minutes <= maxTimeLimitMinutes;
      minutes += 1
    ) {
      jobs[`job-${minutes}`] = { "timeout-minutes": minutes };
    }

    expect(jobTimeLimitViolations({ "generated.yml": jobs })).toEqual([]);
  });

  test.each([
    ["missing", undefined, "missing"],
    ["zero", 0, "0"],
    ["negative", -1, "-1"],
    ["above 60", 61, "61"],
    ["GitHub default 360", 360, "360"],
    ["fractional inside range", 10.5, "10.5"],
    ["fractional below range", 0.5, "0.5"],
    ["fractional above range", 60.1, "60.1"],
    ["NaN", Number.NaN, "NaN"],
    ["positive infinity", Number.POSITIVE_INFINITY, "Infinity"],
    ["negative infinity", Number.NEGATIVE_INFINITY, "-Infinity"],
    ["string number", "10", '"10"'],
    ["null", null, "null"],
    ["boolean", true, "true"],
  ])(
    "refuses %s and names the workflow file, job and limit",
    (_label, limit, expectedLimit) => {
      const violations = jobTimeLimitViolations({
        "sample.yml": {
          "good-job": { "timeout-minutes": 15 },
          "bad-job": { "timeout-minutes": limit },
        },
      });

      expect(violations).toEqual([
        `sample.yml job "bad-job": timeout-minutes is ${expectedLimit} (expected an integer from 1 to 60). Repair: set timeout-minutes to an integer from 1 to 60 on job "bad-job" in .github/workflows/sample.yml, then rerun bun test tests/template/repository/workflow-job-time-limit.test.ts.`,
      ]);
    },
  );
});
