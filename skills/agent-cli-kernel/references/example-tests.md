# Example CLI tests

These are the tests for `moons` from [example](example.md): in-process tests
for each command and station, and real-process tests through `src/cli.ts`.

This document is written from those files, so copy from it freely. Paths are
from the root of your repository.

## `tests/commands.test.ts`

```ts
import { afterAll, expect, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { runInProcess } from "agent-cli-kernel";
import type { Declaration } from "agent-cli-kernel/addons/state";
import { moonsCli } from "../src/commands.ts";

const homes: string[] = [];

afterAll(() => {
  for (const home of homes) rmSync(home, { recursive: true, force: true });
});

function moonsIn(home: string, opener: string) {
  const cli = moonsCli(home, opener);
  const run = runInProcess(cli.contract, cli.setup);
  return async (argv: readonly string[]) => {
    const ran = await run(argv);
    if (ran.kind !== "envelope")
      throw new Error(`Expected an envelope, got ${ran.kind}.`);
    return ran.envelope.result;
  };
}

function newHome() {
  const home = mkdtempSync(join(tmpdir(), "moons-"));
  homes.push(home);
  return home;
}

const resultOf = moonsIn(newHome(), "/usr/bin/true");

test("list returns every planet, or only those with enough moons", async () => {
  expect(await resultOf(["list"])).toMatchObject({
    exitCode: 0,
    causeCode: "SUCCESS_UNCHANGED",
    data: { planets: ["venus", "earth", "mars"] },
  });
  expect(await resultOf(["list", "--at-least", "2"])).toMatchObject({
    data: { planets: ["mars"] },
  });
});

test("show returns a known planet's moons", async () => {
  expect(await resultOf(["show", "mars"])).toMatchObject({
    exitCode: 0,
    causeCode: "SUCCESS_UNCHANGED",
    data: { planet: "mars", moons: 2 },
  });
});

test("show refuses a planet it does not know and points at list", async () => {
  expect(await resultOf(["show", "pluto"])).toMatchObject({
    exitCode: 3,
    outcome: "refused",
    causeCode: "DOMAIN_MOONS_UNKNOWN_PLANET",
    data: null,
    next: { kind: "command", command: "moons.list", args: [] },
  });
});

test("visit writes the planet's page and launches the opener", async () => {
  const home = newHome();
  expect(await moonsIn(home, "/usr/bin/true")(["visit", "mars"])).toMatchObject(
    {
      exitCode: 0,
      causeCode: "SUCCESS_COMPLETED",
      transactionState: "completed",
      effects: { completed: ["planet.record", "viewer.launch"] },
    },
  );
  expect(readFileSync(join(home, "visits", "mars.txt"), "utf8")).toBe(
    "mars has 2 moons.\n",
  );
});

test("a non-zero opener fails with a handoff and leaves nothing pending, so the next visit runs", async () => {
  const home = newHome();
  const failing = moonsIn(home, "/usr/bin/false");
  expect(await failing(["visit", "earth"])).toMatchObject({
    exitCode: 3,
    outcome: "failed",
    causeCode: "DOMAIN_MOONS_VISIT_NOT_OPENED",
    transactionState: "completed",
    effects: { completed: ["planet.record", "viewer.launch"] },
    handoff: { owner: "human" },
  });
  expect(await failing(["pending"])).toMatchObject({
    data: { unfinished: [] },
  });
  expect(
    await moonsIn(home, "/usr/bin/true")(["visit", "earth"]),
  ).toMatchObject({
    causeCode: "SUCCESS_COMPLETED",
  });
});

test("an unconfirmed page skips the opener, leaves a case pending names by planet, and blocks only that planet", async () => {
  const home = newHome();
  mkdirSync(join(home, "visits"), { recursive: true });
  symlinkSync("/dev/null", join(home, "visits", "earth.txt"));
  const run = moonsIn(home, "/usr/bin/true");
  expect(await run(["visit", "earth"])).toMatchObject({
    exitCode: 3,
    outcome: "failed",
    causeCode: "DOMAIN_MOONS_VISIT_UNCONFIRMED",
    transactionState: "unknown",
    effects: {
      completed: [],
      remaining: ["viewer.launch"],
      uncertain: ["planet.record"],
    },
  });
  expect(await run(["pending"])).toMatchObject({
    data: {
      unfinished: [
        { planet: "earth", effects: ["planet.record", "viewer.launch"] },
      ],
    },
  });
  expect(await run(["visit", "earth"])).toMatchObject({
    exitCode: 3,
    outcome: "refused",
    causeCode: "DOMAIN_MOONS_VISIT_UNRESOLVED",
  });
  expect(await run(["visit", "mars"])).toMatchObject({
    causeCode: "SUCCESS_COMPLETED",
  });
});

test("a relative opener still lets list and show run while visit refuses before opening a transaction", async () => {
  const home = newHome();
  const run = moonsIn(home, "relative/opener");
  expect(await run(["list"])).toMatchObject({
    exitCode: 0,
    causeCode: "SUCCESS_UNCHANGED",
    data: { planets: ["venus", "earth", "mars"] },
  });
  expect(await run(["show", "earth"])).toMatchObject({
    exitCode: 0,
    causeCode: "SUCCESS_UNCHANGED",
    data: { planet: "earth", moons: 1 },
  });
  expect(await run(["visit", "earth"])).toMatchObject({
    exitCode: 3,
    outcome: "refused",
    transactionState: "unchanged",
    causeCode: "DOMAIN_MOONS_OPENER_INVALID",
    data: null,
  });
  expect(await run(["pending"])).toMatchObject({
    data: { unfinished: [] },
  });
});

test("a state declaration may set supersedeUnresolved for a command safe to run again", () => {
  const declaration: Declaration = {
    command: "moons.visit",
    scope: { resources: [{ resource: "planet", key: "earth" }] },
    facts: { planet: "earth" },
    supersedeUnresolved: true,
  };
  expect(declaration.supersedeUnresolved).toBe(true);
});
```

## `tests/cli.test.ts`

```ts
import { expect, setDefaultTimeout, test } from "bun:test";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  readProcessResult,
  runProcessRecorded,
} from "agent-cli-kernel/testing";
import { moonsCli } from "../src/commands.ts";

const { contract, setup } = moonsCli(
  join(tmpdir(), "moons-contract"),
  "/usr/bin/true",
);

const cli = join(import.meta.dir, "../src/cli.ts");

setDefaultTimeout(30_000);

function invoke(...argv: string[]) {
  const ran = Bun.spawnSync([process.execPath, cli, ...argv], {
    timeout: 20_000,
  });
  return {
    exitCode: ran.exitCode,
    stdout: ran.stdout.toString(),
    stderr: ran.stderr.toString(),
  };
}

test("show --json writes one envelope to stdout and exits 0", async () => {
  const ran = invoke("show", "mars", "--json");
  const reading = await readProcessResult(contract, ran);
  expect(reading).toMatchObject({
    kind: "valid",
    envelope: {
      contractVersion: "3.0.0",
      result: {
        commandIdentity: "moons.show",
        causeCode: "SUCCESS_UNCHANGED",
        transactionState: "unchanged",
        data: { planet: "mars", moons: 2 },
      },
    },
  });
});

test("show without --json prints the message, then the data", () => {
  const ran = invoke("show", "mars");
  expect(ran.exitCode).toBe(0);
  expect(ran.stdout).toBe(
    [
      "mars has 2 moons.",
      "{",
      '  "planet": "mars",',
      '  "moons": 2',
      "}",
      "",
    ].join("\n"),
  );
});

test("a refusal exits with its cause's code and writes the message and repair lines to stderr", () => {
  const ran = invoke("show", "pluto");
  expect(ran.exitCode).toBe(3);
  expect(ran.stdout).toBe("");
  expect(ran.stderr).toBe(
    "moons: No planet named pluto. [DOMAIN_MOONS_UNKNOWN_PLANET]\nRepair: Use a planet that the list command returns.\n",
  );
});

test("list without --json prints the message, then one planet per line", () => {
  const ran = invoke("list", "--at-least", "1");
  expect(ran.exitCode).toBe(0);
  expect(ran.stderr).toBe("");
  expect(ran.stdout).toBe("2 planets.\n  earth\n  mars\n");
});

test("list without --json prints the same lines through runProcessRecorded", async () => {
  const ran = await runProcessRecorded(contract, setup)(
    ["list", "--at-least", "1"],
    { env: { COLUMNS: "80", NO_OSC_STATUS: "1" } },
  );
  expect(ran).toEqual({
    exitCode: 0,
    stdout: "2 planets.\n  earth\n  mars\n",
    stderr: "",
  });
});

test("list runs through the real entry", async () => {
  const ran = invoke("list", "--at-least", "1", "--json");
  const reading = await readProcessResult(contract, ran);
  expect(reading).toMatchObject({
    kind: "valid",
    envelope: {
      result: {
        causeCode: "SUCCESS_UNCHANGED",
        transactionState: "unchanged",
        data: { planets: ["earth", "mars"] },
      },
    },
  });
});
```
