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
A reviewer refuses look-ups and prompts inside `work`. The menu add-on refusal
on `context.menu.show` (`"No menu opens while a state transaction holds its coordination lock. Repair: ask before state.transaction opens, as changing.md says."`)
is the one prompt the kernel checks itself; look-ups and other prompts still
have no runtime check.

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
  allowing a refused `unchanged` station with `effects: unchangedEffects` and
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

A refusal changed nothing (`effects: unchangedEffects`). After a run, select by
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
- `unchanged`: a refused, unchanged station with `effects: unchangedEffects`
  (`DOMAIN_MOONS_VISIT_UNAVAILABLE`), for when the work stopped before any
  effect started.

The transaction's proof covers only what you record with `transaction.record`.
Writing before it, or to a resource outside the declared scope, is not in the
proof, and the state add-on gives no atomic replacement or rollback. For one
file, call `writeRootedFile` inside the record (see
[rooted files](rooted-file.md); mode, including setuid and setgid, is synced
before publication).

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
- Read back whether the launcher started, exited without timing out and
  stopped cleanly (`result.kind === "ran"`, `!context.signal.aborted`,
  `result.exitCode !== null`, `result.terminationConfirmed`, and
  `programDetails(result)` defined with `!details.timedOut`); timed-out
  launches and `undefined` details are not confirmed. Exit 0 is
  `SUCCESS_COMPLETED`; non-zero returns `DOMAIN_MOONS_VISIT_NOT_OPENED`
  (`failed`, `completed`, handoff) with no unresolved case.
- An unresolved case is left for `viewer.launch` only if the launcher cannot
  be seen to stop, did not start, was signalled, timed out, lacked details, or
  aborted.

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
    switch (result.kind) {
      case "not-started":
        return Promise.resolve(false);
      case "ran": {
        const details = programDetails(result);
        return Promise.resolve(
          !context.signal.aborted &&
            result.exitCode !== null &&
            result.terminationConfirmed &&
            details !== undefined &&
            !details.timedOut,
        );
      }
      default: {
        const unhandled: never = result;
        return unhandled;
      }
    }
  },
);
switch (launched.kind) {
  case "ran":
    exitCode = launched.exitCode;
    break;
  case "not-started":
    exitCode = null;
    break;
  default: {
    const unhandled: never = launched;
    return unhandled;
  }
}
```

The executable is an absolute path. `visit` checks `opener` with
`boundary.path` inside its handler, before the transaction opens, and refuses
with `DOMAIN_MOONS_OPENER_INVALID` when the path is invalid, so `--help`,
`list` and `show` still work:

```ts
let viewer: ParsedPath;
try {
  viewer = boundary.path(opener);
} catch {
  return context.result(
    {
      commandIdentity: "moons.visit",
      causeCode: "DOMAIN_MOONS_OPENER_INVALID",
    },
    {
      message: "The opener must be a valid absolute path.",
      data: null,
      effects: unchangedEffects,
    },
  );
}
```

Keep the page write and the launch as two effects. If the page is not
confirmed, the opener never runs and the result says `planet.record` is
uncertain while `viewer.launch` is remaining.

When a program receives a secret, pass both `environment` (exact variables,
nothing inherited) and `workingFolder` (its absolute starting folder) on the
request. To drop privileges, pass optional non-root integer `uid` (program user
identity) and `gid` (program group identity) from `1` to `2147483647`; a root
caller must pass both so the child drops primary and supplementary root groups.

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

## Closing an unresolved case

Because a clean non-zero opener exit ends `failed` and `completed`, an
unresolved case is rare: a stop mid-launch, a timed-out launch, a launcher
killed by a signal or not seen to stop, or an unconfirmed page write.

Except for a missing target folder (below),
`state.close(context.state, request)` needs `stoppedOwnerProof` from
`state.capabilities()` to be `available`: Darwin 25 or 27 on local APFS, or
Linux 7 on btrfs. Elsewhere it returns `unavailable`,
`stopped-owner-proof-unqualified`. Where available:

- Closing as `completed` returns `evidence-insufficient` unless `observers`,
  passed to `stateAddon`, reports `present` for each effect not marked
  unneeded.
- A case whose run started a program is refused, `delegate-recorded`, until
  the machine restarts.
- Keep each scope narrow, so a stuck case blocks one destination.
- Never advise moving or deleting state files (Command Contract 3 REC-7).
- In the unresolved-case, partial and unconfirmed stations' repair action,
  name the command that lists the case (`pending`), what the person checks
  by hand, and the close command, or say the case stays without one:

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

Setting `supersedeUnresolved: true` is the author's promise that running again
alongside a leftover earlier program is safe: the effect is idempotent, or a
duplicate is visible and acceptable to the person (for example, a second editor
window). The kernel never tries to stop that leftover program. An effect that
creates something new is safe to repeat only when its name or key comes from
inputs, not the fresh `operationId`; an earlier run's request can still arrive
after the new run's, so only the remote side can deduplicate it with an
input-derived key.

When set, the declaration is read once into plain data and the command identity
comes from the kernel's attached command, not `declaration.command`. The store
is scanned once for conflicting unresolved cases. When any conflict, the next
run checks that the state root sits on a local filesystem that honours locks,
takes and holds each prior case's `owner.lease` directly with no probe (a live
run refuses with the held-lock station; an unreadable lease refuses
`lease-unreadable`), confirms on re-read under that lease that the case is still
unresolved, intact, unchanged, under the same kernel command identity, and
covered by the new declaration's declared resources (the dead case's recorded
declared resources and invariants are a subset of the new declaration's; unknown
scope on either side refuses), consumes approval, publishes the new run's intent
first, and only then links an `outcome-unknown` closure with no authority, empty
evidence, and working qualification label `superseded-owner-lease-free` (never
claiming completion), recording each closed id at the link commit point, moves
settled cases to `settled`, and carries on. Cleared runs stay in history as
`outcome-unknown`, and every result path of the new run lists every cleared
operation id in `result.superseded` (omitted when empty). Same-boot
`delegate-admitted` records may clear on this flagged path; unflagged commands
and `state.close` keep their existing paths and refusals.

Never set `supersedeUnresolved: true` unless repeating alongside a leftover
earlier program is safe. After a kill, the next run repeats the effect unchecked
(a second payment, push, or deletion), and the journal can only record that the
earlier run's outcome was unknown.

## Closing a missing target folder

Mark a resource (path or key) as a **filesystem root** with `filesystemRoot: true`
(absolute path required; invalid marks refuse `declaration`). When every marked
path disappears, `state.history(operationId)` reports `scopeTargetMissing: true`
so the report can name `state.close` (`outcome-unknown`). Under key locks,
`owner.lease`, and the local-lock gate (no hidden torn record or live delegate),
`state.close` links an `outcome-unknown` closure (`authority: null`,
`qualification: "scope-target-missing"`, absence evidence per path), keeping
intent and events readable.

## Choosing the scope

A scope is what the coordination lock holds and what an unresolved case blocks.

- Scope each command to its destination (`visit` scopes to the planet, so an
  interrupted venus visit lets earth run).
- Keep written resources inside the scope (`visit` writes
  `visits/<planet>.txt`); a shared record widens the lock to the whole tool.

## Testing

See [testing a changing command](testing.md#testing-a-changing-command).
