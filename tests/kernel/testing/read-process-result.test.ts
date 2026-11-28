import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readProcessResult } from "agent-cli-kernel/testing";
import {
  processWatchdog,
  spawnBounded,
} from "../kernel-repair/swarm-process.ts";
import { processResultContract } from "./fixtures/process-result-cli.ts";

const fixtures = join(import.meta.dir, "fixtures");
const probeCli = join(fixtures, "process-result-cli.ts");
const strayStdoutCli = join(fixtures, "stray-stdout-cli.ts");
const strayStderrCli = join(fixtures, "stray-stderr-cli.ts");

async function runFixture(file: string, args: readonly string[]) {
  return await spawnBounded([process.execPath, file, ...args]);
}

function objectRecord(value: unknown): Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value))
    throw new Error("Expected a JSON object.");
  return Object.fromEntries(Object.entries(value));
}

function jsonParseErrorOf(text: string): string {
  try {
    JSON.parse(text);
    throw new Error("Expected JSON.parse to throw.");
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

async function rejectionOf(contract: unknown, run: unknown): Promise<unknown> {
  try {
    const result: unknown = Reflect.apply(readProcessResult, undefined, [
      contract,
      run,
    ]);
    await Promise.resolve(result);
    return undefined;
  } catch (error) {
    return error;
  }
}

describe("readProcessResult", () => {
  test(
    "reads a real --json run of the fixture CLI as valid with the parsed envelope",
    async () => {
      const ran = await runFixture(probeCli, ["status", "--json"]);
      expect(ran.exit).toBe(0);
      expect(ran.stderr).toBe("");
      const reading = await readProcessResult(processResultContract, {
        stdout: ran.stdout,
        stderr: ran.stderr,
        exitCode: ran.exit,
      });
      expect(reading.kind).toBe("valid");
      if (reading.kind !== "valid") return;
      const parsed: unknown = JSON.parse(ran.stdout);
      expect<unknown>(reading.envelope).toEqual(parsed);
      expect(reading.envelope.result.commandIdentity).toBe("probe.status");
      expect(reading.envelope.result.causeCode).toBe("SUCCESS_UNCHANGED");
      expect(reading.envelope.result.exitCode).toBe(0);
      expect(reading.envelope.result.data).toEqual({ ready: true });
    },
    processWatchdog(1),
  );

  test(
    "reads SOL-2 tampered envelope with process exit 0 and envelope exit 75 as contract-refused",
    async () => {
      const ran = await runFixture(probeCli, ["status", "--json"]);
      expect(ran.exit).toBe(0);
      const parsed = objectRecord(JSON.parse(ran.stdout));
      const result = objectRecord(parsed.result);
      const tampered = JSON.stringify({
        ...parsed,
        result: { ...result, exitCode: 75 },
      });
      const reading = await readProcessResult(processResultContract, {
        stdout: `${tampered}\n`,
        stderr: "",
        exitCode: 0,
      });
      expect(reading).toEqual({
        kind: "invalid",
        reason: "contract-refused",
        detail: "$: invalid envelope shape or correlation",
      });
    },
    processWatchdog(1),
  );

  test(
    "reads a stray line before the envelope as not-one-json-value",
    async () => {
      const ran = await runFixture(strayStdoutCli, ["status", "--json"]);
      expect(ran.exit).toBe(0);
      const reading = await readProcessResult(processResultContract, {
        stdout: ran.stdout,
        stderr: ran.stderr,
        exitCode: ran.exit,
      });
      const body = ran.stdout.endsWith("\n")
        ? ran.stdout.slice(0, -1)
        : ran.stdout;
      expect(reading).toEqual({
        kind: "invalid",
        reason: "not-one-json-value",
        detail: jsonParseErrorOf(body),
      });

      const clean = await runFixture(probeCli, ["status", "--json"]);
      const extraNewline = await readProcessResult(processResultContract, {
        stdout: `${clean.stdout}\n`,
        stderr: "",
        exitCode: 0,
      });
      expect(extraNewline).toEqual({
        kind: "invalid",
        reason: "not-one-json-value",
        detail: "stdout must be one JSON value followed by at most one newline",
      });

      const emptyStdout = await readProcessResult(processResultContract, {
        stdout: "",
        stderr: "",
        exitCode: 0,
      });
      expect(emptyStdout).toEqual({
        kind: "invalid",
        reason: "not-one-json-value",
        detail: "stdout must be one JSON value followed by at most one newline",
      });

      const twoValues = await readProcessResult(processResultContract, {
        stdout: "{}{}",
        stderr: "",
        exitCode: 0,
      });
      expect(twoValues).toEqual({
        kind: "invalid",
        reason: "not-one-json-value",
        detail: jsonParseErrorOf("{}{}"),
      });
    },
    processWatchdog(2),
  );

  test(
    "reads stray output on stderr as stderr-not-empty",
    async () => {
      const ran = await runFixture(strayStderrCli, ["status", "--json"]);
      expect(ran.exit).toBe(0);
      const reading = await readProcessResult(processResultContract, {
        stdout: ran.stdout,
        stderr: ran.stderr,
        exitCode: ran.exit,
      });
      expect(reading).toEqual({
        kind: "invalid",
        reason: "stderr-not-empty",
        detail: "STRAY\n",
      });
    },
    processWatchdog(1),
  );

  test(
    "reads a valid envelope paired with another run exit code as exit-disagrees",
    async () => {
      const okRun = await runFixture(probeCli, ["status", "--json"]);
      const usageRun = await runFixture(probeCli, ["unknown", "--json"]);
      expect(okRun.exit).toBe(0);
      expect(usageRun.exit).toBe(2);
      const reading = await readProcessResult(processResultContract, {
        stdout: okRun.stdout,
        stderr: okRun.stderr,
        exitCode: usageRun.exit,
      });
      expect(reading).toEqual({
        kind: "invalid",
        reason: "exit-disagrees",
        detail: "process exited 2, envelope reported 0",
      });
    },
    processWatchdog(2),
  );

  test("rejects with TypeError when run fields or contract.validate are missing or wrong-typed", async () => {
    const inheritedContract: unknown = Object.create({
      validate: processResultContract.validate,
    });
    const inheritedRun: unknown = Object.create({
      stdout: "{}",
      stderr: "",
      exitCode: 0,
    });
    const inheritedExitCode: unknown = Object.create(
      { exitCode: 0 },
      {
        stdout: { value: "{}", enumerable: true },
        stderr: { value: "", enumerable: true },
      },
    );
    const cases: readonly {
      readonly contract: unknown;
      readonly run: unknown;
      readonly expected: string;
    }[] = [
      {
        contract: processResultContract,
        run: { stdout: "{}", stderr: "" },
        expected: "run.exitCode must be an integer.",
      },
      {
        contract: processResultContract,
        run: { stdout: "{}", stderr: "", exitCode: "0" },
        expected: "run.exitCode must be an integer.",
      },
      {
        contract: processResultContract,
        run: { stdout: "{}", stderr: "", exitCode: Number.NaN },
        expected: "run.exitCode must be an integer.",
      },
      {
        contract: processResultContract,
        run: { stdout: "{}", stderr: "", exitCode: 1.5 },
        expected: "run.exitCode must be an integer.",
      },
      {
        contract: processResultContract,
        run: { stdout: 123, stderr: "", exitCode: 0 },
        expected: "run.stdout must be a string.",
      },
      {
        contract: processResultContract,
        run: { stdout: "{}", stderr: null, exitCode: 0 },
        expected: "run.stderr must be a string.",
      },
      {
        contract: processResultContract,
        run: null,
        expected: "run must be an object with stdout, stderr and exitCode.",
      },
      {
        contract: {},
        run: { stdout: "{}", stderr: "", exitCode: 0 },
        expected: "contract.validate must be a function.",
      },
      {
        contract: { validate: "not-a-function" },
        run: { stdout: "{}", stderr: "", exitCode: 0 },
        expected: "contract.validate must be a function.",
      },
      {
        contract: inheritedContract,
        run: { stdout: "{}", stderr: "", exitCode: 0 },
        expected: "contract.validate must be a function.",
      },
      {
        contract: processResultContract,
        run: inheritedRun,
        expected: "run.stdout must be a string.",
      },
      {
        contract: processResultContract,
        run: inheritedExitCode,
        expected: "run.exitCode must be an integer.",
      },
      {
        contract: null,
        run: { stdout: "{}", stderr: "", exitCode: 0 },
        expected: "contract must be an object with validate.",
      },
    ];
    for (const item of cases) {
      const error = await rejectionOf(item.contract, item.run);
      expect(error).toBeInstanceOf(TypeError);
      expect(error instanceof TypeError ? error.message : "").toBe(
        item.expected,
      );
    }
  });

  test("reads each own field of the validator result and envelope exitCode once", async () => {
    const counts = { ok: 0, value: 0, result: 0, exitCode: 0 };
    const resultObject = {
      get exitCode() {
        counts.exitCode += 1;
        return counts.exitCode === 1 ? 75 : 0;
      },
    };
    const envelopeObject = {
      get result() {
        counts.result += 1;
        return resultObject;
      },
    };
    const validationObject = new Proxy(
      { ok: true, value: envelopeObject },
      {
        get(target, property, receiver): unknown {
          if (property === "ok") counts.ok += 1;
          if (property === "value") counts.value += 1;
          return Reflect.get(target, property, receiver);
        },
      },
    );
    const contract = {
      validate: () => Promise.resolve(validationObject),
    };
    const reading: unknown = await Reflect.apply(readProcessResult, undefined, [
      contract,
      { stdout: "{}", stderr: "", exitCode: 0 },
    ]);
    expect(reading).toEqual({
      kind: "invalid",
      reason: "exit-disagrees",
      detail: "process exited 0, envelope reported 75",
    });
    expect(counts).toEqual({ ok: 1, value: 1, result: 1, exitCode: 1 });

    const refusalCounts = { ok: 0, path: 0, reason: 0, value: 0 };
    const refusalObject = new Proxy(
      { ok: false, path: "$.result", reason: "bad exit" },
      {
        get(target, property, receiver): unknown {
          if (property === "ok") refusalCounts.ok += 1;
          if (property === "path") refusalCounts.path += 1;
          if (property === "reason") refusalCounts.reason += 1;
          if (property === "value") refusalCounts.value += 1;
          return Reflect.get(target, property, receiver);
        },
      },
    );
    const refusalReading: unknown = await Reflect.apply(
      readProcessResult,
      undefined,
      [
        { validate: () => Promise.resolve(refusalObject) },
        { stdout: "{}", stderr: "", exitCode: 0 },
      ],
    );
    expect(refusalReading).toEqual({
      kind: "invalid",
      reason: "contract-refused",
      detail: "$.result: bad exit",
    });
    expect(refusalCounts).toEqual({ ok: 1, path: 1, reason: 1, value: 0 });
  });

  test("rejects with TypeError when the validator result or envelope fields are missing, inherited or wrong-typed", async () => {
    const validEnvelope = { result: { exitCode: 0 } };
    const inheritedOk: unknown = Object.create({
      ok: true,
      value: validEnvelope,
    });
    const inheritedValue: unknown = Object.create(
      { value: validEnvelope },
      { ok: { value: true, enumerable: true } },
    );
    const inheritedResultEnvelope: unknown = Object.create({
      result: { exitCode: 0 },
    });
    const inheritedResult: unknown = {
      ok: true,
      value: inheritedResultEnvelope,
    };
    const inheritedExitResult: unknown = Object.create({ exitCode: 0 });
    const inheritedExitCode: unknown = {
      ok: true,
      value: { result: inheritedExitResult },
    };
    const cases: readonly {
      readonly result: unknown;
      readonly expected: string;
    }[] = [
      {
        result: null,
        expected: "contract.validate must return a validation object.",
      },
      {
        result: inheritedOk,
        expected: "contract.validate result.ok must be a boolean.",
      },
      {
        result: {},
        expected: "contract.validate result.ok must be a boolean.",
      },
      {
        result: { ok: "yes" },
        expected: "contract.validate result.ok must be a boolean.",
      },
      {
        result: { ok: false, path: "$", reason: 123 },
        expected:
          "contract.validate refusal must include string path and reason.",
      },
      {
        result: { ok: false, path: 123, reason: "bad" },
        expected:
          "contract.validate refusal must include string path and reason.",
      },
      {
        result: { ok: true, value: null },
        expected: "contract.validate result.value must be an envelope object.",
      },
      {
        result: inheritedValue,
        expected: "contract.validate result.value must be an envelope object.",
      },
      {
        result: { ok: true, value: { result: null } },
        expected: "envelope.result must be an object with an integer exitCode.",
      },
      {
        result: inheritedResult,
        expected: "envelope.result must be an object with an integer exitCode.",
      },
      {
        result: { ok: true, value: { result: { exitCode: "0" } } },
        expected: "envelope.result.exitCode must be an integer.",
      },
      {
        result: { ok: true, value: { result: { exitCode: 1.5 } } },
        expected: "envelope.result.exitCode must be an integer.",
      },
      {
        result: inheritedExitCode,
        expected: "envelope.result.exitCode must be an integer.",
      },
    ];
    for (const item of cases) {
      const error = await rejectionOf(
        { validate: () => Promise.resolve(item.result) },
        { stdout: "{}", stderr: "", exitCode: 0 },
      );
      expect(error).toBeInstanceOf(TypeError);
      expect(error instanceof TypeError ? error.message : "").toBe(
        item.expected,
      );
    }
  });
});
