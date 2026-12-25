import { expect, test } from "bun:test";
import { workflowOf } from "../../support/workflows.ts";

const { concurrency } = workflowOf("ci.yml");
const group = concurrency?.group ?? "";

test("Hosted check runs of one pull request share a group no other pull request has", () => {
  expect(group).toStartWith(
    "hosted-check-${{ github.event.pull_request.number ||",
  );
});

test("a Hosted check run for a push to main has a group of its own", () => {
  expect(group).toBe(
    "hosted-check-${{ github.event.pull_request.number || github.run_id }}",
  );
});

test("a newer Hosted check run cancels the older one in its group for a pull request only", () => {
  expect(concurrency?.["cancel-in-progress"]).toBe(
    "${{ github.event_name == 'pull_request' }}",
  );
});
