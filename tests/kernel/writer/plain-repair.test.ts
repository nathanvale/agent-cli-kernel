import { describe, expect, test } from "bun:test";
import { unchangedEffects } from "../../../kernel/src/kernel/index.ts";
import { renderHuman } from "../../../kernel/src/kernel/human.ts";
import type { Envelope } from "../../../kernel/src/kernel/types.ts";
import {
  processWatchdog,
  spawnBounded,
} from "../kernel-repair/swarm-process.ts";

const entry = new URL("fixtures/plain-repair-cli.ts", import.meta.url).pathname;

async function invoke(argv: readonly string[]) {
  return spawnBounded([process.execPath, entry, ...argv], {
    env: { ...process.env },
  });
}

function parseJson(stdout: string): unknown {
  return JSON.parse(stdout);
}

function nextSeed(state: number): number {
  return (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0;
}

function countOccurrences(text: string, needle: string): number {
  let count = 0;
  let offset = 0;
  for (;;) {
    const found = text.indexOf(needle, offset);
    if (found < 0) return count;
    count++;
    offset = found + needle.length;
  }
}

const messageFragments = [
  "No planet named pluto.",
  "Check failed\nwith a second line",
  "Tab\tand\rcarriage\r\nreturn",
  "Esc\u001b[31mred\u001b[0m and nul\u0000byte",
  "Bidi\u202eoverride\u200bzero",
  "Rocket 🚀 and ringed 🪐 planet",
  "lowercase repair: kept as message",
  "UPPERCASE REPAIR: kept as message",
  "Repair without colon",
  "   leading and trailing spaces   ",
] as const;

const repairFragments = [
  "Run pr list to see known planets.",
  "Step one.\nStep two.\r\nStep three.",
  "Use\ttabs\u0007and\u001b[0mescapes.",
  "Try 🪐 mars or 🌍 earth.",
  "  Trimmed repair text.  ",
  "Bidi\u202eand\u200bzero width.",
] as const;

function buildEnvelope(
  outcome: "refused" | "failed",
  message: string,
  repairAction: string,
): Envelope {
  return {
    contractVersion: "3.0.0",
    message,
    availablePaths: [],
    result: {
      runId: "run-1",
      commandIdentity: "pr.show",
      outcome,
      effectClass: "inspect",
      transactionState: "unchanged",
      causeCode:
        outcome === "refused" ? "DOMAIN_PR_UNKNOWN_PLANET" : "DOMAIN_PR_FAILED",
      failureClass: "domain",
      exitCode: 3,
      data: null,
      retryable: false,
      repairAction,
      effects: unchangedEffects,
      next: { kind: "instruction", text: "Run pr list." },
    },
  };
}

describe("plain output prints the repair line on refused and failed results", () => {
  test(
    "refused result without Repair: in message prints two stderr lines and --json is unchanged",
    async () => {
      const plain = await invoke(["show", "--mode", "refuse"]);
      expect(plain.exit).toBe(3);
      expect(plain.stdout).toBe("");
      expect(plain.stderr).toBe(
        [
          "pr: No planet named pluto. [DOMAIN_PR_UNKNOWN_PLANET]",
          "Repair: Run pr list to see known planets.",
          "",
        ].join("\n"),
      );

      const machine = await invoke(["show", "--mode", "refuse", "--json"]);
      expect(machine.exit).toBe(3);
      expect(machine.stderr).toBe("");
      expect(parseJson(machine.stdout)).toMatchObject({
        message: "No planet named pluto.",
        result: {
          outcome: "refused",
          causeCode: "DOMAIN_PR_UNKNOWN_PLANET",
          exitCode: 3,
          repairAction: "Run pr list to see known planets.",
        },
      });
    },
    processWatchdog(2),
  );

  test(
    "failed result INTERNAL_RESULT_UNCHANGED prints two stderr lines and --json is unchanged",
    async () => {
      const plain = await invoke(["show", "--mode", "fail-internal"]);
      expect(plain.exit).toBe(1);
      expect(plain.stdout).toBe("");
      expect(plain.stderr).toBe(
        [
          "pr: The result could not be delivered safely. Follow the guidance and inspect effects independently before any new run. [INTERNAL_RESULT_UNCHANGED]",
          "Repair: Inspect the command, its input and independently observable resource before a new run.",
          "",
        ].join("\n"),
      );

      const machine = await invoke([
        "show",
        "--mode",
        "fail-internal",
        "--json",
      ]);
      expect(machine.exit).toBe(1);
      expect(machine.stderr).toBe("");
      expect(parseJson(machine.stdout)).toMatchObject({
        message:
          "The result could not be delivered safely. Follow the guidance and inspect effects independently before any new run.",
        result: {
          outcome: "failed",
          causeCode: "INTERNAL_RESULT_UNCHANGED",
          exitCode: 1,
          repairAction:
            "Inspect the command, its input and independently observable resource before a new run.",
        },
      });
    },
    processWatchdog(2),
  );

  test(
    "declared failed result prints two stderr lines",
    async () => {
      const plain = await invoke(["show", "--mode", "fail-domain"]);
      expect(plain.exit).toBe(3);
      expect(plain.stdout).toBe("");
      expect(plain.stderr).toBe(
        [
          "pr: Catalog lookup failed. [DOMAIN_PR_FAILED]",
          "Repair: Check the planet catalog and run pr show again.",
          "",
        ].join("\n"),
      );
    },
    processWatchdog(1),
  );

  test(
    "refused result whose message already contains Repair: prints only the single stderr line and --json is unchanged",
    async () => {
      const plain = await invoke(["show", "--mode", "refuse-with-repair"]);
      expect(plain.exit).toBe(3);
      expect(plain.stdout).toBe("");
      expect(plain.stderr).toBe(
        "pr: No planet named pluto. Repair: pass mars or earth. [DOMAIN_PR_UNKNOWN_PLANET]\n",
      );

      const leading = await invoke(["show", "--mode", "refuse-leading-repair"]);
      expect(leading.exit).toBe(3);
      expect(leading.stdout).toBe("");
      expect(leading.stderr).toBe(
        "pr: Repair: pass mars or earth. [DOMAIN_PR_UNKNOWN_PLANET]\n",
      );

      const machine = await invoke([
        "show",
        "--mode",
        "refuse-with-repair",
        "--json",
      ]);
      expect(machine.exit).toBe(3);
      expect(machine.stderr).toBe("");
      expect(parseJson(machine.stdout)).toMatchObject({
        message: "No planet named pluto. Repair: pass mars or earth.",
        result: {
          outcome: "refused",
          causeCode: "DOMAIN_PR_UNKNOWN_PLANET",
          exitCode: 3,
          repairAction: "Run pr list to see known planets.",
        },
      });
    },
    processWatchdog(3),
  );

  test(
    "Repair: detection is case-sensitive so lowercase repair: still prints the repair line",
    async () => {
      const plain = await invoke(["show", "--mode", "refuse-lowercase-repair"]);
      expect(plain.exit).toBe(3);
      expect(plain.stdout).toBe("");
      expect(plain.stderr).toBe(
        [
          "pr: No planet named pluto. repair: pass mars. [DOMAIN_PR_UNKNOWN_PLANET]",
          "Repair: Run pr list to see known planets.",
          "",
        ].join("\n"),
      );
    },
    processWatchdog(1),
  );

  test(
    "repairAction with newlines and tabs squeezes onto one Repair: line while --json keeps it raw",
    async () => {
      const plain = await invoke(["show", "--mode", "refuse-multiline"]);
      expect(plain.exit).toBe(3);
      expect(plain.stdout).toBe("");
      expect(plain.stderr).toBe(
        [
          "pr: Planet lookup refused. [DOMAIN_PR_MULTILINE_REPAIR]",
          "Repair: First check the list.   Then pass mars. Done.",
          "",
        ].join("\n"),
      );

      const machine = await invoke([
        "show",
        "--mode",
        "refuse-multiline",
        "--json",
      ]);
      expect(machine.exit).toBe(3);
      expect(machine.stderr).toBe("");
      expect(parseJson(machine.stdout)).toMatchObject({
        message: "Planet lookup refused.",
        result: {
          outcome: "refused",
          causeCode: "DOMAIN_PR_MULTILINE_REPAIR",
          exitCode: 3,
          repairAction: "First check the list.\n  Then pass mars.\r\n\tDone.",
        },
      });
    },
    processWatchdog(2),
  );

  test(
    "success output is unchanged in plain and --json modes",
    async () => {
      const plain = await invoke(["show", "--mode", "ok"]);
      expect(plain.exit).toBe(0);
      expect(plain.stderr).toBe("");
      expect(plain.stdout).toBe(
        [
          "mars has 2 moons.",
          "{",
          '  "planet": "mars",',
          '  "moons": 2',
          "}",
          "",
        ].join("\n"),
      );

      const machine = await invoke(["show", "--mode", "ok", "--json"]);
      expect(machine.exit).toBe(0);
      expect(machine.stderr).toBe("");
      expect(parseJson(machine.stdout)).toMatchObject({
        message: "mars has 2 moons.",
        result: {
          outcome: "success",
          causeCode: "SUCCESS_UNCHANGED",
          exitCode: 0,
          repairAction: null,
        },
      });
    },
    processWatchdog(2),
  );
});

function assertGeneratedRepairCase(
  outcome: "refused" | "failed",
  message: string,
  repairAction: string,
  embedRepair: boolean,
): void {
  const writes = renderHuman(
    "pr",
    buildEnvelope(outcome, message, repairAction),
  );
  expect(writes).toHaveLength(1);
  const write = writes[0];
  expect(write?.stream).toBe("stderr");
  const text = write?.text ?? "";
  expect(text.endsWith("\n")).toBe(true);

  const lines = text.slice(0, -1).split("\n");
  expect(lines.length === 1 || lines.length === 2).toBe(true);
  for (const line of lines) expect(line.trim().length).toBeGreaterThan(0);

  expect(countOccurrences(text, "Repair:")).toBe(1);
  if (embedRepair) {
    expect(lines).toHaveLength(1);
    return;
  }
  expect(lines).toHaveLength(2);
  expect(lines[1]?.startsWith("Repair: ")).toBe(true);
  expect(lines[1]?.startsWith("pr:")).toBe(false);
}

describe("property: generated messages and repair actions always hold the repair-line invariants", () => {
  test("200 seeded cases produce 1 or 2 non-blank stderr lines and Repair: once when absent and never twice", () => {
    let seed = 0x51a7_3190;
    const pick = <T>(items: readonly T[]): T => {
      seed = nextSeed(seed);
      const chosen = items[seed % items.length];
      if (chosen === undefined) throw new Error("Empty generator table.");
      return chosen;
    };

    for (let index = 0; index < 200; index++) {
      seed = nextSeed(seed);
      const outcome = seed % 2 === 0 ? "refused" : "failed";
      seed = nextSeed(seed);
      const embedRepair = seed % 3 === 0;
      const head = pick(messageFragments);
      const tail = pick(messageFragments);
      const message = embedRepair
        ? `${head} Repair: ${tail}`
        : `${head}\n${tail}`;
      const repairAction = `${pick(repairFragments)}\n${pick(repairFragments)}`;
      assertGeneratedRepairCase(outcome, message, repairAction, embedRepair);
    }
  });
});
