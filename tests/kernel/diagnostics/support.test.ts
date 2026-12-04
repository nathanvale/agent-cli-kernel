import { afterAll, expect, test } from "bun:test";
import { cleanTrees, run, tree } from "./harness.ts";
import type { Run } from "./harness.ts";
import { expectSuccess } from "./support.ts";

afterAll(cleanTrees);

function validEnvelope(commandIdentity = "dxs.read"): Record<string, unknown> {
  return {
    result: {
      outcome: "success",
      commandIdentity,
      causeCode: "SUCCESS_UNCHANGED",
    },
  };
}

function makeRun(overrides: Partial<Run>, commandIdentity = "dxs.read"): Run {
  return {
    stdout: "",
    stderr: "",
    exit: 0,
    signal: null,
    elapsedMilliseconds: 0,
    envelope: validEnvelope(commandIdentity),
    ...overrides,
  };
}

function failureMessageOf(action: () => void): string {
  try {
    action();
  } catch (error) {
    return Bun.stripANSI(
      error instanceof Error ? error.message : String(error),
    );
  }
  throw new Error("Expected expectSuccess to fail.");
}

test("expectSuccess shows exit, signal and stderr together when a child fails", async () => {
  const failed = await run({
    argv: [],
    tree: tree(),
    shell: "printf '%s' 'boom' >&2; exit 1",
  });
  expect(() => expectSuccess(failed)).toThrow(/boom/);
  const message = failureMessageOf(() => expectSuccess(failed));
  expect(message).toContain("boom");
  expect(message).toContain("exit");
  expect(message).toContain("1");
  expect(message).toContain("signal");
  expect(message).toContain("null");
  expect(message).toContain("stderr");
});

test("expectSuccess reports exit, signal and stderr together for every failing process outcome", () => {
  const exits: readonly (number | null)[] = [0, 1, 2, null];
  const signals: readonly (NodeJS.Signals | null)[] = [
    null,
    "SIGTERM",
    "SIGKILL",
  ];
  const stderrs: readonly string[] = ["", "boom", "permission denied"];

  for (const exit of exits) {
    for (const signal of signals) {
      for (const stderr of stderrs) {
        const sample = makeRun({ exit, signal, stderr });
        if (exit === 0 && signal === null && stderr === "") {
          expect(() => expectSuccess(sample)).not.toThrow();
          continue;
        }
        const message = failureMessageOf(() => expectSuccess(sample));
        if (exit !== 0) {
          expect(message).toContain("exit");
          expect(message).toContain(String(exit));
        }
        if (signal !== null) {
          expect(message).toContain("signal");
          expect(message).toContain(String(signal));
        }
        if (stderr !== "") {
          expect(message).toContain("stderr");
          expect(message).toContain(stderr);
        }
      }
    }
  }
});

test("expectSuccess keeps checking outcome, commandIdentity and causeCode", () => {
  expect(() => expectSuccess(makeRun({}))).not.toThrow();
  expect(() =>
    expectSuccess(makeRun({}, "dxs.spawn"), "dxs.spawn"),
  ).not.toThrow();

  expect(() =>
    expectSuccess(
      makeRun({
        envelope: {
          result: {
            outcome: "failure",
            commandIdentity: "dxs.read",
            causeCode: "SUCCESS_UNCHANGED",
          },
        },
      }),
    ),
  ).toThrow("success");

  expect(() =>
    expectSuccess(
      makeRun({
        envelope: {
          result: {
            outcome: "success",
            commandIdentity: "dxs.other",
            causeCode: "SUCCESS_UNCHANGED",
          },
        },
      }),
    ),
  ).toThrow("dxs.read");

  expect(() =>
    expectSuccess(
      makeRun({
        envelope: {
          result: {
            outcome: "success",
            commandIdentity: "dxs.read",
            causeCode: "UNEXPECTED",
          },
        },
      }),
    ),
  ).toThrow("SUCCESS_UNCHANGED");
});
