import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import { readProcessResult } from "agent-cli-kernel/testing";
import { processWatchdog, spawnBounded } from "../../support/process.ts";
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
      expect(reading.kind).toBe("invalid");
      if (reading.kind !== "invalid") return;
      expect(reading.reason).toBe("not-one-json-value");
      expect(reading.detail.length).toBeGreaterThan(0);

      const clean = await runFixture(probeCli, ["status", "--json"]);
      const extraNewline = await readProcessResult(processResultContract, {
        stdout: `${clean.stdout}\n`,
        stderr: "",
        exitCode: 0,
      });
      expect(extraNewline.kind).toBe("invalid");
      if (extraNewline.kind !== "invalid") return;
      expect(extraNewline.reason).toBe("not-one-json-value");

      const emptyStdout = await readProcessResult(processResultContract, {
        stdout: "",
        stderr: "",
        exitCode: 0,
      });
      expect(emptyStdout.kind).toBe("invalid");
      if (emptyStdout.kind !== "invalid") return;
      expect(emptyStdout.reason).toBe("not-one-json-value");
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
      expect(reading.kind).toBe("invalid");
      if (reading.kind !== "invalid") return;
      expect(reading.reason).toBe("stderr-not-empty");
      expect(reading.detail).toContain("STRAY");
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
      expect(reading.kind).toBe("invalid");
      if (reading.kind !== "invalid") return;
      expect(reading.reason).toBe("exit-disagrees");
      expect(reading.detail).toContain("2");
      expect(reading.detail).toContain("0");
    },
    processWatchdog(2),
  );

  test("rejects with TypeError when run fields or contract.validate are missing or wrong-typed", async () => {
    const cases: readonly {
      readonly contract: unknown;
      readonly run: unknown;
      readonly expected: string;
    }[] = [
      {
        contract: processResultContract,
        run: { stdout: "{}", stderr: "" },
        expected: "exitCode",
      },
      {
        contract: processResultContract,
        run: { stdout: "{}", stderr: "", exitCode: "0" },
        expected: "exitCode",
      },
      {
        contract: processResultContract,
        run: { stdout: "{}", stderr: "", exitCode: Number.NaN },
        expected: "exitCode",
      },
      {
        contract: processResultContract,
        run: { stdout: "{}", stderr: "", exitCode: 1.5 },
        expected: "exitCode",
      },
      {
        contract: processResultContract,
        run: { stdout: 123, stderr: "", exitCode: 0 },
        expected: "stdout",
      },
      {
        contract: processResultContract,
        run: { stdout: "{}", stderr: null, exitCode: 0 },
        expected: "stderr",
      },
      { contract: processResultContract, run: null, expected: "run" },
      {
        contract: {},
        run: { stdout: "{}", stderr: "", exitCode: 0 },
        expected: "validate",
      },
      {
        contract: null,
        run: { stdout: "{}", stderr: "", exitCode: 0 },
        expected: "contract",
      },
    ];
    for (const item of cases) {
      const error = await rejectionOf(item.contract, item.run);
      expect(error).toBeInstanceOf(TypeError);
      expect(error instanceof TypeError ? error.message : "").toContain(
        item.expected,
      );
    }
  });
});
