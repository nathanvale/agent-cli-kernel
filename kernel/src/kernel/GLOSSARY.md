# Kernel runtime glossary

This file holds the words of the kernel runtime; `GLOSSARY-MAP.md` lists every glossary.

### Command results

**Repair action**:
The fixed repair guidance a station declares for Command Contract 3's
`repairAction` field. It is `null` on success and otherwise explains the
repair or the named handoff.
_Avoid_: Repair (for a station's guidance; Repair names a tool message's Repair: line)

**Kernel station**:
A station the kernel adds to a command without an author declaration, covering
usage refusals and internal failures.
_Avoid_: built-in station (for a kernel station)

**Station defaults**:
The station fields most stations share: required reachability, no unreachable
rationale and no retry delay.

**Plain renderer**:
A command's optional `plain` function. It receives the validated envelope of
a success the command's handler returned, less its diagnostics field, and
returns the lines the kernel prints after the message without `--json`.
_Avoid_: formatter, output hook

**Full discovery**:
`--discover-all`: every command's `--discover-command` data, less station prose.

**Public redaction**:
Replacing each secret value a run setup declares with `[REDACTED]` in a result's message and data before the kernel writes it.

**Help group**:
An optional, trimmed, non-empty heading (1 to 64 characters, with no control or format characters) declared as `group` on a command to group it under a named section in plain `--help` and expose that grouping in `--help --json`. See also: **Route prefix**.
_Avoid_: category, section (for a command's declared help group)

**Route prefix**:
A non-empty leading sequence of route words shared by one or more discoverable commands when no declared command route (including a root operation's `[]`) is a leading part of those words. See also: **Subject**, **Help group**.
_Avoid_: group word

**Agent start block**:
An optional object (`help.agentStart` on `contractFor`) with an optional `note` (trimmed, 1 to 240 characters) and a non-empty `commands` list of 1 to 8 `{ command, summary }` entries (trimmed, 1 to 120 and 1 to 160 characters, with no control or format characters). Plain `--help` prints it under `Start here (for AI agents):` right after `Usage:` and the CLI summary, with `commands` aligned in two columns, and `--help --json` carries it as `agentStart`.
_Avoid_: agent banner, quickstart block (for the declared agent start block)

**Command stdio**:
A command's declared `stdio`: `envelope` (the default, where the kernel writes
the command result to stdout) or `raw-passthrough`. See also: **Raw
passthrough command**.
_Avoid_: output mode, stream mode (for a command's declared stdio)

**Raw passthrough command**:
A command declared with `stdio: "raw-passthrough"`. On its process run it may
start one program with inherited stdio, the kernel writes nothing to stdout,
and the process exits with that program's exit status (ADR 0005). It is the
only exception to CMD-14.
_Avoid_: streaming command, proxy command, raw mode (raw mode is how a terminal adapter reads keys)

### Interactive runs

**Empty invocation**:
Running a CLI with no command words, no switches, no `--json`, and no `--deadline-ms`. It runs the interactive **Default command** when one applies and otherwise prints plain help with exit code 0.
_Avoid_: bare run, no-args run

**Default command**:
The one ordinary command a CLI names, with `defaultCommand`, to run when no
words are typed after its name in an interactive run.
_Avoid_: bare-name command; root command (a root operation is Command Contract 3's route-`[]` command, which this is not); front door (in a name)

**Interactive run**:
A run that has a terminal adapter (in a process: both stdin and stdout are
terminals) and whose typed words hold no `--json`. See also: **Terminal status**.
_Avoid_: terminal run

**Terminal adapter**:
The kernel's seam for reading keys from and drawing on a terminal: the
`/dev/tty` adapter in a process, or `scriptedTerminal` in tests.

### Terminal status

**Terminal status**:
The kernel telling a terminal what a run is doing, through OSC 7501 status reports on `stderr`. It includes process runs whose `stderr` is a terminal, even when `stdout` is redirected, so a run can send terminal status without being an **Interactive run**. It excludes `--json` runs, raw passthrough commands, in-process runs and runs with `NO_OSC_STATUS` set. See also: **Interactive run**.
_Avoid_: program status (program names a child program in the Programs add-on), status telemetry, OSC status

**Status report**:
One OSC 7501 message a run writes to the terminal. A status report is part of **Terminal status** and replaces one **Status record** whole.
_Avoid_: frame, transition, update, report (alone; a report also names the diagnostics freeze report)

**Status record**:
What the terminal keeps for one run and one id: the latest **Status report** for it. The record with no id is the run's root status record.
_Avoid_: record (alone), entry (for a status record)

**Status span**:
A status record with an id, under the run's root status record, for one piece of a run's work. A status span is a kind of **Status record**; an author opens one through the status handle's `span()`.
_Avoid_: subtask, child record

**Status value**:
What a status report says the run is doing: `idle`, `working`, `blocked`, `done` or `error` (the protocol's `state` key). `idle`, `done` and `error` are final status values; after one, the run sends no more status reports. See also: **Status report**.
_Avoid_: state (alone; State names the state add-on), phase (for a status value)

### CLI source layout

**Subject**:
The domain noun a group of commands acts on, named by the first word of their
route. See also: **Route prefix**.
_Avoid_: feature (for a subject), resource (a resource is a state add-on coordination lock target), domain (for a subject), slice, topic

**Shared edge**:
A module in `src/shared/` used across subjects that touches external state,
settings, child programs or the CLI's shared cause table, or holds logic those
subjects share that cannot live in one subject's `rules.ts`.
_Avoid_: util, helper, common, core (for a shared edge)

### Internal kernel names

**Directive**:
A comment a tool reads as an instruction rather than as prose, in that tool's
exact form: `eslint-disable`, `eslint-disable-next-line`, `eslint-disable-line`,
`eslint-enable`, `@ts-expect-error` or `@ts-ignore` with a reason in words,
line-only `@ts-check` (`@ts-nocheck` is refused), `biome-ignore` (`-all`,
`-start`, `-end`) with a valid category (when `allowBiomeLint` is `false`, only
`biome-ignore` and `biome-ignore-all` with `format` stay) and reason in words, or `fallow-ignore-next-line` or
`fallow-ignore-file` with `-- reason` in words. TypeScript, Biome and Fallow
directives must sit alone on their line, and every line of a comment block is
checked; prose after a directive-looking word or a directive hidden on a later
line of a comment block is refused.
_Avoid_: pragma, annotation (for a directive)

**Contract boundary**:
The public set of authority identity, resource identity and absolute path
constructors exposed as `boundary` and `contractFor().boundary`. Their values
carry the kernel's validated identity and path types into a command's code.

**Names check result**:
The names check's `NamesCheckResult`: stderr text and a numeric process exit
code. It is a script result, separate from Command Contract 3's Outcome.

**Validate inspect shape**:
`validateInspectShape` checks an inspect command declaration's fields before
construction or registration. It does not admit a command for a run.

**Validate changing shape**:
`validateChangingShape` checks a changing command declaration's fields before
construction or registration. It does not admit a command for a run.

**Lock probe**:
A compiler input used by the kernel's lock tests to check a type constraint
with the native and lint-view compilers. `lock-probes.ts` owns their batch
runner. This is separate from verify-cli's Probe of a target CLI.
