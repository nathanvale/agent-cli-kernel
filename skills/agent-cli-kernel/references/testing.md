# Testing a command

A command needs two kinds of test. The code is from the
[example tests](example-tests.md).

## In process

`runInProcess(contract, setup)` returns a function that runs one invocation
inside the test and returns its result. Nothing is printed. A command that
uses the programs add-on still starts the programs it declares. The example
builds its contract in a function, so each test can pass its own folder and
opener:

```ts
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
```

- `kind` is `envelope` for a run that produced a result. Narrow on it first.
  `runInProcess` returns `kind: "stopped"` after a stop signal, and
  `kind: "no-envelope"` when even the run's fallback failed to give a valid
  envelope.
- `setup` also takes `onCrash` for crash-path tests. After an uncaught error
  or unhandled rejection while one of that entry's runs is in flight, the
  kernel stops owned programs, writes an emergency record only when
  `setup.emergencyRecord` is supplied (without one nothing is written), and
  calls `onCrash` once with the error before exiting non-zero. Once no
  in-process run is in flight, the kernel removes its process listeners, so a
  later error reaches the test runner. When nested inside a live `runProcess`
  run, settling an in-process run removes only its own subscription and leaves
  the outer run's listeners in place.
- `envelope` is the validated envelope that `--json` would write.
  `envelope.result` holds `causeCode`, `outcome`, `exitCode`, `data`, the
  `repairAction` repair action and the `next` or `handoff` guidance.
- `envelope.availablePaths` carries the sorted list of command identities on
  `--help`, `--discover`, `--discover-command` and `USAGE_UNKNOWN_COMMAND`
  refusals, and `[]` on every other result.
- Assert the cause, the exit code and the data of each result:

```ts
test("show refuses a planet it does not know and points at list", async () => {
  expect(await resultOf(["show", "pluto"])).toMatchObject({
    exitCode: 3,
    outcome: "refused",
    causeCode: "DOMAIN_MOONS_UNKNOWN_PLANET",
    data: null,
    next: { kind: "command", command: "moons.list", args: [] },
  });
});
```

## Recorded process path

Use `runProcessRecorded(contract, setup)` from `agent-cli-kernel/testing`
when a test needs what the CLI actually prints (plain renderer output,
`--help`, `stderr` messages, terminal status, or `--json` text) without
spawning a child process. `runInProcess` returns only the JSON envelope and
never runs the plain renderer; `runProcessRecorded` runs the same process
path as `runProcess` against a per-call fake host and resolves to
`{ exitCode, stdout, stderr }`, which passes straight into
`readProcessResult`:

```ts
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
```

- Pass `options.env` (`COLUMNS`, `NO_OSC_STATUS`) and
  `options.stderrIsTerminal` to control column wrapping and terminal status.
  Each call uses a fresh fake host, so overlapping recorded runs share nothing
  and never touch `process.stdout`, `process.stderr`, `process.exit`,
  `process.exitCode` or process listeners.
- Never patch `process.exit`, `process.stdout.write` or `process.stderr.write`
  around `runProcess`. `runProcess`'s drain path sets `process.exitCode` and
  arms a drain timer that can call `process.exit` after your test restores
  the spy, ending the test runner early.
- What `runProcessRecorded` cannot see:
  - Direct `console` or `Bun.write` output bypasses the kernel recorder
    (kernel lint already refuses direct output in command code).
  - Raw passthrough commands are withheld, just as under `runInProcess`, so
    no child program inherits real stdio; test those through a spawned CLI.
  - A reader closing stdout early requires a real pipe through a spawned CLI.

## Through the real process

Reach each station you declare as `required` with a test through the real
process. Start the real entry file and check what a caller sees:
the exit code, stdout and stderr.

```ts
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
```

```ts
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
```

```ts
test("a refusal exits with its cause's code and writes the message and repair lines to stderr", () => {
  const ran = invoke("show", "pluto");
  expect(ran.exitCode).toBe(3);
  expect(ran.stdout).toBe("");
  expect(ran.stderr).toBe(
    "moons: No planet named pluto. [DOMAIN_MOONS_UNKNOWN_PLANET]\nRepair: Use a planet that the list command returns.\n",
  );
});
```

A command that declares a [plain renderer](commands.md#plain-output) prints
its message, then its lines:

```ts
test("list without --json prints the message, then one planet per line", () => {
  const ran = invoke("list", "--at-least", "1");
  expect(ran.exitCode).toBe(0);
  expect(ran.stderr).toBe("");
  expect(ran.stdout).toBe("2 planets.\n  earth\n  mars\n");
});
```

The lines print only for a success the command's own handler returned. A
refusal or failure, or an invalid renderer, prints the default output.

- Bound each child below its test's timeout, so a hung child fails its
  test instead of outliving it. `setDefaultTimeout` raises the file's test
  timeout above the child's 20 second bound.
- With `--json`, every result is one envelope on stdout, and stderr is
  empty. Read a `--json` run with `await readProcessResult(...)`, then assert
  the literal cause, state and data the test expects. Import
  `readProcessResult` from `agent-cli-kernel/testing` and pass the contract
  built by your CLI's factory function; it validates stdout, stderr, the
  contract, and exit code parity in one call so tests do not parse stdout with
  `JSON.parse` by hand.
- Test a command with held-open stdin through the real process (for example, a
  pipe left open), so a command that blocks on stdin fails its test instead of
  passing only because stdin was closed.
- The kernel's lint refuses `Bun.spawnSync` in `src/`, not in tests.

## Reach every station

- `reachability: "required"` is a test duty, not a start-up check. Prove it
  with verify-cli's `sweep` and `report`, which list every station still owed.
  Discovery lists what a command can return, not what it did. See
  `node_modules/agent-cli-kernel/skills/verify-cli/SKILL.md`.
- Write one test for each station the command declares: its success and
  each refusal or failure.
- Reach a result by making its condition real: input that names a missing
  thing, or a temporary folder that holds the wrong contents. Keep test
  switches out of `src/`.
- When a result depends on something outside the process, such as a folder
  or a clock, build the contract in a function that takes it as a parameter.
  A test then passes its own.
- A result that is hard to reach is still `required`. See
  [reachability](stations.md#reachability).

## Discovery snapshots

To catch unintended contract drift in tests, snapshot the CLI's discovery
data:

- `--discover-all --json` returns `contractVersion`, `stationProseSource`,
  `exitMeanings`, `signalExits`, `effectExclusions` and every command's
  `{ command, semantics, ifNoResult, input, stations }`, with each station's
  `trigger`, `guidance` and `repairAction` omitted.
- `--discover-command <identity> --json` returns one command's
  `{ command, semantics, ifNoResult, input, stations }`, including each
  station's `trigger`, `guidance` and `repairAction` (and omitting
  `independentObservable`, which discovery never prints).
- Across runs, `envelope.result.runId` changes on every invocation, while
  `envelope.result.data` does not change from run to run. Discovery envelopes
  never carry `envelope.diagnostics`, even when the diagnostics add-on is
  installed and supplied, because built-in navigation returns before any
  capability or reporter attaches.
- Snapshot `envelope.result.data` from `--discover-all --json` (or strip
  `result.runId` if snapshotting the whole envelope) to pin routes, inputs
  and cause codes.
- Snapshot `envelope.result.data` from `--discover-command <identity> --json`
  for any command whose `trigger`, `guidance` or `repairAction` is part of
  the tested contract.

## Testing a changing command

Build the contract in a function, as [testing](#in-process)
shows, so each test passes its own state folder and opener. Prove that a
non-zero opener fails with a handoff, leaves nothing pending, and lets the
next visit to that planet run:

```ts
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
```

A second test in [example tests](example-tests.md) symlinks `earth.txt` to
`/dev/null` so the page read-back returns false: the opener does not run,
`pending` lists `earth` by planet, a second visit to `earth` is refused as
unresolved, and a visit to `mars` succeeds.

Then drive the real CLI with verify-cli's changing-command feature, in
`node_modules/agent-cli-kernel/skills/verify-cli/features/changing-command.md`.
Its scenario runs a first change, a second run, an empty report, a run
stopped by its time limit, the refusal and the listing it leaves, and a
change to another scope.

A fast `repository-local` command with no external program finishes before a
step time limit can interrupt it. To reach `transactionState: "unknown"` and
an unresolved case without a test seam in `src/`, prepare a real filesystem
condition in `{scratch}` with a `"runner": "bun"` setup step before running
the command:

- For a direct file write, symlink the destination file to `/dev/null` so
  `readBack` returns `false`.
- For an atomic write-and-rename (which replaces a symlink), keep the
  existing target file readable so pre-transaction look-ups pass, and set
  the target's parent folder to mode `0o555` so creating the temp file or
  renaming throws `EACCES` inside `transaction.record`. When `operation`
  throws after `transaction.record` starts, the state add-on records
  `effect-unconfirmed`, returns `transactionState: "unknown"`, and leaves
  an unresolved case that blocks the next run on that scope while another
  scope in a separate writable folder succeeds (a second scope in the
  `0o555` folder fails too). Restore mode `0o755` in a later `"runner":
  "bun"` step so `verify-cli cleanup` can remove `{scratch}`.
