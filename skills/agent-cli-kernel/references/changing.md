# Writing a changing command

Paths are from the repository root. Code is from the [example](example.md) and
[example tests](example-tests.md): `visit <planet>` writes the planet's page
and launches an opener to show it; `pending` lists unfinished visits.

## When a command is changing

A command that changes a file, program state, or anything else is a changing
command. Its effect class is `repository-local` or `external` (`visit` is
`external`, because it asks another program to act). A look-only command is
never changing; see [commands](commands.md).

It needs three things:

- `"state"` in `installedAddons`, and `"programs"` too when it starts a
  program. See [commands](commands.md#choose-add-ons).
- One state add-on from `stateAddon({ root, report })`. `root` is the state
  folder. `report` names the command that lists unfinished changes.
- The declaration from `changing({...})`.

```ts
import {
  programDetails,
  programsAddon,
} from "agent-cli-kernel/addons/programs";
import { stateAddon } from "agent-cli-kernel/addons/state";
```

```ts
const state = stateAddon({
  root: join(home, "state"),
  report: "moons.pending",
});
```

Resolve the default state folder with `xdgBaseFolder(process.env, "state")`
from `agent-cli-kernel/xdg-base` under
`join(base, "my-agent-dojo", cli, "state")` (falling back to
`join(homedir(), ".local", "state")` when `xdgBaseFolder` returns
`undefined`). Diagnostics uses `join(base, "my-agent-dojo", cli, "diagnostics")`, so
`XDG_STATE_HOME` isolates both state and diagnostics in tests and verify-cli
with no test-only environment variable in `src/`. A CLI may also take an
explicit tool-scoped folder argument or environment variable (as `moons` takes
`MOONS_HOME`) and pass it to its contract builder for in-process tests.

`changing` takes `command`'s fields, and these beside `capabilities`:

```ts
    capabilities: { programs: true },
    effectClass: "external",
    effects: ["planet.record", "viewer.launch"],
    ifNoResult: state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_MOONS_VISIT_HELD",
    unresolvedCaseCause: "DOMAIN_MOONS_VISIT_UNRESOLVED",
```

- `effects` names each change the command can make, once each.
- `ifNoResult` comes from the state add-on. It points a caller that got no
  result at the `report` command.
- `heldLockCause` is the station for "another change to this scope is
  running". `unresolvedCaseCause` is the station for "an earlier change to
  this scope never finished".

Give each run the add-ons' run setup, and pass it to `runProcess` and
`runInProcess` beside the contract:

```ts
  return {
    contract,
    setup: {
      addons: { programs: programsAddon() },
      emergencyRecord: state.emergencyRecord,
    },
  };
```

## Start-up throws

`changing` and `contractFor` throw these when the CLI starts.

| Message                                                                                                                                                                               | Cause                                                                                                                                   |
| ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| `Invalid changing declaration.`                                                                                                                                                       | `effects` is empty or repeats an identifier.                                                                                            |
| `Changing commands require the state add-on.`                                                                                                                                         | `installedAddons` does not list `"state"`.                                                                                              |
| `ifNoResult must come from the state add-on descriptor.`                                                                                                                              | `ifNoResult` is a copy, not the value `state.descriptor` holds.                                                                         |
| `ifNoResult must name a declared inspect command.`                                                                                                                                    | `report` names a command that `commands` does not hold, or one that is not `inspect`.                                                   |
| `ifNoResult step <identity> <args> carries a global switch before --.`                                                                                                                | The `ifNoResult` step passes `--json`, `--help`, `-h`, `--version`, `--discover`, `--discover-all` or `--discover-command` before `--`. |
| `ifNoResult step <identity> [] can never parse: ...`                                                                                                                                  | The `report` command requires an argument or option. It is run with none.                                                               |
| `ifNoResult step <identity> <args> routes to <other>.`                                                                                                                                | The `report` command's route plus its `ifNoResult` arguments match another command instead of the `report` command.                     |
| `ifNoResult needs explicit further inspection guidance.`                                                                                                                              | The `report` command's success guidance is `{ kind: "done" }`.                                                                          |
| `Changing commands need distinct coordination refusal stations.`                                                                                                                      | `heldLockCause` and `unresolvedCaseCause` are one cause, or either is not one of the command's declared stations.                       |
| `Coordination refusal causes are host-owned.`                                                                                                                                         | Either names a kernel cause, such as `DOMAIN_AUTHORITY_REQUIRED`. Add your own rows.                                                    |
| `Coordination refusal requires an unchanged handoff.`                                                                                                                                 | Either station is not refused and unchanged with a `handoff`.                                                                           |
| ``Changing commands take no --check or --dry-run option. Repair: declare a separate inspect route for the look-only work, such as `<thing> plan` beside `<thing> apply` (ADR 0002).`` | An option's name or alias is `--check` or `--dry-run`.                                                                                  |

The `report` command's success guidance tells the caller what to do with
the list:

```ts
        guidance: {
          next: {
            kind: "instruction",
            text: "Check each unfinished visit before that planet is visited again.",
          },
        },
```

## The report command

`pending` is an inspect command. It reads `state.report()` (never creating the
state folder) and `state.history(operationId)` to name each planet:

```ts
      const report = state.report();
      if (!report.ok && report.reason !== "missing")
```

- `report.ok` is true with `report.unfinished`: one entry per unresolved case
  (`operationId`, `commandIdentity`, `effects`). Call
  `state.history(entry.operationId)` and read each scope resource's declared
  `key` or `path` directly (not from `keys`), so callers can tell unfinished
  cases apart. A host that prints history now prints absolute paths.
- `report.reason` is `"missing"` before the first change makes the state
  folder. Answer it as an empty list. Refuse `"unreadable"` and `"corrupt"`
  with a station of the command's own.

## The transaction

**Look and ask first, change last.** Do every look-up and question before the
transaction opens, because it holds a coordination lock until `work` returns.
A reviewer refuses look-ups or prompts inside `work`; no check sees them.

If the command sets `deadlineSupported: true` and `--deadline-ms` expires
before `state.transaction` opens, the kernel closes the state capability so
no transaction can start, answers `DOMAIN_DEADLINE_BEFORE_START` (before
handler entry) or `DOMAIN_DEADLINE_UNCHANGED` (after handler entry, exit
code 3), and leaves nothing pending.

```ts
      const outcome = await state.transaction(
        context.state,
        {
          command: "moons.visit",
          scope: { resources: [{ resource: "planet", key: input.planet }] },
          facts: { planet: input.planet },
        },
```

- `transaction(context.state, declaration, work)` opens the transaction.
  `scope` is what it locks; see [Choosing the scope](#choosing-the-scope).
  `facts` is kept with the case and returned by `state.history(operationId)`
  as `history.facts` (`null` when undeclared).
- `declaration.revisions` is an optional map of resource keys to observed
  revision strings. `state.transaction` records it in the journal intent,
  returns it from `state.history(operationId)` as `history.revisions`, and
  passes it to recovery observers. The state add-on does not compare
  `declaration.revisions` against the live resource when taking the lock,
  and offers no built-in staleness check today. If `work` returns before
  calling `transaction.record`, `state.transaction` finishes with
  `outcome.kind === "ran"` and `outcome.proof.transactionState === "unchanged"`,
  allowing a refused `unchanged` station with `effects: nothingChanged` and
  leaving no unresolved case.
- Inside `work`, call `transaction.record(effect, operation, readBack)`
  once per effect, in order, and await each one.
- `outcome.kind` is `"ran"` or a refusal (`"held-lock"`, `"unresolved-case"`,
  or another). Select a station for each:

```ts
      if (outcome.kind !== "ran") {
        const causeCode =
          outcome.kind === "held-lock"
            ? "DOMAIN_MOONS_VISIT_HELD"
            : outcome.kind === "unresolved-case"
              ? "DOMAIN_MOONS_VISIT_UNRESOLVED"
              : "DOMAIN_MOONS_VISIT_UNAVAILABLE";
```

A refusal changed nothing (`effects: nothingChanged`). After a run, select by
`outcome.proof.transactionState` and pass `transaction: outcome.proof` on every
non-refused station; the proof's `transactionState` must match the cause row's,
or the kernel refuses the result:

- `completed`: `SUCCESS_COMPLETED` when the opener exited 0, or a
  `failed`, `completed` station with a handoff
  (`DOMAIN_MOONS_VISIT_NOT_OPENED`) when it exited non-zero. Neither leaves
  an unresolved case, so the next visit simply runs.
- `partially-completed`: a `failed`, `partially-completed` station with a
  handoff (`DOMAIN_MOONS_VISIT_PARTIAL`), for when an earlier effect
  confirmed and a later effect never started.
- `unknown`: a `failed`, `unknown` station with a handoff
  (`DOMAIN_MOONS_VISIT_UNCONFIRMED`), for when an effect started and was
  not confirmed.
- `unchanged`: a refused, unchanged station with `effects: nothingChanged`
  (`DOMAIN_MOONS_VISIT_UNAVAILABLE`), for when the work stopped before any
  effect started.

The transaction's proof covers only what you record with `transaction.record`.
Writing before it, or to a resource outside the declared scope, is not in the
proof, and the state add-on gives no atomic replacement or rollback. For one
file, call `writeRootedFile` inside the record.

Approval is opt-in. A CLI lists `"approval"` beside `"state"` in
`installedAddons`, and its setup's `addons.approval` is a run add-on whose
`attach(run)` calls
`approval({ operation: run.commandIdentity, runId: run.runId, store })`,
because `approval(...)` builds one run's `{ runtime, capability }` and is not
an add-on itself; a command that needs it declares
`capabilities: { approval: true }` and an
`approval: (input) => ApprovalRequest` callback, and passes
`runtime(state.descriptor)` and its request into `state.transaction`, so the
grant is used once under the coordination lock; `attach(run)` keeps
`runtime(state.descriptor)` for the handler, because `context.approval`
exposes only `check`.

## Read-back

A read-back answers "is the change there now?" from the real resource. A
read-back that returns `false` or throws leaves its effect uncertain:
`transaction.record` does not rethrow a read-back error, the run fails with
transaction state `unknown`, and the case stays unresolved for its scope.
The `report` command lists it, and the next change to that scope is refused
with the unresolved-case station.

A read-back must read the real resource and compare it with what you meant to
write; one that returns `true` without looking confirms a change that may
never have happened; for one file, read it back with `readRootedFile`.

A file: read it back and compare, and gate the next effect on that
confirmation so the opener never runs on an unconfirmed page:

```ts
          let pageConfirmed = false;
          await transaction.record(
            "planet.record",
            async () => {
              await mkdir(join(home, "visits"), { recursive: true });
              await writeFile(page, text);
            },
            async () => {
              pageConfirmed = (await readFile(page, "utf8")) === text;
              return pageConfirmed;
            },
          );
          if (!pageConfirmed) return;
```

An action you start and do not wait for, such as opening a page or an
editor:

- Record the **launch** (`viewer.launch`), never "the viewer showed it". An
  editor's window can appear seconds after its opener returns.
- Start the opener through the programs add-on, inside the record:
  `context.programs.domain(recorded).start(request)`.
- Read back from a clean, non-timed-out exit: `!context.signal.aborted`,
  `result.exitCode !== null`, `result.terminationConfirmed`, and
  `programDetails(result)` defined with `!details.timedOut` (a timed-out launch
  is not clean even if the opener traps SIGTERM and exits 0). Then pick
  `SUCCESS_COMPLETED` for exit 0, or `DOMAIN_MOONS_VISIT_NOT_OPENED`
  (`failed`, `completed`, with a handoff) for any non-zero exit, leaving no
  unresolved case. Any other case (unconfirmed stop, signal kill, timeout,
  missing details, or mid-launch stop) leaves `viewer.launch` unresolved.

The record:

```ts
const launched = await transaction.record(
  "viewer.launch",
  (recorded) =>
    context.programs.domain(recorded).start({
      executable: viewer,
      args: [page],
      timeoutMilliseconds: 10_000,
      outputLimitBytes: 4_096,
      shutdownMilliseconds: 1_000,
    }),
  (result) => {
    const details = programDetails(result);
    return Promise.resolve(
      !context.signal.aborted &&
        result.exitCode !== null &&
        result.terminationConfirmed &&
        details !== undefined &&
        !details.timedOut,
    );
  },
);
exitCode = launched.exitCode;
```

The executable is an absolute path. `moonsCli` checks it once the contract
is built, so a relative path throws `Expected absolute path.` when the CLI
starts:

```ts
const viewer = contract.boundary.path(opener);
```

Keep the page write and the launch as two effects. If the page is not
confirmed, the opener never runs and the result says `planet.record` is
uncertain while `viewer.launch` is remaining.

When a program receives a secret, pass both `environment` (exact variables,
nothing inherited) and `workingFolder` (its absolute starting folder) on the
request.

## Stops: what is left behind

- Stopped before the transaction opens, by Ctrl-C or SIGTERM: the process
  exits 130 or 143, prints nothing, and leaves nothing pending.
- Deadline before the transaction opens: the process exits 3 with
  `DOMAIN_DEADLINE_BEFORE_START` or `DOMAIN_DEADLINE_UNCHANGED` and leaves
  nothing pending.
- Stopped inside the transaction, as by SIGTERM: the process exits 143 and
  prints nothing. The programs add-on stops a program the record started.
  The case stays unresolved: the `report` command lists it, and the next
  change to that scope is refused with the unresolved-case station.

## A case no command can close

Because a clean non-zero opener exit ends `failed` and `completed`, an
unresolved case is a rare last resort: a stop in mid-launch, a timed-out
launch, a launcher killed by a signal or not seen to stop, or an unconfirmed
page write.

On macOS the state add-on cannot close an unresolved case. A host's close
command, `state.close(context.state, request)`, returns `unavailable` with
reason `stopped-owner-proof-unqualified`, and `state.capabilities()`
reports `stoppedOwnerProof` as `unavailable`. So:

- Keep each scope narrow. A stuck case then blocks one destination, not the
  tool.
- Never advise moving or deleting state files to get round the protocol
  (Command Contract 3 REC-7: "A person is not advised to bypass this
  protocol by deleting files").
- In the unresolved-case, partial and unconfirmed stations' repair action,
  name the command that reports the case (`pending`, which lists each
  case's `operationId`, `planet` and `effects`), say what the person checks
  by hand (that planet's page and viewer), and state that the case stays
  until a qualified close exists:

```ts
const unresolvedRepair =
  "Run pending to see the planet and operation id, then check that planet's page and viewer by hand. That planet stays blocked until a qualified close exists.";
```

## Healing an unresolved case on the next run

By default, an unresolved case blocks the next run on a conflicting scope until
a qualified close runs. When a command is safe to run again alongside a
leftover earlier program, its author may opt in with
`supersedeUnresolved: true` on the declaration passed to `state.transaction`:

```ts
const declaration: Declaration = {
  command: "moons.visit",
  scope: { resources: [{ resource: "planet", key: "earth" }] },
  facts: { planet: "earth" },
  supersedeUnresolved: true,
};
```

Setting `supersedeUnresolved: true` promises that repeating alongside a
leftover earlier program is safe (idempotent, or a visible acceptable
duplicate). The kernel never stops that program. For effects that create
something new, derive names or keys from inputs rather than `operationId` so
the remote side can deduplicate late requests.

When set, the declaration is read once and uses the kernel's attached command
identity, not `declaration.command`. On conflicting unresolved cases, the run
checks local filesystem locks, takes each prior case's `owner.lease` directly
(live run refuses held-lock; unreadable lease refuses `lease-unreadable`),
confirms on re-read under that lease that the case is still unresolved, intact,
same command identity, and its declared resources and invariants are a subset
of the new declaration (unknown scope refuses), consumes approval, publishes
the new intent first, links an `outcome-unknown` closure with qualification
label `superseded-owner-lease-free`, moves settled cases to `settled`, and
carries on. Cleared runs stay in history as `outcome-unknown`, and every result
lists cleared ids in `result.superseded` (omitted when empty). Same-boot
`delegate-admitted` records may clear on this path; unflagged commands and
`state.close` keep their existing refusals.

Never set `supersedeUnresolved: true` unless repeating after a kill is safe
(not payments, pushes, or deletions): the journal can only record the earlier
run as `outcome-unknown`.

## Choosing the scope

A scope is what one unresolved case blocks and what the coordination lock holds
while `work` runs.

- Scope each command to its destination, not the whole tool (`visit` scopes to
  the planet, so an interrupted visit to venus still lets earth run).
- Keep every written resource inside the scope (`visit` writes
  `visits/<planet>.txt`). A shared record belongs to every scope and widens the
  lock to the whole tool.

## Testing

Build the contract in a function, as [testing](testing.md#in-process)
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

A fast `repository-local` command finishes before a time limit can interrupt
it. To reach `transactionState: "unknown"` without a test seam in `src/`, set
up a real filesystem condition in `{scratch}` with a `"runner": "bun"` step:

- Direct write: symlink the destination to `/dev/null` so `readBack` returns
  `false`.
- Atomic write-and-rename: keep the target readable for pre-transaction
  look-ups and set its parent folder to mode `0o555` so creating the temp file
  or renaming throws `EACCES` inside `transaction.record`. The state add-on
  records `effect-unconfirmed`, returns `transactionState: "unknown"`, and
  leaves an unresolved case blocking that scope while another scope in a
  separate writable folder succeeds. Restore `0o755` in a later step so
  `verify-cli cleanup` can remove `{scratch}`.
