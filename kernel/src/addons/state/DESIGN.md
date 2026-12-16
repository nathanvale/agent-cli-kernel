# State add-on: frozen storage and coordination design (journal version 1)

Status: frozen design note for T3 (MAG-102, C3-FND-4), committed before any
state add-on production code (CMD-11, REC-7, REC-8). A change to anything in
this note is a new journal version with its own review; code follows this
note, never the reverse. Clause tags refer to the frozen Contract 3 text
(`agent-engineering-pilot` repository, skill `agent-cli-design`,
`references/contract-3/`, read at published commit
`648f93275717d5b031dd4bb4fc67f80cd9940383`). The accepted identity is
commit `5693651d19c6fba2430c904688e583266dbe58a0` with manifest
`c162c9850ca506fd839ce36b2b1a8172f064516b0f229dd34a5678b366b02b9d`, 20 of
20 hashes verified on 16 November 2026;
`references/contract-3/redaction-2026-11-16.md` maps it to the published
commit.

This note claims design only. What is implemented, tested and qualified is
reported in the state add-on's handback, never here.

## 1. Scope and owners

- The state add-on owns: persisted operation identity, the journal, closure
  records, conflict-scope canonicalisation, the coordination lock protocol,
  the unfinished report, the case history read, closure, `admitStart` and the
  emergency record (REC-8, CMD-11, CMD-12, CMD-13, CMD-14 start admission).
- The host owns: scope declarations from validated input, resource
  identities, independent resource observers, its stations and causes, and
  its command routes (REC-2, REC-8, WIRE-19).
- The approval add-on owns authority verification and consumption (CMD-15,
  REC-5). The state add-on never imports it (CMD-17); the host passes its
  kernel-shaped `ApprovalRuntime` and, for human closure, an authority slot.
- Diagnostics never feed any decision below (CMD-16, REC-2).

## 2. Durability boundary

The promise in this note is process crash only, with the operating system
still running (CMD-11). The add-on writes bytes, calls `fsync` on the file,
and calls `fsync` on the containing directory when creating or renaming a
directory entry, then stops writing to a case after any failed append write
or flush. Those flushes are best effort against an operating-system crash on
Linux, weaker on macOS (Bun's flush there is the plain `fsync` call, which
may leave data in the drive's cache, rather than `F_FULLFSYNC`), and untested
on both. Power loss, firmware caches, and network or shared filesystems are
out of scope and are never claimed.

### Shared state folders

A state root must live on a local disk owned by the machine that uses it.
Folders shared between the Mac and a Linux guest (OrbStack's `~/OrbStack`
mount seen from the Mac, Tart's shared folders, and any similar host-to-guest
share) are unsupported until a lock probe proves them. Ordinary admission
runs the local-filesystem check before taking the admission lock and refuses
network, shared and unknown filesystems (allowing a container's overlay layer
for locking only; closure still refuses it).

Locks taken on the Mac are not seen by a guest over a shared folder. Measured
on 29 November 2026 over OrbStack's `~/OrbStack` share, a Mac `flock` or
`O_EXLOCK` holder did not stop a container `flock`, and a container `flock`
holder did not stop a Mac `flock` or `O_EXLOCK`, in all four cross cases.

Three ways this happens by mistake:

1. A Mac tool pointed at a folder under `~/OrbStack/...` that the guest also
   uses.
2. A guest whose home folder or `XDG_STATE_HOME` is the Mac's `/Users/...`
   mount.
3. The same command run on one shared folder from both sides at once.

The guest side cannot detect a share the Mac provides: on OrbStack the
container reports that volume as `btrfs`, so a guest-side filesystem check
alone cannot see that the Mac also uses it. The default layout, with each
side keeping its state root in its own home folder, is safe.

## 3. Storage layout

The host supplies one absolute state root. The add-on creates it with mode
`0700` when absent, and otherwise requires a real directory (not a symbolic
link) owned by the current user with no group or other write bit. Every file
open uses `O_NOFOLLOW`. Ancestor swaps above the root are a documented limit,
not a defended boundary.

```text
<root>/
  format                     one framed "format" record, written once
  coordination/
    admission.lock           admission index coordination lock (permanent)
    k-<h>.lock               one coordination lock per conflict key (permanent)
  operations/
    <operationId>/           published atomically by directory rename
      intent                 one framed intent record
      owner.lease            owner lease file, locked by the owner
      events                 append-only framed records, owner only
      closure                one framed closure record, link(2) no-replace
  staging/                   private work area; readers ignore it
```

- `<h>` is the first 32 hex digits of SHA-256 over the UTF-8 conflict key.
- Coordination files are permanent: never truncated, unlinked or renamed, so
  every contender locks the same inode (REC-7, lock probe finding).
- `operationId` is `op-` followed by 32 lowercase hex digits from a random
  UUID. It is validated by that exact pattern wherever it enters as input.

## 4. Record framing

Every record, in every file, has this exact framing:

```text
"C3S1" SP kind SP length SP checksum LF payload LF
```

- `kind`: 1 to 24 characters of `[a-z-]`.
- `length`: exactly 10 decimal digits, the payload byte length, at most
  65,536 (intents, events and closures are small JSON objects; the bound
  keeps a damaged length from directing a reader at an unbounded read).
- `checksum`: 64 lowercase hex digits, SHA-256 over `kind`, one LF, then the
  payload bytes.
- `payload`: UTF-8 JSON object whose `kind` equals the header kind and whose
  `format` is `1`.

Parsing a file reads records in order from byte 0:

| Situation                                                                                                                             | Classification                   |
| ------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------- |
| Header, length, checksum, JSON and trailing LF all valid                                                                              | valid record                     |
| The last bytes of the file do not form one complete valid record (short header, short payload, missing LF, checksum or JSON mismatch) | torn tail: never parsed as state |
| Any invalid bytes followed by further bytes                                                                                           | corrupt file                     |
| Header kind not allowed in this file, or a payload field fails validation                                                             | corrupt file                     |

A torn tail is the only tolerated damage, because a process crash can stop
an append mid-record. It never yields a state fact. A corrupt file means the
add-on cannot produce a trustworthy report, so read routes refuse (DISC-14
item 5). The test-owned reader implements this table independently.

### 4.1 Format record (`format` file)

`{ format: 1, kind: "format", journal: "contract3.state" }`. Any other
content refuses every route (persisted-state schema refusal).

### 4.2 Intent record (`intent` file, kind `intent`)

```text
{ format: 1, kind: "intent",
  operationId, commandIdentity, runId,
  effects: sorted unique declared effect identifiers,
  scope: { resources: [{ resource, path | key, keys }], invariants: [...],
           unknown: boolean, keys: sorted unique conflict keys },
  revisions: { <resource>: <observed revision> },
  facts: host JSON for its observers (bounded, never secret),
  approval: null | { kind: "preview", reference },
  closes: null | operationId,
  owner: { lease: "owner.lease", pid, startedAt },
  coordination: [lock names in acquisition order] }
```

- REC-1 binding: command identity, run, intended effects, validated scope,
  observed revisions and the approval reference. Never a credential, grant
  bytes or any approval secret: `approval.reference` is the preview or item
  identity only.
- `owner.pid` and `owner.startedAt` are observed facts for people. They are
  never used as stopped-owner proof (REC-7).

### 4.3 Event records (`events` file)

| Kind                 | Payload                                                 | Written                                                  |
| -------------------- | ------------------------------------------------------- | -------------------------------------------------------- |
| `effect-started`     | `{ effect }`                                            | before the effect's operation is called                  |
| `delegate-admitted`  | `{ effect }`                                            | by `admitStart`, before a program start                  |
| `effect-confirmed`   | `{ effect }`                                            | after the host read-back returned true                   |
| `effect-unconfirmed` | `{ effect, reason }`                                    | read-back false, read-back failure, or operation failure |
| `completion`         | `{ completed }`                                         | own run: every intended effect confirmed                 |
| `not-applied`        | `{ remaining }`                                         | own run: no effect was ever started                      |
| `outcome`            | `{ transactionState, completed, remaining, uncertain }` | own run ended partial or unknown                         |
| `emergency`          | `{ phase }`                                             | one synchronous attempt on a catchable crash             |

`reason` is one of `read-back-false`, `read-back-failed`,
`operation-failed`. Only the owner run appends to its own `events`
(REC-4: a later run never writes on the original run's behalf).

### 4.4 Closure record (`closure` file, kind `closure`)

```text
{ format: 1, kind: "closure", operationId, closureId,
  disposition: "completed" | "not-applied" | "outcome-unknown",
  reason, evidence: [{ effect, observation }],
  authority: null | { kind: "human-closure", item },
  journalRevision, qualification, recoveryRunId }
```

- `journalRevision` is `r-` plus SHA-256 over the exact `intent` bytes, one
  LF, then the exact `events` bytes, read under coordination. It is the
  revision this closure closes (REC-4).
- `qualification` names the qualification row, or `fixture:<label>` when a
  test fixture supplied the stopped-owner condition. A fixture label never
  appears in a production closure (Q01). An opt-in same-command superseding
  closure under the REC-5 and REC-7a exception (section 10) carries the working
  label `superseded-owner-lease-free`.
- `authority.item` holds the bound item fields only (operation,
  disposition, evidence, scope), never grant bytes.

## 5. Operation status (read rule)

For each `operations/<id>/` directory, in this order:

1. Missing or corrupt `intent`: the store is untrustworthy; read routes
   refuse.
2. Corrupt `events` (not merely a torn tail): refuse.
3. A valid `closure`: resolved by closure. A `closure` file that is torn or
   corrupt is not a closure; the case stays unresolved and history reports
   the invalid closure bytes as observed damage.
4. A valid `completion` or `not-applied` event: resolved by its own run.
5. Otherwise unresolved, whether live, partial, unknown or crashed.

The unfinished report lists every unresolved case as strict
`{ operationId, commandIdentity, runId, effects }` (DISC-14). It reads files
only: no coordination lock, no lease probe, no write.

## 6. Conflict scope and canonicalisation (REC-2)

A host declares, from validated input and before any coordination, a scope:
resources (each with a host resource identity and either a filesystem path or
an already canonical host key), shared invariant names, or `unknown`.

Conflict keys:

| Declaration                                                           | Keys                                                                                                     |
| --------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------- |
| Path that exists                                                      | `inode:<dev>:<ino>` of the real target, and `name:<dev>:<parent ino>/<folded basename of the real path>` |
| Path that does not exist                                              | `name:<dev>:<ino of the nearest existing real ancestor>/<folded remaining components>`                   |
| Host key                                                              | `key:<host key>`                                                                                         |
| Invariant                                                             | `invariant:<name>`                                                                                       |
| Unknown, empty, or unresolvable (permission, loop, non-absolute path) | the scope is unknown                                                                                     |

- Folding is Unicode NFC then lower case. On a case-sensitive volume this can
  only add conflicts, never remove them.
- Resource identities, host keys and invariant names are 1 to 256
  characters of letters, digits and `._:/@+-`; anything else makes the scope
  unknown (bounded record size, no control characters in records).
- Symbolic link aliases resolve to the same real path; hard links and
  renames keep the same inode key; case and normalisation aliases fold to the
  same name key.
- At admission, each unresolved case's stored path declarations are resolved
  again and the result is added to its stored keys, so a target created or
  renamed after the earlier intent still conflicts.
- Two scopes conflict when either is unknown, or their key sets intersect.
  Only intersection-free known scopes are independent.
- Containment is not inferred: a host that treats a directory as one
  resource declares a shared invariant. This is a host obligation.

## 7. Coordination lock protocol

The coordination lock is a non-blocking, exclusive, advisory lock owned by
an open file description (the `flock` family), held for as long as the
descriptor stays open. The operating-system kernel releases it when the
last descriptor on that description closes, including on SIGKILL, so nothing is ever cleaned,
unlinked or renamed to recover it. It is advisory among cooperating add-on
processes only; nothing protects against a process that ignores it. One
route per platform, behind one interface (`coordination.ts`):

| Platform      | Route                                                                                                                                                             | Refusal                                              |
| ------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------- |
| Darwin        | the numeric flag `O_EXLOCK` (`0x20`) at open, with `O_RDWR`, `O_CREAT`, `O_NONBLOCK`, `O_NOFOLLOW` and the numeric `O_CLOEXEC` (`0x01000000`)                     | `EAGAIN` from `open`                                 |
| Linux (glibc) | `open` through `node:fs` with `O_RDWR`, `O_CREAT`, `O_NOFOLLOW` and the numeric `O_CLOEXEC` (`0o2000000`), then `flock(fd, LOCK_EX \| LOCK_NB)` through `bun:ffi` | `EAGAIN` (11, also named `EWOULDBLOCK`) from `flock` |
| any other     | none                                                                                                                                                              | every changing route refuses (below)                 |

- Linux route decision: Nathan, 16 November 2026, 14:22 (route A). The
  POSIX record lock family (`fcntl` `F_SETLK`, `lockf`, and `bun:sqlite`,
  which uses it) is not used: the process owns those locks, so closing any
  other descriptor on the file drops them, and a second open in the same
  process acquires again.
- One module, `linux-flock.ts`, owns the foreign call: the library name
  `libc.so.6`, the signature `flock(i32, i32) -> i32`, the constants
  `LOCK_EX` (2) and `LOCK_NB` (4), and reading `errno` through
  `__errno_location` straight after a failed call. Nothing else in the
  add-on imports `bun:ffi`, and lint bans it everywhere else in contract
  source except `shared/linux-broker-ffi.ts`. A lock is held only when `flock`
  returns 0, so a misread `errno`
  can only become a refusal.
- Start-up self-check (Linux): when the add-on is installed it loads the
  library, resolves both symbols and calls `flock(-1, LOCK_EX | LOCK_NB)`,
  which must return -1 with `EBADF` (9); 0, any other code or an unreadable
  code fails it (`checkedFlock`, decided from the return values alone). It
  touches no file. It proves the binding and the error read, not the
  filesystem.
- Fail closed: when the platform has no route, or the self-check fails,
  coordination is unavailable. Every changing route, recovery included,
  refuses before any write (no state root, no coordination file, no
  intent) with reason `coordination-unqualified-platform` or
  `coordination-self-check-failed`. The refusal detail and
  `capabilities()` carry the observed facts (platform, architecture,
  operating-system kernel release, the failing step) and what is qualified
  ("qualified on"). A call that fails
  with any other error after admission began releases everything taken, in
  reverse, and refuses `coordination-failed` (section 7.1 step 3). There is
  no fallback: no lock file, no PID file, no lock age, no "proceed without
  a coordination lock". Read routes take no coordination lock and stay
  available.
- The order of acquisition is the same on both platforms (section 7.1).
- Contract questions (coordinator's provisional readings, 16 November
  2026; Nathan may overrule; listed in the pull request):
  - N3: ordinary admission runs the local-filesystem check before taking the
    admission lock and refuses network, shared and unknown filesystems (with
    the container's overlay layer allowed for locking only; closure still
    refuses it). Network and shared filesystems remain unsupported (on NFS,
    Linux emulates `flock` with POSIX record locks; see Shared state folders).
  - N4: any Linux whose self-check passes is accepted; `capabilities()`
    reports the route and the facts it observed. No gate on an exact
    kernel release for coordination alone.
  - N5: a program started through the programs add-on does not hold the
    coordination lock (section 7.2; close-on-exec). Observed on Linux: even
    with close-on-exec cleared on purpose, a child started by `Bun.spawn`
    did not hold it, because `Bun.spawn` passes no descriptor beyond stdio.
    So no single-guard fault for this property can be built through
    `Bun.spawn`; case C01.e's detected twin hands the locked descriptor to
    the child as its stdin. Both routes also set `O_CLOEXEC` themselves
    (accepted decision BN-03, 17 November 2026), and C01.e starts a child
    through the C library's `system()`, which inherits every descriptor
    without it. Without the flag that observation was seen failing on Bun
    1.4.0 (macOS) and 1.4.2 (Linux) and passing on Bun 1.4.4, which sets
    the flag itself; the supported runtime is the pinned Bun (1.4.5).
- Qualified where (observed, never implied beyond it):
  - Darwin: lock probe, 16 November 2026, macOS 26.6, APFS local volume,
    Bun 1.4.4.
  - The lock probe (`tests/kernel/state/linux-coordination.probe.test.ts`)
    is an observation instrument: its rows pass whatever the candidates do,
    and prove nothing by themselves. Its printed `PROBE` lines are the
    evidence a reviewer judges; the behaviour is proved by the case table.
  - Linux, observed 16 November 2026: one environment only, an offline
    OrbStack container on a Mac mini: Ubuntu 24.04, arm64, operating-system
    kernel release `7.2.12-orbstack-00394-gbecdd6130068`, glibc 2.39, Bun 1.4.4
    (`38afee6c8`), non-root (euid 1000); state roots on overlay (the
    container root and `/tmp`) and on a btrfs volume; the lock probe also on
    tmpfs (`/dev/shm`). The hosted `ubuntu-latest` runner (x86_64, its own
    operating-system kernel and filesystems) is not yet observed and is owed before any claim
    there. Nothing else is implied: other distributions, kernel releases,
    architectures, musl, other filesystems, network or shared filesystems,
    root and namespaces stay unproved.
  - The qualification table (section 10) stays empty either way:
    coordination is not stopped-owner qualification.

### 7.1 Admission ordering (one documented order)

1. Validate input; declare and canonicalise scope (no coordination yet).
2. Acquire `coordination/admission.lock`: bounded wait, 10 ms polling, at
   most 2,000 ms by default; a host may set 1 to 10,000 ms. These are
   engineering numbers with no contract source. Admission holds this lock
   only for a scan and one publication (milliseconds), so 2,000 ms absorbs
   contention on a loaded host; the 10,000 ms ceiling keeps a person's
   command from appearing hung behind an admission it cannot see, and the
   command's own deadline still applies. 10 ms polling keeps the wait cheap.
   Expiry refuses as a temporary confirmed-unchanged condition (`busy`),
   never as the held-lock station.
3. Acquire every conflict-key coordination lock in ascending lock-file name
   order, non-blocking. Any `EAGAIN`: release what was taken, in reverse,
   then refuse `held-lock`.
4. Under those coordination locks, read every operation (section 5). For
   each unresolved case whose scope conflicts (section 6): probe its
   `owner.lease` non-blocking. Held means a live owner: refuse `held-lock`.
   Free means refuse `unresolved-case`, binding that case's `operationId`.
   A read refusal of the store refuses admission (never treated as empty).
   A recovery command applies only the live-owner half of this check: other
   unresolved cases never block a closure, because closure performs no domain
   effect, and two overlapping crashed cases must each remain closable.
   Under the REC-5 and REC-7a exception (section 10), a changing command whose
   state declaration sets `supersedeUnresolved: true` may supersede its own
   earlier unresolved case(s) whose conflict keys are all covered by the new
   run's scope (unknown scope on either side refuses). A probe that returns
   `failed` refuses `lease-unreadable` immediately and never leads to a clear.
   Before step 5, the add-on checks the local-lock filesystem gate and acquires
   each target's `owner.lease` (busy refuses `held-lock`, failed refuses
   `lease-unreadable`), re-reading each target under its held lease to confirm
   it is still unresolved, intact (no record hidden in a torn tail, no damaged
   closure), same command, scope-covered, and unchanged. Target leases stay
   held across step 5 and step 6: the new run publishes its own intent in step 6
   BEFORE writing each target's `outcome-unknown` closure, then releases the
   target leases, moves settled cases, and releases `admission.lock` in step 7.
   A live owner still refuses `held-lock`.
5. For an approved effect: issue the kernel `ExclusiveScope` for the
   approval resource, which must be one of the declared resources, and call
   `revalidateAndConsume` (CMD-9 step 7). Denial, consumed-then-lost and
   store failure are three distinct outcomes (section 9).
6. In `staging/<operationId>/`: create and lock `owner.lease`, write and
   flush `intent`, flush the directory; rename to `operations/<operationId>`
   and flush `operations/`.
7. Release `admission.lock`. Keep the key coordination locks and the lease
   until the transaction ends.

At transaction end: append and flush the own-run final event, release key
coordination locks, then release the lease last.

Bounded waiting ends only in acquisition, refusal, a signal (the kernel
lifecycle exits 130 or 143) or the declared deadline (CMD-12). Held-lock
refusals are never retryable (CMD-12, V-22).

### 7.2 Owner record and the stopped-owner condition

The owner of an operation is the run that published its intent. Its proof
of life is the `owner.lease` coordination lock, held from before publication
to the end of its transaction. A held lease is proof the owner's open file
description still exists, so the owner may still act.

A free lease is not stopped-owner proof by itself (REC-7): a delegated
writer started through the programs add-on does not inherit the lease, and a
parent's death is never proof. The candidate runtime proof is "lease free and
no `delegate-admitted` event and no torn events tail". It is usable only
when the current environment matches a reviewed row of the qualification
table (section 10). The foundation table is empty, so in production the
stopped-owner condition is unavailable and every closure of an unresolved
case hands off (expected foundation outcome O10 and Q01). Lock age, PID
presence or absence, host name and sent signals are never consulted.

There is no lock reclaim step: a coordination lock whose holder died is
released by the kernel, and acquiring it grants coordination only. The
unresolved case still blocks overlapping work until a valid closure (REC-7,
REC-3). Human-assisted takeover (REC-7a) has nothing to replace in this
protocol and stays unavailable with a handoff.

## 8. Effect recording (CMD-10a, CMD-11)

Inside one admitted transaction, `record(effect, operation, readBack)`:

1. Refuse an effect the command did not declare, or one already recorded.
2. Append and flush `effect-started`.
3. Issue a `RecordedEffect` for this run and effect; mark it active.
4. Call `operation`. A throw appends `effect-unconfirmed`
   (`operation-failed`); the effect is uncertain.
5. Mark the effect closing: new `admitStart` calls are refused; wait for
   starts already admitted to settle.
6. Call `readBack`. `true` appends `effect-confirmed`; `false` or a throw
   appends `effect-unconfirmed`. Never completion from the operation's own
   return value.

The transaction proof is computed from this run's own records:

| Observation                                          | Transaction state                      |
| ---------------------------------------------------- | -------------------------------------- |
| No effect started                                    | `unchanged`; own `not-applied` event   |
| Every declared effect confirmed                      | `completed`; own `completion` event    |
| Some confirmed, none unconfirmed, some never started | `partially-completed`; `outcome` event |
| Any started but unconfirmed                          | `unknown`; `outcome` event             |

Remaining effects in a run's own proof are declared effects never started
under the write-ahead protocol.

Recovery classification (closure and history) never uses the journal alone
(CMD-11): for each intended effect the host observer reports `present`,
`excluded` (host evidence rules out the attempted effect), `absent` (current
absence only) or `unobservable`.

| Observer                         | Journal                           | Recovery class                                   |
| -------------------------------- | --------------------------------- | ------------------------------------------------ |
| present                          | any                               | completed                                        |
| excluded                         | any                               | remaining                                        |
| absent                           | no `effect-started`, no torn tail | remaining                                        |
| absent                           | started or torn tail              | uncertain (absence never proves non-application) |
| unobservable or observer failure | any                               | uncertain                                        |

## 9. Approval consumption (CMD-15, A19)

The host passes `{ runtime, request }`, where `runtime` is
`approval(...).runtime(descriptor)` called with the same descriptor given to
`contractFor({ state })`. Under step 5 of section 7.1:

| Approval result                  | State outcome                                                             |
| -------------------------------- | ------------------------------------------------------------------------- |
| `{ admitted: true }`             | intent records `approval.reference`; effects may begin                    |
| `{ admitted: false }`            | `denied`: refused, unchanged; no intent                                   |
| rejection with `consumed: true`  | `approval-lost`: refused, unchanged; no intent, no effect, never refunded |
| rejection with `consumed: false` | `approval-unavailable`: refused, unchanged; item preserved                |

A crash after consumption and before publication leaves no operation and a
consumed item: no refund, no replay.

## 10. Qualification gate (REC-7b, REC-8, Q01)

`qualification` is a frozen table of reviewed environment rows. Each row
must name OS and version, filesystem, primitive, process and boot identity,
namespace, delegated-writer handling, failure cases and evidence. The
foundation table is empty. Capabilities:

| Capability                                              | Production foundation default                                                                                      |
| ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------ |
| Runtime stopped-owner proof (closure of a crashed case) | unavailable, handoff                                                                                               |
| Automatic reclaim                                       | unavailable, handoff (no reclaim step exists)                                                                      |
| Human-assisted takeover (REC-7a)                        | unavailable, handoff                                                                                               |
| Human `outcome-unknown` closure                         | unavailable without a qualified authority source, handoff (except `supersedeUnresolved` or `scope-target-missing`) |
| Scope-target-missing `outcome-unknown` closure (REC-5)  | opt-in per resource (`filesystemRoot: true`), available under key locks, `owner.lease`, and local-lock gate        |

### REC-5 and REC-7a exception: opt-in same-command superseding closure

An `outcome-unknown` closure normally requires an authority the caller cannot
forge (REC-5), and taking over while a program started by an earlier run may
still be running normally requires a qualified stopped-owner proof across a
reboot or human takeover (REC-7a). `state.close` continues to refuse
`outcome-unknown` without a qualified authority source
(`human-closure-unqualified`) and continues to refuse same-boot
`delegate-admitted` records (`delegate-recorded`), and human takeover stays
unavailable.

**Exception (decided by Nathan, 22 November 2026)**: a changing command whose
author sets `supersedeUnresolved: true` on its state declaration makes a
stronger promise: the command is safe to run again even alongside a leftover
copy of the program an earlier run started. The kernel never tries to stop that
leftover program. Unflagged commands keep the ordinary admission path unchanged.
On the flagged path, the declaration and scope are read once into frozen plain
data, the command identity is supplied by the kernel (the attached command, not
`declaration.command`), and one lock owner holds the admission lock, key locks,
and every target owner lease in one `finally`, transferring key locks and the
new run's lease explicitly to the run. Under `supersedeUnresolved: true`, the
next run may close its own earlier unresolved case(s) (including cases carrying
a same-boot `delegate-admitted` record) with `disposition: "outcome-unknown"`,
`authority: null`, empty `evidence: []` (nothing was observed), the healing
run's `recoveryRunId`, and the working qualification label
`superseded-owner-lease-free`, only when all hold:

1. the store is read once to list conflicting unresolved cases, and nothing
   filters that list again;
2. the coordination route is available and, when conflicting cases exist, the
   local-lock filesystem gate passes (even when no capability qualification row
   matches): all five state folders lie on the same device and
   `statfsSync(root).type` is a local filesystem whose lock is honoured (Linux:
   `btrfs`, `ext2/3/4`, `xfs`, `tmpfs`, `zfs`, `f2fs`, `bcachefs`, refusing NFS,
   SMB/CIFS, overlay, FUSE, 9p, and unknown types; macOS: local APFS matching
   the root volume's `statfsSync("/").type`, refusing network volumes and
   unknown types). Otherwise admission refuses `supersede-filesystem-unsupported`
   with no closure;
3. for each conflicting case, taking `owner.lease` is the decision, with no
   probe and no skip verdict (busy refuses `held-lock`, failed refuses
   `lease-unreadable`);
4. re-read while holding `owner.lease`, the case is still unresolved, intact
   (no record hidden in a torn tail and no damaged closure), unchanged in
   revision, recorded under the same kernel command identity, and covered by
   the new declaration's declared resources (the dead case's recorded declared
   resources and invariants are a subset of the new declaration's declared
   resources and invariants, without fresh filesystem resolution; unknown scope
   on either side refuses `unresolved-case`); and
5. the new run consumes approval and publishes its own intent BEFORE writing
   any dead case's closure, so a crash between the two leaves both cases
   unresolved and the scope blocked; each closed id is recorded at the link
   commit point.

The closure records plainly that the outcome is unknown and never claims
completion (REC-4 holds: the case is closed, not completed, and the original
intent and event history remain readable). Every result path reads the kernel's
recorded superseded set so the new run's envelope names every cleared operation
id in `result.superseded` (working field name; omitted when no case was
cleared). Every other conflicting unresolved case, and every command without
`supersedeUnresolved: true`, continues to refuse as before.

### REC-5 exception: scope-target-missing closure

**Exception (decided by Nathan, 9 December 2026, 13:19)**: a command author may
mark a declared resource (path or key form) with `filesystemRoot: true`,
promising that every effect of the command lies inside that folder and that the
declared path names the folder itself. The mark is recorded on the resource
entry in the intent record (unmarked entries omit the key; no new journal
version). When an unresolved case is closed through `state.close` with
`disposition: "outcome-unknown"` and no authority, and all of the following hold
on the case re-read under its key locks, `case:<id>`, and `owner.lease`:

1. `owner.lease` was taken by this closure (busy refuses `owner-live`);
2. no record hides in a torn tail and no `delegate-admitted` may still run
   (same-boot or missing boot identity refuses);
3. the recorded scope is known, has at least one resource, has no invariant, and
   every resource carries `filesystemRoot: true` with an absolute path;
4. every recorded path is absent by `inspectHostPath` (`missing`; a failed
   inspection is not absent); and
5. the state root passes the local-lock filesystem gate,

the kernel links an honest closure with `disposition: "outcome-unknown"`,
`authority: null`, one `{ effect: "scope:<resource>", observation: "absent:<path>" }`
evidence entry per marked resource in recorded order, and qualification label
`scope-target-missing`, keeping the original intent and events readable (REC-4).
If any condition fails, `state.close` falls through to the existing chain
unchanged. `state.history()` evaluates the same predicate without locks and
reports it as `scopeTargetMissing`.

A labelled test-only fixture module may supply a fixture qualification to a
test host. It never alters the production table; any closure it enables is
stamped `fixture:<label>`, the history route reports it, and
`capabilities()` reports the proof as `fixture-only`, never `available`.

Module placement (repair round 1): `index.ts` is the only host entry and
fixes the production seams (reviewed table, no observation hook);
`install.ts` is internal; `fixture.ts` is the labelled test entry that can
set a fixture qualification and the observation hook (`admission-wait`,
`staged`, `closure-staged`), and can name the C library for the Linux
route's self-check (a missing library makes it fail; Linux route, 16
November 2026). The repository lint configuration bans every import of
`addons/state/` other than `index.ts` from source outside that folder;
tests are exempt. It also bans the spellings that reach the same files
another way: a non-literal `import()`, `require`, `createRequire` and
`import.meta.require`, a doubled slash, a `.` or `..` segment inside a
path, a leading `./` before `..`, and `../state/` from another add-on
folder (delta review F1; Linux review F1); the Contract 3 kernel's internals
get the same, and so does the diagnostics folder, which differs only in the
logging packages it may import. Spellings are matched case-sensitively; a
case variant on a case-insensitive volume is not caught. A generated host's
configuration needs the same bans. Reachability stays a lint guard against
accident, not isolation:
the code-enforced half is that a fixture never reports `available` and
every closure it enables is stamped `fixture:<label>`.

## 11. Transition table and crash boundaries (REC-8)

Every transition maps to at least one frozen case identity in
`tests/kernel/state/cases.ts`. A crash at the boundary named in the
second column leaves the on-disk state in the third.

| Id  | Transition                                    | Crash at boundary leaves                                  | Cases               |
| --- | --------------------------------------------- | --------------------------------------------------------- | ------------------- |
| X01 | input validated, scope declared               | nothing written                                           | P04.a               |
| X02 | admission lock wait                           | nothing written; wait bounded                             | O03.a, O03.b, T01.b |
| X03 | key coordination locks taken in order         | nothing written; kernel releases locks                    | O01.a, O02.a, P06.a |
| X04 | unresolved and live-owner check               | nothing written                                           | P05.a, K09.a, P03.a |
| X05 | approval consumed                             | consumed item, no operation; no refund                    | S01.a, S03.a        |
| X06 | staging lease, intent written                 | staging only; readers ignore it                           | J01.c               |
| X07 | staging renamed into `operations/`            | intent present: listed as unresolved                      | J01.a, L01.a        |
| X08 | `effect-started` appended                     | listed; effect uncertain unless observer proves otherwise | J01.a, J04.f        |
| X09 | domain effect performed                       | listed; observer decides                                  | K02.a, J06.a        |
| X10 | `effect-confirmed` or `-unconfirmed` appended | listed; recovery still reads back                         | L01.b, J05.a        |
| X11 | `delegate-admitted` appended                  | listed; runtime stop proof refused                        | B01.a, K08.b        |
| X12 | own final event appended                      | completion or not-applied: resolved; torn: listed         | J04.a, L01.c, T02.a |
| X13 | key coordination locks and lease released     | as X12                                                    | L01.e               |
| X14 | envelope emitted                              | as X12                                                    | J02.b               |
| X15 | emergency record (catchable crash)            | one `emergency` event or nothing                          | B04.a               |
| X16 | recovery admission (key locks, lease probe)   | nothing written                                           | K08.a, O04.a        |
| X17 | stopped-owner condition evaluated             | nothing written; unavailable without a row                | O10.a, Q01.a        |
| X18 | revision and evidence evaluated               | nothing written                                           | K03.a, K06.c        |
| X19 | closure written in staging                    | staging only; no closure                                  | K06.e               |
| X20 | closure linked no-replace into the case       | valid closure: case resolved                              | K02.a, K06.a        |
| X21 | closure retried with the same identity        | prior disposition; no new record                          | K06.a               |
| X22 | later change after closure                    | closure unchanged; case not relisted                      | K07.a               |

## 12. Interface for other modules

- Host (`index.ts` only): `stateAddon(options)` returns the descriptor for `contractFor`, the
  `emergencyRecord` for `runProcess`, `transaction(ctx.state, declaration,
  work)` for changing handlers, and read functions for the report and the
  case history inspect commands, plus `close(...)` for recovery commands.
- Approval: section 9.
- Programs (slice B): `RecordedEffect.admitStart(runId, effect, start)`
  rejects a wrong run, a wrong or inactive effect, or a closing effect before
  calling `start`; it appends and flushes `delegate-admitted` first and keeps the
  effect from closing until `start` settles.
- Writer and lifecycle: `emergencyRecord(facts)` makes one synchronous,
  bounded append to the active operation's `events` and never throws.

## 13. Open points for the foundation coordinator

- Human-authority item identity (T4 R8) is not chosen here. The closure
  record needs a stable reference to the consumed item. Under option 3
  (issuer-assigned grant identity) the journal records that identity; under
  options 1 and 2 a crash between consumption and closure publication leaves
  that operation unable to close under new authority.
- A tri-state read-back (present, excluded, unknown) inside a live run would
  let a run confirm its own not-applied effect after an attempted operation.
  The kernel's `readBack` returns a boolean, so this design classifies such an
  effect uncertain.
- Linux coordination: contract questions N3 to N5 in section 7.
