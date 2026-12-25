import { expect, test } from "bun:test";
import { workflowOf } from "../../support/workflows.ts";

const { concurrency } = workflowOf("ci.yml");

test("a newer push cancels the older Hosted check run of the same pull request only", () => {
  expect(concurrency?.group).toBe(
    "hosted-check-${{ github.event.pull_request.number || github.run_id }}",
  );
});

test("Hosted check never cancels a run for a push to main", () => {
  expect(concurrency?.["cancel-in-progress"]).toBe(
    "${{ github.event_name == 'pull_request' }}",
  );
});
