# Raw passthrough commands inherit the CLI's own stdio

Status: accepted

## Context and Problem

Some commands exist only to put one program between two other programs. The
first is `credentials ssh`, used as `GIT_SSH_COMMAND` and for binary `tar`
streams (`nathanvale/agent-credentials#41`, issue #295 here). Git talks to the
remote through it: more than 64 KiB of arbitrary bytes each way, and an exit
status Git reads.

Before this decision the kernel could not serve that command:

- The programs add-on only buffered a program's output up to
  `outputLimitBytes`, and gave it a bounded `input` or a closed stdin. CMD-14
  (accepted decision, Nathan, 19 November 2026, 10:14) says "no program ever
  inherits the CLI's own stdin".
- The lifecycle always wrote a station line or a JSON envelope to stdout,
  which corrupts a binary stream.
- The process exited with its station's exit code (0, 2, 3, 4 or 75), which
  erases the program's own code, such as 7 or 255.
- The kernel's lint rightly forbids `Bun.spawn`, `node:child_process` and
  direct `process.stdout`, `process.stderr` and `process.stdin` in a consuming
  repository's `src/`, so a command cannot work around any of this.

The question: how does a kernel-based CLI offer a command whose whole job is
to stream a program's bytes, without weakening CMD-14 for every other command?

## Decision Drivers

1. Bytes pass through unchanged in both directions, with no kernel bytes on
   stdout, at any size.
2. The caller sees the program's own exit status.
3. CMD-14, buffered output, the envelope on stdout and station exit codes stay
   exactly as they are for every command that does not opt in.
4. The program stays owned: its own process group, the same stop ladder, the
   same timeout, and the same journal record when it is an external effect.
5. The rule holds on every route a command or a program can be built by.

## Considered Options

- **A. Let the command bypass the kernel.** Relax the lint rule for one file
  and let the command call `Bun.spawn` itself.
- **B. A streaming capability.** Keep the envelope, and add a programs method
  that copies bytes between the CLI's streams and the program's pipes.
- **C. A raw passthrough command kind with inherited stdio.** A command
  declares `stdio: "raw-passthrough"`. On its process run the programs add-on
  may start one program with `stdio: "inherit"`.

| Driver                      | A. Bypass                                        | B. Streaming capability                                             | C. Raw passthrough kind                                       |
| --------------------------- | ------------------------------------------------ | ------------------------------------------------------------------- | ------------------------------------------------------------- |
| 1. Bytes unchanged          | Yes                                              | Only if the envelope is also dropped; copying adds a buffer to tune | Yes: the program holds the CLI's own file descriptors         |
| 2. Program's exit status    | Only by calling `process.exit` in the command    | No: the station's code still wins                                   | Yes                                                           |
| 3. Other commands unchanged | No: the lint exception is per file, not per rule | Yes                                                                 | Yes: the exception is a declared kind                         |
| 4. Program stays owned      | No: no owned group, no stop ladder, no journal   | Yes                                                                 | Yes: same `OwnedGroup`, timeout, abort and `domain(recorded)` |
| 5. One rule on every route  | No                                               | Yes                                                                 | Yes: one seam on the run decides                              |

## Decision

We choose option C: the **Raw passthrough command**. It is a scoped exception
to CMD-14, only for raw passthrough commands. Every other command keeps CMD-14 unchanged.

Authority: Nathan, 9 December 2026, 22:21 and 22:28 AEDT, recorded in issue
#295 under "Explicit CMD-14 Exception".

### The command kind

- `command()` and `changing()` take `stdio: "envelope" | "raw-passthrough"`,
  the **Command stdio**. It defaults to `"envelope"`. A hand-built declaration
  may carry the same field.
- A raw passthrough command must declare `capabilities.programs`. The type
  refuses it otherwise, and so does `contractFor`.
- On a raw passthrough command's process run (`runProcess`):
  - The kernel writes nothing to stdout, with or without `--json`.
  - A result reached before any program reported its exit is written to
    stderr only: the plain lines, or with `--json` the one envelope line. This
    covers usage refusals, domain refusals and failures before the program
    starts. The process exits with that station's exit code.
  - A usage refusal raised before the kernel selects a command counts too
    when the invocation names a raw passthrough command: a bad or repeated
    `--deadline-ms`, a value on a boolean switch, or a navigation switch that
    conflicts or is misplaced. An invocation names the command its words
    select once every global switch and switch value is set aside, so
    `relay --json --help=1` and `--help=1 relay --json` both name `relay`.
    The envelope keeps its `<cli>.dispatch` identity.
  - Once the program has reported its exit, a success writes nothing at all. A
    result that is not a success is written to stderr.
  - The process exit status is the program's: its exit code, or 128 plus the
    signal number when a signal killed it. A report that is neither a code
    from 0 to 255 nor a signal from 1 to 127 becomes 1.
  - The kernel leaves by setting `process.exitCode`, never by calling
    `process.exit` at once. The process host ends the process with the same
    status if it is still alive 500 ms later, so a handle a handler left open
    cannot hold the CLI forever.
- A stop signal to the CLI keeps its own exit status (130 or 143) and stops
  the program through the stop ladder, as for any command.
- A run through `runInProcess` never offers inherited stdio, because its
  stdio belongs to the host process. It returns its envelope as usual.

### The program request

- `ProgramRequest` takes `stdio: "buffered" | "inherit"`, the **Program
  stdio**. It defaults to `"buffered"`, which behaves exactly as before.
- `"inherit"` passes the CLI's own stdin, stdout and stderr to the program:
  **Inherited stdio**. It
  keeps the exact environment, the working folder, `uid` and `gid`, the
  detached process group, the stop ladder, `timeoutMilliseconds`, the run's
  abort signal and `programDetails()`. The result has empty `stdout` and
  `stderr`, `outputTruncated: false`, and the program's exact `exitCode`, or
  `null` with the signal in `programDetails().signal`.
- The add-on refuses, before any program or admission:
  - a `stdio` that is neither value;
  - `"inherit"` with an `input`;
  - `"inherit"` on a run that is not a raw passthrough process run.
- A run starts one program with inherited stdio. The add-on refuses a second
  one before it starts.

### The seam

`RunControl.inheritStdio` is present only on a raw passthrough command's
process run. The first call claims the CLI's stdio for one program and returns
the function that reports that program's exit. Every later call returns
`undefined`. An add-on that finds it absent keeps CMD-14. A missing entry
reads as closed.

## Consequences

- Good: Git over SSH and binary `tar` streams work through a kernel-based CLI
  with the program still owned, bounded and journaled.
- Good: no command gains inherited stdio by accident. The command declares it,
  the type and `contractFor` check it, and the add-on refuses it anywhere else.
- Good: a concurrent run is never refused for coordination when each run's
  transaction uses its own key, such as `{ resource: "ssh-run", key: runId }`,
  and each still journals its external effect.
- Bad: a raw passthrough command gives its caller no envelope on success. A
  caller that needs one must use a different command.
- Bad: a pre-spawn refusal and the program can both exit 2 or 3. The refusal
  is told apart by its text on stderr, not by its status.
- Bad: the program runs detached, in its own process group and (on the pinned
  Bun, probed on macOS) its own session. It has no controlling terminal, so it
  cannot open `/dev/tty` to prompt, and a terminal's Ctrl-C reaches the CLI
  first and the program only through the stop ladder. A terminal on stdin is
  not covered by a test.
- Neutral: discovery data does not say which commands are raw passthrough.
  The command's summary should say so.

## Open Points

These are not ruled yet. The code takes the first reading of each.

- When the program exits 0 but the kernel's own result is not a success (for
  example a journal that could not be finished), the process exits 0 and the
  failure is on stderr. The issue text says the status is the program's exact
  exit code. The other reading is that a 0 from the program must not hide a
  kernel failure.
- A raw passthrough command is not required to say so in its summary, the way
  `callerProgramDisclosure` is required for caller-supplied programs.
- A refused invocation names a raw passthrough command even when a global
  switch comes before its route, as in `--help=1 relay`. The other reading
  counts only an invocation whose first words are the route, and leaves that
  refusal's `--json` envelope on stdout.

## Confirmation

Built evidence:

- `kernel/src/kernel/raw-passthrough.ts` owns the command kind, the run's
  claim, the exit status and the stderr-only writes.
  `kernel/src/addons/programs/index.ts` owns the request checks and the
  inherited start.
- `tests/kernel/programs/raw-passthrough-process.test.ts` runs a real CLI: 300
  KiB of arbitrary bytes (with NUL and non-UTF-8 bytes) byte for byte through
  stdin and stdout, `exit 7`, `SIGTERM` and `SIGKILL`, a `SIGTERM`-ignoring
  group at its timeout and at a stop signal, refusals on stderr only, and two
  concurrent journaled runs.
- `tests/kernel/programs/program-stdio.test.ts` pins each request refusal on
  the `inspect`, `supplied` and `domain` routes.
- `tests/kernel/raw-passthrough.test.ts` pins the declaration checks, the
  run seam, the exit status and each usage refusal kind against a recording
  host. The real CLI test pins the same refusals at zero bytes on stdout, the
  drained exit, its 500 ms bound and a clean run's own exit.
- Compiler lock `K7` (`tests/kernel/locks/cases.ts`) pins the type refusal.
- Planted fault records `2cae80a0-raw-passthrough-*`,
  `2cae80a0-program-stdio-*`, `1c2e7c4d-raw-passthrough-*` and
  `1c2e7c4d-named-command-*` in `tests/planted-faults/fault-records/`.
