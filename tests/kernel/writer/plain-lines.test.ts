import { describe, expect, test } from "bun:test";
import { comparableEnvelope } from "../../../kernel/src/kernel/comparison.ts";
import { runProcessOn } from "../../../kernel/src/kernel/lifecycle.ts";
import { record } from "../../../kernel/src/kernel/validation/primitives.ts";
import {
  processWatchdog,
  spawnBounded,
} from "../kernel-repair/swarm-process.ts";
import { recordingHost } from "../lifecycle/recording-host.ts";
import { marker, plainCli } from "./plain-commands.ts";

const entry = new URL("fixtures/plain-cli.ts", import.meta.url).pathname;
const more = (count: number) =>
  `(${String(count)} more lines not shown; the --json result carries every fact.)`;

async function printed(argv: readonly string[], renderer = true) {
  const recorded = recordingHost();
  const { contract, setup } = plainCli(renderer);
  await runProcessOn(contract, setup, () => recorded.host)(argv);
  const stream = (name: "stdout" | "stderr") =>
    recorded.writes
      .filter((write) => write.stream === name)
      .map((write) => write.text)
      .join("");
  return {
    code: recorded.exits[0],
    stdout: stream("stdout"),
    stderr: stream("stderr"),
  };
}

async function entryRun(argv: readonly string[]) {
  const run = await spawnBounded([process.execPath, entry, "with", ...argv], {
    env: { ...process.env },
  });
  return { code: run.exit, stdout: run.stdout, stderr: run.stderr };
}

async function machine(argv: readonly string[], renderer: boolean) {
  const run = await printed([...argv, "--json"], renderer);
  expect(run.stderr).toBe("");
  const envelope: unknown = JSON.parse(run.stdout);
  return { code: run.code, envelope };
}

const body = (...lines: readonly string[]) => `${lines.join("\n")}\n`;
const success = "Checked 8 planets: 2 findings.";
const findings = [
  "  planets.3.name  unknown-moon",
  "  planets.5.mass  out-of-range",
  `Next: fix every finding (${marker}).`,
];
const refusalLine =
  "pl: The check found 2 findings. [DOMAIN_PL_CHECK_REFUSED]\nRepair: Fix every finding.\n";
const failureLine =
  "pl: The check could not finish. [DOMAIN_PL_CHECK_FAILED]\nRepair: Run the check again.\n";

describe("a success prints the message line, then the renderer's lines", () => {
  test("findings print one per line on stdout with no JSON dump", async () => {
    expect(await printed(["check"])).toEqual({
      code: 0,
      stdout: body(success, ...findings),
      stderr: "",
    });
    expect(await printed(["check", "--kind", "empty"])).toEqual({
      code: 0,
      stdout: body(success),
      stderr: "",
    });
  });
  test(
    "the production entry prints the same text",
    async () => {
      expect(await entryRun(["check"])).toEqual({
        code: 0,
        stdout: body(success, ...findings),
        stderr: "",
      });
    },
    processWatchdog(1),
  );
});

describe("a refusal or failure prints today's one stderr line", () => {
  for (const [outcome, line] of [
    ["refuse", refusalLine],
    ["fail", failureLine],
  ] as const) {
    test(`${outcome}: the renderer's marker never appears`, async () => {
      const run = await printed(["check", "--outcome", outcome]);
      expect(run).toEqual({ code: 3, stdout: "", stderr: line });
      expect(run).toEqual(
        await printed(["check", "--outcome", outcome], false),
      );
    });
  }
  test(
    "the production entry prints the same refusal line",
    async () => {
      expect(await entryRun(["check", "--outcome", "refuse"])).toEqual({
        code: 3,
        stdout: "",
        stderr: refusalLine,
      });
    },
    processWatchdog(1),
  );
});

describe("every renderer line passes the line filter", () => {
  test("control, format and separator characters print as spaces; leading spaces stay", async () => {
    expect((await printed(["check", "--kind", "hostile"])).stdout).toBe(
      body(
        success,
        "  esc [31mred [0m",
        "cr lf tab nul end",
        "c1 bidi zero ls ps end",
        "    trailing",
      ),
    );
  });
  for (const [width, shown] of [
    [2000, 2000],
    [2001, 2000],
    [3000, 2000],
  ] as const)
    test(`a ${String(width)}-character line prints ${String(shown)}`, async () => {
      const run = await printed([
        "check",
        "--kind",
        "long",
        "--width",
        String(width),
      ]);
      expect(run.stdout).toBe(body(success, "z".repeat(shown)));
    });
});

function many(count: number, width: number) {
  return [
    "check",
    "--kind",
    "many",
    "--count",
    String(count),
    "--width",
    String(width),
  ];
}
const numbered = (count: number, width: number) =>
  Array.from({ length: count }, (_, index) =>
    String(index).padStart(width, "0"),
  );

describe("the renderer's output is bounded", () => {
  test("1,000 lines print in full; 1,001 print 1,000 and a more-lines line", async () => {
    expect((await printed(many(1000, 1))).stdout).toBe(
      body(success, ...numbered(1000, 1)),
    );
    expect((await printed(many(1001, 1))).stdout).toBe(
      body(success, ...numbered(1000, 1), more(1)),
    );
  });
  test("100,000 characters print in full; one line past the bound is not shown", async () => {
    expect((await printed(many(50, 2000))).stdout).toBe(
      body(success, ...numbered(50, 2000)),
    );
    expect((await printed(many(53, 2000))).stdout).toBe(
      body(success, ...numbered(50, 2000), more(3)),
    );
  });
  for (const kind of ["throws", "promise", "rejects", "object", "number"])
    test(`a renderer result of kind ${kind} gets today's rendering`, async () => {
      const argv = ["check", "--kind", kind];
      const run = await printed(argv);
      expect(run.code).toBe(0);
      expect(run).toEqual(await printed(argv, false));
      expect(run.stdout).not.toContain(marker);
    });
});

const kernelBuilt: readonly (readonly string[])[] = [
  ["check", "--bogus"],
  ["check", "--outcome", "wait", "--deadline-ms", "50"],
  ["check", "--outcome", "throw"],
  ["check", "--outcome", "nan"],
  ["guarded"],
  ["pick"],
];

describe("only a result the handler built reaches the renderer", () => {
  for (const argv of kernelBuilt)
    test(`${argv.join(" ")} prints what it prints without a renderer`, async () => {
      const run = await printed(argv);
      expect(run.code).not.toBe(0);
      expect(run).toEqual(await printed(argv, false));
      expect(run.stdout + run.stderr).not.toContain(marker);
    });
  test("the implicit success of a command with no stations prints the marker", async () => {
    expect(await printed(["bare"])).toEqual({
      code: 0,
      stdout: body("Bare report.", ...findings),
      stderr: "",
    });
  });
  test("a handler-selected SCHEMA_INVALID_INPUT is a refusal and prints the message and repair lines", async () => {
    expect(await printed(["check", "--outcome", "schema"])).toEqual({
      code: 4,
      stdout: "",
      stderr:
        "pl: The fixture input was invalid. [SCHEMA_INVALID_INPUT]\nRepair: Correct the input.\n",
    });
  });
});

const everyCase: readonly (readonly string[])[] = [
  ["check"],
  ["check", "--kind", "hostile"],
  ["check", "--outcome", "refuse"],
  ["check", "--outcome", "fail"],
  ["check", "--outcome", "schema"],
  ["check", "--kind", "throws"],
  many(1001, 1),
  ["bare"],
  ...kernelBuilt,
];

describe("--json and discovery do not change", () => {
  test("each --json envelope equals the one without a renderer, and each human exit and cause equal the machine twin's", async () => {
    for (const argv of everyCase) {
      const held = await machine(argv, true);
      const bare = await machine(argv, false);
      expect(comparableEnvelope(held.envelope)).toBe(
        comparableEnvelope(bare.envelope),
      );
      const human = await printed(argv);
      const cause: unknown =
        /\[([A-Z0-9_]+)\]$/mu.exec(human.stderr)?.[1] ?? null;
      const result = record(held.envelope) ? held.envelope.result : null;
      const machineCause = record(result) ? result.causeCode : null;
      expect({ code: human.code, cause }).toEqual({
        code: held.code,
        cause: held.code === 0 ? null : machineCause,
      });
    }
  });
  for (const argv of [
    ["--discover"],
    ["--discover-all"],
    ["--discover-command", "pl.check"],
    ["--help"],
  ])
    test(`${argv[0] ?? ""} prints the same bytes with and without a renderer`, async () => {
      for (const asked of [argv, [...argv, "--json"]]) {
        const held = await printed(asked);
        const bare = await printed(asked, false);
        expect(held.stdout.replace(/"runId":"[^"]+"/u, "")).toBe(
          bare.stdout.replace(/"runId":"[^"]+"/u, ""),
        );
        expect({ code: held.code, stderr: held.stderr }).toEqual({
          code: 0,
          stderr: "",
        });
      }
    });
});
