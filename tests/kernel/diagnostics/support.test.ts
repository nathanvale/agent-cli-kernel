import { afterAll, expect, test } from "bun:test";
import { cleanTrees, runCrash, tree } from "./harness.ts";
import type { Run } from "./harness.ts";
import { expectSuccess, fixtureChildBound } from "./support.ts";

afterAll(cleanTrees);

type EnvelopeFields = {
  readonly outcome?: string;
  readonly commandIdentity?: string;
  readonly causeCode?: string;
};

function validEnvelope(
  overrides: EnvelopeFields = {},
): Record<string, unknown> {
  return {
    result: {
      outcome: overrides.outcome ?? "success",
      commandIdentity: overrides.commandIdentity ?? "dxs.read",
      causeCode: overrides.causeCode ?? "SUCCESS_UNCHANGED",
    },
  };
}

function makeRun(
  overrides: Partial<Run>,
  envelopeOverrides: EnvelopeFields = {},
): Run {
  return {
    stdout: "",
    stderr: "",
    exit: 0,
    signal: null,
    elapsedMilliseconds: 0,
    envelope: validEnvelope(envelopeOverrides),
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

function assertDifferingFieldsShown(sample: Run): void {
  const message = failureMessageOf(() => expectSuccess(sample));
  if (sample.exit !== 0) {
    expect(message).toContain(`"exit": ${String(sample.exit)}`);
  }
  if (sample.signal !== null) {
    expect(message).toContain(`"signal": ${JSON.stringify(sample.signal)}`);
  }
  if (sample.stderr !== "") {
    expect(message).toContain(`"stderr": ${JSON.stringify(sample.stderr)}`);
  }
}

test(
  "expectSuccess shows exit, signal and stderr together when a child fails",
  async () => {
    const failed = await runCrash(
      {
        argv: [],
        tree: tree(),
        shell: "printf '%s' 'boom' >&2; exit 1",
      },
      fixtureChildBound,
    );
    const message = failureMessageOf(() => expectSuccess(failed));
    expect(message).toMatch(
      /\+\s+"exit": 1,\n\s+"signal": null,[\s\S]*\+\s+"stderr": "boom",/,
    );
  },
  fixtureChildBound + 10_000,
);

test("expectSuccess reports every differing field among exit, signal and stderr together", () => {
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
        } else {
          assertDifferingFieldsShown(sample);
        }
      }
    }
  }
});

test("expectSuccess keeps checking outcome, commandIdentity and causeCode", () => {
  expect(() => expectSuccess(makeRun({}))).not.toThrow();
  expect(() =>
    expectSuccess(makeRun({}, { commandIdentity: "dxs.spawn" }), "dxs.spawn"),
  ).not.toThrow();

  expect(
    failureMessageOf(() => expectSuccess(makeRun({}, { outcome: "failure" }))),
  ).toMatch(/Expected: "success"[\s\S]*Received: "failure"/);

  expect(
    failureMessageOf(() =>
      expectSuccess(makeRun({}, { commandIdentity: "dxs.other" })),
    ),
  ).toMatch(/Expected: "dxs\.read"[\s\S]*Received: "dxs\.other"/);

  expect(
    failureMessageOf(() =>
      expectSuccess(makeRun({}, { causeCode: "UNEXPECTED" })),
    ),
  ).toMatch(/Expected: "SUCCESS_UNCHANGED"[\s\S]*Received: "UNEXPECTED"/);
});
