import { describe, expect, test } from "bun:test";
import {
  command,
  commonCauses,
  contractFor,
  runInProcess,
} from "../../../kernel/src/kernel/index.ts";
import type { InProcessResult } from "../../../kernel/src/kernel/index.ts";
import { spawnBounded } from "../kernel-repair/swarm-process.ts";
import { emptyInput, unchanged } from "../kernel-repair/shapes.ts";
import { deferred } from "./recording-host.ts";

const lateThrow = new URL("fixtures/late-throw-cli.ts", import.meta.url)
  .pathname;

function listenerCounts() {
  return {
    uncaughtException: process.listenerCount("uncaughtException"),
    unhandledRejection: process.listenerCount("unhandledRejection"),
    SIGINT: process.listenerCount("SIGINT"),
    SIGTERM: process.listenerCount("SIGTERM"),
    stdoutError: process.stdout.listenerCount("error"),
    stderrError: process.stderr.listenerCount("error"),
  };
}

function exitCodeOf(ran: InProcessResult): number {
  if (ran.kind === "stopped") throw new Error("Expected a run that ended.");
  return ran.exitCode;
}

const read = command({
  identity: "x.read",
  route: ["read"],
  summary: "Read.",
  input: emptyInput,
  capabilities: {},
  run: (_input, context) =>
    context.result(
      {
        commandIdentity: "x.read",
        causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
      },
      {
        message: "Read.",
        data: null,
        effects: unchanged,
      },
    ),
});

function heldContract(release: Promise<void>) {
  const hold = command({
    identity: "x.hold",
    route: ["hold"],
    summary: "Hold.",
    input: emptyInput,
    capabilities: {},
    run: async (_input, context) => {
      await release;
      return context.result(
        {
          commandIdentity: "x.hold",
          causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        },
        {
          message: "Held.",
          data: null,
          effects: unchanged,
        },
      );
    },
  });
  return contractFor({ cli: "x", commands: [read, hold] });
}

describe("an in-process run holds process listeners only while it runs", () => {
  test("after an in-process run returns, every process listener count is what it was before", async () => {
    const before = listenerCounts();
    const ran = await runInProcess(heldContract(Promise.resolve()))(["read"]);
    expect(exitCodeOf(ran)).toBe(0);
    expect(listenerCounts()).toEqual(before);
  });

  test("two overlapping in-process runs keep the listeners until the second settles", async () => {
    const before = listenerCounts();
    const held = deferred();
    const run = runInProcess(heldContract(held.promise));
    const second = run(["hold"]);
    const first = await run(["read"]);
    expect(exitCodeOf(first)).toBe(0);
    expect(listenerCounts().uncaughtException).toBe(
      before.uncaughtException + 1,
    );
    held.resolve();
    expect(exitCodeOf(await second)).toBe(0);
    expect(listenerCounts()).toEqual(before);
  });

  for (const late of ["error", "rejection"] as const)
    test(`an uncaught ${late} after an in-process run has returned is reported by the runtime and never reaches process.exit`, async () => {
      const ran = await spawnBounded([process.execPath, lateThrow, late], {
        env: { ...process.env },
      });
      expect({
        stdout: ran.stdout,
        reported: ran.stderr.includes(`late ${late}`),
        exitCalled: ran.stderr.includes("process.exit was called"),
        exitedNonZero: ran.exit !== 0,
      }).toEqual({
        stdout: "envelope 0\n",
        reported: true,
        exitCalled: false,
        exitedNonZero: true,
      });
    });

  test("an entry that gave onCrash keeps the listeners after its run returns, so a later error still reaches onCrash and exits 1", async () => {
    const ran = await spawnBounded([process.execPath, lateThrow, "heard"], {
      env: { ...process.env },
    });
    expect({ exit: ran.exit, stdout: ran.stdout, stderr: ran.stderr }).toEqual({
      exit: 1,
      stdout: "envelope 0\n",
      stderr: "onCrash heard late error\nprocess.exit was called\n",
    });
  });
});
