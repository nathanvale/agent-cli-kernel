# State add-on: journal version 2 design, part 2 of 3 (closing a crashed case in production)

Status: accepted (Nathan, 19 November 2026, 13:21 AEDT). Read
[DESIGN-V2.md](DESIGN-V2.md) first: it holds the status, the source of the
clause quotes, the section map and the store format. This part changes version
1 sections 7.2 and 10 of [DESIGN.md](DESIGN.md), and adds to sections 4.3 and
8. That note stays frozen and unchanged. The transition table and proposed
cases are in [DESIGN-V2-TRANSITIONS.md](DESIGN-V2-TRANSITIONS.md); the
decisions are in part 1 section 8.

## 1. What changes

Version 1's candidate proof is "lease free and no `delegate-admitted` event
and no torn events tail". It is usable only under a reviewed
capability qualification row, and the capability qualification table is
empty. Version 2's stopped-owner condition for a crashed case is all of:

1. The owner lease is free.
2. The environment matches a production capability qualification row
   (section 2).
3. Every `delegate-admitted` event on the case names a boot identity that
   differs from the current one (section 5). A case with none passes.

The closer reads the case again after it holds the owner lease, and decides
only on that read; it holds the lease until the closure is published, and
refuses when that read differs from the request. An owner with an unknown
scope holds no key coordination lock, only its lease, so a read made before
the lease is held can be stale; version 1's code read first (decided by
Nathan, 19 November 2026, 17:43 AEDT).

A torn events tail no longer refuses (section 4). Lock age, PID presence,
the machine's name and sent signals are still never consulted. Without a
matching row every closure of an unresolved case still hands off, as O10 and
Q01 pin today.

## 2. Matching a row (decided by Nathan, 19 November 2026)

A row matches on the operating system and the major release, not the exact
release string, and the state root's filesystem is checked at run time. The
facts are read at closure time (X27), under the coordination locks, without
starting a program. Linux in a container is the target. A macOS row is left
out for now (decided by Nathan, 19 November 2026). The decision names the
first three facts below. This design adds the last two, which can only
refuse more (decision U).

| Fact                  | Read from                           | Must equal the row's |
| --------------------- | ----------------------------------- | -------------------- |
| Operating system      | `process.platform`                  | `os`                 |
| Major release         | first part of `os.release()`        | `majorRelease`       |
| State root filesystem | type number from `statfsSync(root)` | `filesystem`         |
| Coordination route    | active route of `coordination.ts`   | `primitive`          |
| Boot identity         | `/proc/sys/kernel/random/boot_id`   | readable, not empty  |

- A mismatch or an unreadable fact refuses
  `stopped-owner-proof-unqualified` before any write. The detail carries the
  observed facts and what is qualified, as coordination refusals do.
- The filesystem is read at closure time, not at start-up, because the
  volume under a root can change between runs. `capabilities()` reports the
  same match for its root.
- `statfs` on the root sees only the filesystem holding the root, not a
  mount nested below it. So closure also requires `coordination/`,
  `operations/`, `settled/` and `staging/` to report the root's device
  (`lstat(...).dev`), and refuses with the observed facts when any differs
  (case Q02.f). A bind mount of the same filesystem reports the same
  device; part 1 section 6 covers it.
- Version 1's contract question N3 (unsupported filesystems are not detected)
  still holds for coordination. Only closure gains the check.

### 2.1 Linux in a container

- Major release. A container runs on the container machine's operating-system
  kernel, so `os.release()` inside it is that kernel's release (observed:
  `7.2.12-orbstack-00394-gbecdd6130068`, version 1 section 7). The major
  release is that operating-system kernel's major, `7`. The image's
  distribution and C library are recorded as observed and not matched.
- That number carries no compatibility promise, and one major spans years of
  operating-system kernels. What protects a closure on Linux is the start-up
  self-check of the coordination call, the filesystem type read at closure
  time, and the row's capability qualification run. Major only was decided
  (part 1 section 8.1, J).
- Filesystem. `statfsSync(root).type` reports the filesystem under the root
  however it was mounted, and the numbers are a stable interface:

| The state root sits on                                | Reads as                                                                   | Row                                          |
| ----------------------------------------------------- | -------------------------------------------------------------------------- | -------------------------------------------- |
| A volume                                              | the container machine's local filesystem (btrfs `0x9123683E` on the pilot) | the first row                                |
| A bind mount of a folder on a Linux container machine | that filesystem (ext4 `0xEF53`, XFS `0x58465342`)                          | one row per type, each with its own evidence |
| A bind mount of a folder shared from another system   | a shared type (expected FUSE `0x65735546`; not observed here)              | none: shared filesystems stay unsupported    |
| The container's writable layer                        | overlay `0x794C7630`                                                       | none (decided by Nathan, 19 November 2026)   |
| A network mount                                       | NFS `0x6969` and similar                                                   | none                                         |

- One state root belongs to one machine. Sharing one state root between
  containers is not supported (decided by Nathan, 19 November 2026).
- First row: `linux-7-btrfs`, for the pilot `agents-pilot`: an OrbStack
  container on a Mac, with the state root on a btrfs volume (decided by
  Nathan, 19 November 2026). A deployment on another operating-system kernel
  major, or on a volume on ext4 or XFS, matches no row and still hands off
  until its own capability qualification runs and row.
- Its capability qualification run happens on the pilot, through a worker
  session. The state root's parent is an argument, so the root is on the
  volume under test while the repository sits anywhere.

## 3. The row and its capability qualification record (decided by Nathan, 19 November 2026)

A row cites its committed capability qualification record and names its
independent review. A hosted run link is not evidence. A row's capability
qualification runs happen on a machine in that major release. The names below
were decided by Nathan on 19 November 2026 at 13:54 AEDT. A separate agent
session that built, ran and merged nothing in the unit reviews the row, runs
V-22 and V-42, and commits the review record. The maintainer decided on 29
November 2026 to stop countersigning rows.

Row fields:

| Field                | Meaning                                                                                                                                                                                                     | Matched at run time |
| -------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| `id`                 | stamped into every closure it enables, for example `linux-7-btrfs`                                                                                                                                          | no                  |
| `os`                 | `linux`                                                                                                                                                                                                     | yes                 |
| `majorRelease`       | as section 2                                                                                                                                                                                                | yes                 |
| `observedRelease`    | the exact release string the capability qualification run observed                                                                                                                                          | no                  |
| `filesystem`         | `{ name, type }`                                                                                                                                                                                            | yes                 |
| `primitive`          | the coordination route                                                                                                                                                                                      | yes                 |
| `bootIdentitySource` | where the boot identity is read from                                                                                                                                                                        | yes, readable       |
| `processIdentity`    | how a delegated program is identified; version 2: boot identity only                                                                                                                                        | no                  |
| `namespace`          | the user and process view the capability qualification run used (non-root; in a container)                                                                                                                  | no                  |
| `delegatedWriters`   | the rule of section 5                                                                                                                                                                                       | no                  |
| `failureCases`       | what the row does not cover                                                                                                                                                                                 | no                  |
| `evidence`           | `{ record, review }`: the capability qualification record's path; the reviewing session, the date and the committed review record path (`<row id>.review.json`, schema `capability-qualification-review/1`) | checked by a test   |

One repeatable command, `bun run capability-qualification-run`, runs the
stopped-owner cases on the platform. Each capability qualification run adds
itself to the row's capability qualification record. A row has two:

- First capability qualification run: it supplies the candidate row through
  the labelled test entry, a seam that entry gains (part 3 section 4), so its
  closures are stamped `fixture:<label>`. It never touches the production
  capability qualification table. The test proof guide says a proof through a
  test entry "proves only the fixture". That holds for the entry: this one
  proves the platform's mechanisms (the coordination route, the lease, the
  filesystem, crash recovery) under the candidate row.
- Second capability qualification run: on the row's own branch before it
  merges, the same command runs on the pilot through `index.ts`, with the row
  in the production capability qualification table (case Q02.e). It adds
  itself to the same capability qualification record. Q03.a requires both,
  with the same `sourceHash` and each run's required cases `pass`.
- Each run has its own required cases (decided by Nathan, 19 November 2026,
  17:45 AEDT). No pause point is added to the production entry. The case
  table records, once for each case, the entry a case can run through when
  it is only one (`onlyThrough`, with a reason); the command and Q03.a both
  read it there. The first run must pass every covered case it can run.
  The second must pass every covered case that can run through `index.ts`,
  Q02.e among them: a crashed case closes as completed and as not-applied,
  stamped with the row's `id`. A covered case a run cannot do is written
  into that run's `cases` as `not-runnable`, with the case table's reason
  copied unchanged (Q03.a checks the two are equal),
  never left out. Today K06.e, K11.h, O07.a and P06.b wait for a pause point
  only the test entry has, O09.a expects no matching row, and Q02.e needs the
  row in the production table. O05.a compares the closure decision with and
  without a live PID in the owner record, so it holds whether or not a row
  matches; it keeps the reason it was recorded with until the next pair of
  runs.
- It refuses a dirty tree, and it refuses to run when any environment fact is
  overridden (case Q03.b; part 3 section 4): a capability qualification record
  made with an overridden release, filesystem or boot identity proves nothing
  about the platform.
- It writes the record to a temporary name and renames it, so a killed run
  leaves no record. Place:
  `tests/kernel/state/capability-qualification/<row id>.json`.

Capability qualification record fields:

| Field                      | Content                                                                                                                                                                                                                                                                                                                                                                                                                   |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `schema`                   | `capability-qualification-record/1`                                                                                                                                                                                                                                                                                                                                                                                       |
| `row`                      | the candidate row id                                                                                                                                                                                                                                                                                                                                                                                                      |
| `runs`                     | one entry for each capability qualification run, in order: `{ entry, session, commit, sourceHash, started, ended, cases }`. `entry` is the test entry or `index.ts`; `session` is the session that ran it (read from `SX_QUALIFICATION_SESSION`); `commit` is the full commit that run used (the second is the row's commit); `sourceHash` is computed at that commit; `started` and `ended` are wall clock times         |
| `sourceHash` (in each run) | SHA-256 over each qualified file in sorted path order, each entered as its path relative to the kernel source root (`addons/state/install.ts`, `kernel/state-seam.ts`), a newline, its byte length, a newline and its bytes as committed. `qualifiedSourceFiles` in [`tests/kernel/state/capability-qualification-record.ts`](../../../../tests/kernel/state/capability-qualification-record.ts) owns the exact file list |
| `platform`                 | `os`, exact `release`, `majorRelease`, architecture, runtime version, distribution, C library, and whether it ran in a container                                                                                                                                                                                                                                                                                          |
| `filesystem`               | the state root's observed filesystem facts only; no path, user name or machine name                                                                                                                                                                                                                                                                                                                                       |
| `primitive`                | the active coordination route                                                                                                                                                                                                                                                                                                                                                                                             |
| `bootIdentitySource`       | the source, and whether it was readable; never the value                                                                                                                                                                                                                                                                                                                                                                  |
| `cases` (in each run)      | `[{ id, result, detail }]`, result `pass`, `fail` or `unproved`; or `{ id, result: "not-runnable", reason }` for a covered case the case table runs only through the other entry, its `reason` copied from the case table (decided by Nathan, 19 November 2026, 17:45 AEDT)                                                                                                                                               |
| `factSource`               | `observed`: every fact above was read from the machine, with no override. The command writes no other value                                                                                                                                                                                                                                                                                                               |

A capability qualification run selects its covered cases through
`capabilityQualificationCases` in
[`tests/kernel/state/capability-qualification-record.ts`](../../../../tests/kernel/state/capability-qualification-record.ts),
which owns both the selection and `closureReviewParts` (the closure-part map
covering every V-22 closure part and V-42). A test fails when any part in
`closureReviewParts` maps to an uncovered case. A case still pending
in the case table is recorded `unproved` and is not required. A run's
required cases are the covered cases the case table runs through its entry,
and a row needs every one of them `pass` in each run.

Left out of a capability qualification run:

- Q02.a, Q02.b, Q02.d, Q02.f and K11.b need a fact override, and Q02.c a
  candidate row for another route. They prove the matching logic, which is
  the same on every platform, so the test suite owns them.
- Q03.a checks committed records, so the test suite owns it. Q02.e is no
  longer left out: it is a covered case of the second run only.

Q03.a refuses a production row unless its capability qualification record
exists, carries `factSource: "observed"`, matches the row's `os`,
`majorRelease`, `filesystem`, `primitive` and `bootIdentitySource`, has the
row's `observedRelease` as its `platform.release`, has, in each run, every
covered case the case table runs through that run's entry `pass` (Q02.e's
closures in the second run) and every other covered case marked
`not-runnable` with the case table's reason, never a case the case table
runs there, has,
in both capability qualification runs, a `sourceHash` equal to the hash of
the qualified source files now, holds both capability qualification runs,
and the row names its reviewing session (distinct from every run's session),
the date and its committed review record covering every entry in
`closureReviewParts`. So a change to that source invalidates
the row until a new capability qualification run. Version 2 moves the
capability qualification table out of `qualification.ts` into
`capability-qualification-table.ts`, so the matching logic stays inside the
hash and only the table is left out. The hash needs no history lookup, which
suits a shallow checkout. REC-7b asks that review to pass V-22 and V-42 for
each row. Decision T also means that, once the first row lands, every change
to the qualified source files needs a new capability qualification run on the
pilot in the same pull request: the hosted runner's records do not count.

How V-22 applies to a row in version 2 (decided by Nathan, 19 November 2026,
17:53 AEDT, confirmed 23:22; drafted as accepted decision A26): the separate
reviewer applies the parts of V-22 that bear on closure and V-42 in full, as
listed by `closureReviewParts` in
[`tests/kernel/state/capability-qualification-record.ts`](../../../../tests/kernel/state/capability-qualification-record.ts).
The reclaim-only controls (a reused process id, incarnation
checking, atomic takeover) are recorded as not applicable, because automatic
reclaim stays unavailable. The row's committed review record
(`tests/kernel/state/capability-qualification/<row id>.review.json`) lists,
for each entry in `closureReviewParts`, what was applied, what was not and
why. Enabling reclaim later needs a new review against all of V-22.

## 4. Closing after a torn tail (included)

A free lease is enough proof that nobody is mid-append when three things
hold:

1. Only the owner run appends to its `events` (version 1 section 4.3). A
   delegated program never receives the path.
2. Every append happens while the owner holds the lease.
3. The lease is released after the last append, or by the operating-system
   kernel when the process dies.

The code holds 1 and 3 today. It does not hold 2: a work function that
returns without awaiting a `record` call lets that call append
`effect-confirmed`, or admit a program start, after the final event and
after the lease is released. Worse, its operation can still change the
resource after a closure. In a process that goes on to other runs, that
owner is still alive. So version 2 adds a rule to version 1 section 8, in
this order:

1. When the work function returns or throws, the transaction is marked
   ended before
   anything else, so a failed final append cannot leave it open. New
   `record` and `admitStart` calls refuse.
2. The transaction waits for every `record` call already started, its
   operation and its read-back, to settle, still holding the lease and the
   key coordination locks. Their events are appended and count in the
   run's proof.
3. Only then is the final event appended, the key coordination locks
   released, and the lease released last.

A `record` that never settles keeps the lease held, so its case stays live,
which blocks overlapping work and every closer: the safe direction. The lease
is freed only when the record settles, or when the process ends and the
operating-system kernel frees it (at a deadline the CLI kernel's lifecycle
exits the process; a single run with no deadline, or a long-lived process,
keeps it). In a long-lived process such a case stays live until the process
ends, so a handler should pass its abort signal (the `signal` in its context,
from pull request 3) to its operations; an operation that stops on the signal
settles its `record`. Case K11.e pins the rule.

With that rule a free lease means no effect and no append is in progress and
none can follow. A torn tail also arises without a crash: a write that fails
part way (a full disk) leaves one, and the owner still releases its lease only
at its end. The closure binds the torn bytes through `journalRevision`.
Recovery classification already treats a torn tail as started (version 1
section 8), so `not-applied` needs `excluded`, never mere absence. A corrupt
`events` file, with bytes after the damage, still refuses.

An incomplete `delegate-admitted` means no start happened:
`delegate-admitted` is appended and flushed before the program starts, and
an append that fails stops the start. But a torn tail can hide a later
complete record. When an append fails part way and the owner goes on, a
retried start appends a complete `delegate-admitted` straight after the torn
bytes, mid-line, and starts its program. If the owner then dies, the reader
takes that record for part of the torn tail, and closure would see no
delegate. Two rules close this (decided by Nathan, 19 November 2026, 16:29
AEDT):

1. Nothing is appended after torn bytes. Each append first reads the events
   file and refuses unless it ends on a whole record. After a failed partial
   write the run records nothing more for that case, a later delegate start
   refuses before its program starts, and the case stays unresolved for
   recovery (case K11.g).
2. Closure refuses `journal-torn` when a record header starts mid-line
   anywhere in the events file, as version 1 refused every torn tail. A
   record body holds no raw newline, so a header can start mid-line only
   inside a torn tail. This covers journals written before rule 1 (case
   K11.f).

With both rules, hiding a delegate start would need damage to a record
already complete and flushed, which is outside version 1 section 2's
boundary of process crash and file flush, as for every other record.

## 5. Closing after `delegate-admitted` (only after the container machine restarts)

Decided by Nathan, 19 November 2026: accepted as designed, with no same-boot
proof in version 2. The consequence: a case whose run started a program stays
unclosable until the container machine restarts. Restarting or rebuilding the
container does not help. How often that bites turns on whether a host starts a
program inside a recorded effect at all; under decision Y a host that reaches
outside work through a long-lived link starts that link outside any recorded
effect.

A delegated program runs in its own process group, does not hold the lease
and can outlive its owner (pending cases K08.c and O06.a). Asking whether the
group is empty does not see a descendant that left the group, as the
programs add-on already states, and REC-7 says "a dead parent with a live
child is not a stopped operation". So no same-boot check of the group is
proof.

- `delegate-admitted` gains `boot`: the boot identity, read by the state
  add-on in `admitStart` and written before the start, as today. The programs
  add-on records nothing new. Where the boot identity cannot be read, the
  event is written without it and the start proceeds; that case then cannot
  be closed, as with a version 1 record.
- Closure after a delegate start proceeds only when every `delegate-admitted`
  on the case carries a `boot` that differs from the current boot identity:
  a restart ended every local process of that boot. On the same boot, or
  with a version 1 record that has no `boot`, closure refuses
  `delegate-recorded`, as today.
- K08.c and O06.a become executable as that refusal: a surviving delegate
  blocks closure and overlapping work on the same boot.
- In a container the boot identity is the container machine's.
  Restarting only the container keeps it, so closure refuses: the safe
  direction.
- The boot identity names a boot, not a machine. A state root whose storage
  is moved to, or attached from, a second machine would see another boot
  while the delegate still runs on the first. Each row lists that as
  unsupported under `failureCases` (decision P).
- Remote work a program started is never covered (CMD-14).
- Deferred, not designed: a same-boot proof, for example the started program
  inheriting a locked descriptor on a per-case delegate lease.

## 6. Parts of the closure work

| Part                                                   | Version 2                                                                                                                                   |
| ------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Matching rule                                          | Included (section 2).                                                                                                                       |
| Capability qualification run command and record format | Included (section 3).                                                                                                                       |
| First row                                              | `linux-7-btrfs` for the pilot (section 2.1). It lands only with its capability qualification record and committed review record.            |
| macOS row                                              | Left out for now.                                                                                                                           |
| Closing after a torn tail                              | Included (section 4).                                                                                                                       |
| Closing after `delegate-admitted`                      | Included, only after the container machine restarts (section 5).                                                                            |
| Human takeover and `outcome-unknown` closure           | Not included. Both need a qualified authority source, and case K05.b is still pending. Their refusals and capability reports do not change. |

### REC-5 and REC-7a exception: opt-in same-command superseding closure

`state.close` continues to refuse `outcome-unknown` without a qualified
authority source (`human-closure-unqualified`), continues to refuse same-boot
`delegate-admitted` records (`delegate-recorded`), and human takeover stays
unavailable. Under the REC-5 and REC-7a exception (decided by Nathan, 22
November 2026; see [DESIGN.md](DESIGN.md) section 10), a changing command whose
author sets `supersedeUnresolved: true` on its state declaration promises that
the command is safe to run again even alongside a leftover copy of the program
an earlier run started. The kernel never tries to stop that leftover program.

When `supersedeUnresolved: true` is set, the declaration is read once into
frozen plain data and the command identity comes from the kernel (the attached
command, not `declaration.command`). The store is read once to list conflicting
unresolved cases, and nothing filters that list again. The next run may close
those earlier unresolved case(s), even when a same-boot `delegate-admitted`
record exists, with `disposition: "outcome-unknown"`, `authority: null`, empty
`evidence: []` (nothing was observed), and working qualification label
`superseded-owner-lease-free`, only when the coordination route is available and
the local-lock filesystem gate passes (same device across all state folders and
a local lock-honouring filesystem: Linux local filesystems refusing NFS,
SMB/CIFS, overlay, FUSE, 9p and unknown types; macOS local APFS matching the
root volume's `statfsSync("/").type`, refusing network volumes; refuses
`supersede-filesystem-unsupported` otherwise), taking `owner.lease` succeeds
(no probe and no skip verdict; busy refuses `held-lock`, failed refuses
`lease-unreadable`), the case re-read under that held lease is still unresolved,
intact, unchanged in revision, recorded under the same kernel command identity,
and covered by the new declaration's declared resources (the dead case's
recorded declared resources and invariants are a subset of the new declaration's
declared resources and invariants, without fresh filesystem resolution; unknown
scope on either side refuses), and the new run publishes its own intent before
linking any dead case's closure, recording each closed id at the link commit
point. The closure states plainly that the outcome is unknown and never claims
completion (REC-4 holds: the case is closed, not completed, and remains in
history), and every result path reads the kernel's superseded set so the new
run's envelope names every cleared operation id in `result.superseded` (working
field name).

### REC-5 exception: scope-target-missing closure

Under the REC-5 exception (decided by Nathan, 9 December 2026, 13:19; see
[DESIGN.md](DESIGN.md) section 10), a command author may mark a declared
resource (path or key form) as a filesystem root with `filesystemRoot: true`.
Both construction routes (ordinary canonicalisation and the once-read plain
snapshot used by `supersedeUnresolved`) carry the mark; `false` is treated as
unmarked and records no key; a non-boolean or `true` on a relative path or
relative key refuses `declaration` before coordination. A marked resource entry
in the intent record carries `filesystemRoot: true`, and an unmarked entry omits
the key (an additive field on journal version 2; older version 2 readers ignore
unknown resource fields and offer no route).

When `state.close` is called with `disposition: "outcome-unknown"` and no
authority, after the shared validation, re-read under `owner.lease` and key
locks, revision check, and settled/conflict checks, the kernel checks one
predicate before the capability qualification row match: the case is unresolved
with no damaged closure, no record hides in a torn tail, no `delegate-admitted`
may still run (same boot or no boot), the recorded scope is known with at least
one resource and no invariant and every resource marked `filesystemRoot: true`
with an absolute path, every recorded path inspects as `missing` through
`inspectHostPath` (a failed read is not absent), and the state root passes the
local-lock filesystem gate. When all hold, the kernel links a closure with
`disposition: "outcome-unknown"`, `authority: null`, one
`{ effect: "scope:<resource>", observation: "absent:<recorded path>" }` entry
per marked resource in recorded order, and qualification label
`scope-target-missing`, keeping original intent and events readable (REC-4).
When any condition fails, `state.close` falls through to the existing chain
unchanged. `state.history()` runs the same predicate without locks and exposes
it as `scopeTargetMissing` so a host's unfinished report can name the close
route.
