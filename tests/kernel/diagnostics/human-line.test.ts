import { afterAll, expect, test } from "bun:test";
import { chmodSync, mkdirSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { renderHuman } from "../../../kernel/src/kernel/human.ts";
import type {
  Diagnostics,
  Envelope,
} from "../../../kernel/src/kernel/types.ts";
import { cleanTrees, dojo, get, run, tree } from "./harness.ts";
import { machine } from "./support.ts";

afterAll(cleanTrees);

test("KF6.a human-line-available file: the line names the run's private log", async () => {
  const where = tree();
  const human = await run({ argv: ["read"], tree: where });
  expect({ exit: human.exit, stderr: human.stderr }).toEqual({
    exit: 0,
    stderr: "",
  });
  const lines = human.stdout.split("\n");
  const last = lines.at(-2) ?? "";
  expect(last.startsWith("Diagnostics: ")).toBe(true);
  const file = last.slice("Diagnostics: ".length);
  expect(file.startsWith(`${where.dir}/`)).toBe(true);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(lines.slice(0, -2).join("\n")).not.toContain("Diagnostics:");
  const twin = await run({ argv: ["read", ...machine], tree: tree() });
  expect(twin.exit).toBe(0);
  expect(twin.stdout).not.toContain("Diagnostics:");
  expect(get(twin.envelope, "diagnostics", "status")).toBe("available");
}, 60_000);

test("KF6.f clean-success-no-line: the real add-on with zero records reports closed false and prints no line", async () => {
  const script = { records: 0 };
  const human = await run({ argv: ["read"], tree: tree(), script });
  expect({ exit: human.exit, stderr: human.stderr }).toEqual({
    exit: 0,
    stderr: "",
  });
  expect(human.stdout).toBe('Read specimen data.\n{\n  "records": 0\n}\n');
  const twin = await run({ argv: ["read", ...machine], tree: tree(), script });
  expect(twin.exit).toBe(0);
  expect(get(twin.envelope, "diagnostics")).toEqual({
    status: "available",
    file: null,
    sinkFailure: null,
    droppedRecords: 0,
    unflushedRecords: 0,
    truncatedRecords: 0,
    countsComplete: true,
    closed: false,
  });
}, 60_000);

function sampleEnvelope(
  diagnostics: Diagnostics,
  outcome: Envelope["result"]["outcome"] = "success",
): Envelope {
  return {
    contractVersion: "3.0",
    message: outcome === "success" ? "Done." : "Failed.",
    availablePaths: [],
    result: {
      runId: "run-1",
      commandIdentity: "dxs.read",
      outcome,
      effectClass: "inspect",
      transactionState: "unchanged",
      causeCode:
        outcome === "success"
          ? "SUCCESS_UNCHANGED"
          : "INTERNAL_RESULT_UNCHANGED",
      failureClass: outcome === "success" ? null : "internal",
      exitCode: outcome === "success" ? 0 : 1,
      data: null,
      retryable: false,
      repairAction: outcome === "success" ? null : "Retry.",
      effects: {
        completed: [],
        remaining: [],
        uncertain: [],
        inventoryComplete: true,
      },
      next: { kind: "done" },
    },
    diagnostics,
  };
}

function diagnosticsOutputLine(
  diagnostics: Diagnostics,
  environment?: Readonly<Record<string, string | undefined>>,
  outcome: Envelope["result"]["outcome"] = "success",
): string {
  const writes = renderHuman(
    "dxs",
    sampleEnvelope(diagnostics, outcome),
    undefined,
    environment,
  );
  const line = writes.find((item) => item.text.startsWith("Diagnostics: "));
  if (!line) throw new Error("Expected a Diagnostics human line.");
  return line.text;
}

test("AC-03: the human line for capacity names the diagnostics folder, clarifies the log folder limit and lock wait, and gives a repair sentence", async () => {
  const where = tree();
  mkdirSync(where.dir, { recursive: true, mode: 0o700 });
  for (const path of [
    where.state,
    join(where.state, dojo),
    join(where.state, dojo, "dxs"),
    where.dir,
  ])
    chmodSync(path, 0o700);
  for (let index = 0; index < 10; index += 1) {
    const filePath = join(where.dir, `open-${index}.jsonl`);
    writeFileSync(filePath, "{}\n", { mode: 0o600 });
    chmodSync(filePath, 0o600);
  }

  const human = await run({ argv: ["read"], tree: where });
  expect({ exit: human.exit, stderr: human.stderr }).toEqual({
    exit: 0,
    stderr: "",
  });
  const line = human.stdout.split("\n").at(-2) ?? "";
  expect(line.startsWith("Diagnostics: ")).toBe(true);
  expect(line).toContain(where.dir);
  expect(line).toContain("log folder's own limit, not the disk");
  expect(line).toContain("another run held its lock");
  expect(line).toContain(
    `Wait for other runs to finish, or delete old logs and their markers in ${where.dir}.`,
  );

  const lockTree = tree();
  mkdirSync(join(lockTree.dir, ".allocation-lock"), {
    recursive: true,
    mode: 0o700,
  });
  for (const path of [
    lockTree.state,
    join(lockTree.state, dojo),
    join(lockTree.state, dojo, "dxs"),
    lockTree.dir,
    join(lockTree.dir, ".allocation-lock"),
  ])
    chmodSync(path, 0o700);
  writeFileSync(join(lockTree.dir, ".allocation-lock", "holder"), "");
  const locked = await run({ argv: ["read"], tree: lockTree });
  expect({ exit: locked.exit, stderr: locked.stderr }).toEqual({
    exit: 0,
    stderr: "",
  });
  const lockedLine = locked.stdout.split("\n").at(-2) ?? "";
  expect(lockedLine).toContain(lockTree.dir);
  expect(lockedLine).toContain("another run held its lock");
  expect(lockedLine).toContain(
    `Wait for other runs to finish, or delete old logs and their markers in ${lockTree.dir}.`,
  );
}, 60_000);

test("AC-03.class: renderHuman keeps every non-capacity diagnostics message byte-identical and resolves both XDG_STATE_HOME and HOME fallback for capacity", () => {
  const baseFacts = {
    droppedRecords: 1,
    unflushedRecords: 0,
    truncatedRecords: 0,
    countsComplete: true,
    closed: false,
  } as const;

  expect(
    diagnosticsOutputLine(
      { status: "available", file: null, sinkFailure: null, ...baseFacts },
      {},
      "failed",
    ),
  ).toBe("Diagnostics: no log file\n");

  for (const failure of ["setup", "write", "flush-timeout", "close"] as const)
    expect(
      diagnosticsOutputLine(
        { status: "available", file: null, sinkFailure: failure, ...baseFacts },
        {},
      ),
    ).toBe(`Diagnostics: no log file (${failure})\n`);

  expect(
    diagnosticsOutputLine(
      {
        status: "available",
        file: "/var/tmp/run.jsonl",
        sinkFailure: null,
        ...baseFacts,
      },
      {},
    ),
  ).toBe("Diagnostics: /var/tmp/run.jsonl\n");

  for (const failure of [
    "capacity",
    "setup",
    "write",
    "flush-timeout",
    "close",
  ] as const)
    expect(
      diagnosticsOutputLine(
        {
          status: "available",
          file: "/var/tmp/run.jsonl",
          sinkFailure: failure,
          ...baseFacts,
        },
        {},
      ),
    ).toBe(`Diagnostics: /var/tmp/run.jsonl (incomplete: ${failure})\n`);

  for (const reason of ["status-invalid", "status-unavailable"] as const) {
    expect(
      diagnosticsOutputLine({ status: "unavailable", reason, trusted: {} }, {}),
    ).toBe(`Diagnostics: unavailable (${reason})\n`);
    expect(
      diagnosticsOutputLine(
        {
          status: "unavailable",
          reason,
          trusted: { file: "/var/tmp/run.jsonl" },
        },
        {},
      ),
    ).toBe(
      `Diagnostics: unavailable (${reason}); log file /var/tmp/run.jsonl\n`,
    );
  }

  const capacityStatus: Diagnostics = {
    status: "available",
    file: null,
    sinkFailure: "capacity",
    ...baseFacts,
  };
  const xdgLine = diagnosticsOutputLine(capacityStatus, {
    XDG_STATE_HOME: "/var/tmp/xdg-state",
  });
  expect(xdgLine).toBe(
    "Diagnostics: no log file (capacity: /var/tmp/xdg-state/my-agent-dojo/dxs/diagnostics reached the log folder's own limit, not the disk, or another run held its lock). Wait for other runs to finish, or delete old logs and their markers in /var/tmp/xdg-state/my-agent-dojo/dxs/diagnostics.\n",
  );

  const homeLine = diagnosticsOutputLine(capacityStatus, {
    HOME: "/home/example",
  });
  expect(homeLine).toBe(
    "Diagnostics: no log file (capacity: /home/example/.local/state/my-agent-dojo/dxs/diagnostics reached the log folder's own limit, not the disk, or another run held its lock). Wait for other runs to finish, or delete old logs and their markers in /home/example/.local/state/my-agent-dojo/dxs/diagnostics.\n",
  );

  const unknownEnvLine = diagnosticsOutputLine(capacityStatus, {});
  expect(unknownEnvLine).toBe(
    "Diagnostics: no log file (capacity: the diagnostics log folder reached its own limit, not the disk, or another run held its lock). Wait for other runs to finish, or delete old logs and their markers in the diagnostics folder.\n",
  );
});
