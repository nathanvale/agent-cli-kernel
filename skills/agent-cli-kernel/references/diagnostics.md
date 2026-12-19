# Diagnostics and public redaction

The diagnostics add-on writes bounded, redacted JSONL diagnostic records for a
run to a private file outside stdout and stderr, and reports any loss in the
result envelope. Public redaction shares the same `SecretSources` declaration
to redact declared secrets from the result-envelope fields listed below before
the writer emits them.

## Setup

1. List `"diagnostics"` in `installedAddons` on `contractFor`.
2. In each command declaration (`command` or `changing`) that records
   diagnostics, set `capabilities: { diagnostics: true }`.
3. Import `diagnosticsAddon` from `agent-cli-kernel/addons/diagnostics` and
   pass `addons: { diagnostics: diagnosticsAddon({ cli, suite, environment, argv, secrets }) }`
   in `setup` to `runProcess` or `runInProcess`.
   - `cli` names the CLI (a safe path segment matching `contractFor`'s `cli`).
   - `suite` (optional) names the suite folder under the state base folder (one
     safe path segment, following the same rule as `cli`). When omitted, it
     defaults to `my-agent-dojo`.
   - `environment` is the process environment, used to resolve the state folder
     and read environment secrets.
   - `argv` (optional) is the invocation's argument array, used to read option
     and file-option secrets.
   - `secrets` (optional) is a `SecretSources` value.

The add-on attaches when a declaring command reaches handler entry, before the
handler runs, with no disk I/O until the first record is written. When a
handler writes no records, no log file is opened (`file` is `null` and `closed`
is `false`).

When opened, the log file lives under
`$XDG_STATE_HOME/<suite>/<cli>/diagnostics/` (or
`~/.local/state/<suite>/<cli>/diagnostics/` when `XDG_STATE_HOME` is unset or
invalid), where `<suite>` defaults to `my-agent-dojo` when `suite` is omitted.
The suite folder, `<cli>` folder and `diagnostics` folder are created with mode
`0700` under trusted ancestors, and each run's log file is created with mode
`0600`. When the descriptor closes cleanly before freezing, the add-on attempts
to create a closed marker beside the file; any marker-creation failure is
ignored, so `closed` reports a clean descriptor close, not a confirmed marker.

## Recording

Inside a handler, call `context.diagnostics.record(event, facts, level?)`:

- `event`: a string naming the event (or source when forwarding from a
  framework logger).
- `facts`: a `JsonValue` carrying structured details.
- `level` (optional, defaults to `"info"`): one of `"trace"`, `"debug"`,
  `"info"`, `"warning"`, `"error"` or `"fatal"`. Any other value is dropped and
  counted in `droppedRecords`.

`record` is synchronous (`void`) and never throws back to the handler. Never
write diagnostic logs to stdout or stderr; send them to
`context.diagnostics.record`. A normal JSONL line includes the header fields
`time`, `seq`, `runId`, `command`, `elapsedMilliseconds` and `level`, plus
`event` and `facts`. When a serialized line exceeds the 64,000-byte limit, the
shortened JSONL line replaces `event` and `facts` with `truncated` and
`retainedPrefix` alongside the same header fields (or writes only `truncated`
if even the header cannot fit within the limit). Records submitted after input
closes or after `context.signal` aborts are dropped and counted in
`droppedRecords`.

## Public redaction and sharing one `SecretSources`

`SecretSources` is exported from both `agent-cli-kernel` and
`agent-cli-kernel/addons/diagnostics`. It declares where secret values come
from on an invocation, with three optional string arrays:

- `options`: exact option tokens whose values arrive as the next token
  (`--token val`) or after `=` (`--token=val`).
- `fileOptions`: exact option tokens whose values name a regular file (up to
  65,536 bytes) whose raw and trimmed contents are secret.
- `environment`: environment variable names whose string values are secret.

Option matching compares each `argv` token against the exact strings listed in
`options` and `fileOptions`. List every accepted spelling of a secret option,
each alias included (for example both `"--token"` and `"-t"`), or a value
passed under an unlisted spelling is not redacted. Empty values are ignored.

Pass `publicRedaction: { environment, secrets }` in `setup` to `runProcess` or
`runInProcess` to redact public output. The kernel reads option and file-option
values from the run's own `argv`. Before envelope validation and plain
rendering, every occurrence of every declared secret value (raw and
JSON-escaped forms, longest first) is replaced with `[REDACTED]` in:

- `message` (including a usage refusal's message);
- every string value and object key in `data`, at any depth;
- `result.bindings` values and `result.idempotencyKey`;
- rendered guidance: `repairAction`, `next` (command step arguments and
  instruction text) and `handoff` (`reason`, `resource.kind`, `resource.id` and
  `inspect` steps).

Numbers, booleans and `null` are left unchanged in public output, as are cause
codes, command identities and effects. Built-in navigation envelopes (`--help`,
`--version`, `--discover`, `--discover-all` and `--discover-command`) are not
redacted. Menu header lines and row labels drawn by the menu add-on are also
not redacted (row values are never drawn), so never put a declared secret in a
menu header line or row label.

Public redaction fails closed: if a declared secret file cannot be read, is not
a regular file or exceeds 65,536 bytes, or if the redacted envelope fails
validation (for example, a `[REDACTED]` run binding refused by a target
command's input rule), the kernel writes its internal fallback (exit 1) rather
than the unredacted result. Public redaction cannot find a secret you did not
declare, and it does not redact state transaction facts or scope keys.

The diagnostics add-on shares the same value redaction and `[REDACTED]` marker,
also redacts matching scalar values (numbers, booleans and `null`), and applies
LogTape's default field-name redaction. If a declared secret file cannot be
read, is not a regular file or exceeds 65,536 bytes, diagnostics fails setup
(`sinkFailure: "setup"`) and drops records rather than writing unredacted
values.

When a CLI uses both public redaction and diagnostics, construct one
`SecretSources` value and pass that same value to both
`publicRedaction: { environment, secrets }` and
`diagnosticsAddon({ cli, environment, argv, secrets })` so public output and
private logs honour the same secret declarations.

## Limits

The diagnostics add-on enforces fixed bounds so logging cannot exhaust memory,
disk space or shutdown time:

- **Per-record bounds:** each JSONL line is capped at 64,000 bytes
  (`recordBytes`); oversized lines are shortened with a retained prefix and
  counted in `truncatedRecords`. Nested values are capped at 16 levels
  (`depth`, replaced by `[truncated: depth]`), 1,000 items per array or keys
  per plain object (`entries`), and 16,000 visited nodes per traversal
  (`traversalNodes`). Cycles become `[truncated: cycle]`, and non-plain objects
  or non-finite numbers become `[unserialisable]`. LogTape field-name redaction
  is bounded at depth 17 (`redactionDepth`) and 1,000,000 properties
  (`redactionEntries`).
- **In-memory buffer:** up to 256 queued records (`bufferRecords`) and
  1,000,000 bytes (`bufferBytes`, including 64 bytes `recordOverheadBytes` per
  record). Records arriving when the buffer is full are dropped and counted in
  `droppedRecords`.
- **Per-run and folder custody:** each run is capped at 1,000,000 bytes
  (`runBytes`); reaching it sets `sinkFailure: "capacity"` and drops further
  records. The diagnostics folder is capped at 10,000,000 bytes
  (`aggregateBytes`) and 50 log files (`files`), pruning closed files older
  than 7 days (`pruneAgeMilliseconds`) or the oldest closed files during
  allocation. Allocation waits up to 200 ms (`lockWaitMilliseconds`, retrying
  every 10 ms; foreign locks become stale after 60,000 ms).
- **Flush budget:** after the domain result is frozen, diagnostics flushes and
  closes within 500 ms (`flushMilliseconds`, with a 50 ms
  `flushMarginMilliseconds` margin). Exceeding the budget sets
  `sinkFailure: "flush-timeout"` only when no earlier sink failure was recorded;
  an earlier failure such as `"capacity"` is kept.
- **Crash flush:** on a catchable crash, when the log file can be opened
  synchronously or is already open with no partial write in flight, diagnostics
  writes every held and queued record synchronously ahead of the emergency
  record, losing at most the single record whose asynchronous write was already
  in flight. Two failure cases lose more records: if another process holds the
  allocation lock at crash time, synchronous allocation fails with `"capacity"`,
  no log file is opened, and held status reports are discarded (or queued
  records remain unflushed if a handler record already arrived); if a partial
  asynchronous write is already in flight, diagnostics skips synchronous writes
  for the queued records behind it to avoid interleaving bytes, leaving those
  records unflushed.

## Loss reporting

With `--json`, the result envelope includes a `diagnostics` object whenever the
diagnostics add-on is attached:

- When `status` is `"available"`, it reports:
  - `file`: absolute path to the run's log file, or `null` if none was opened.
  - `sinkFailure`: `null`, or one of `"capacity"`, `"setup"`, `"write"`,
    `"flush-timeout"` or `"close"`.
  - `droppedRecords`: records dropped due to an invalid level, closed or
    aborted input, full buffer, full run, setup failure or pipeline loss.
  - `unflushedRecords`: admitted records still queued when frozen.
  - `truncatedRecords`: admitted records that were shortened or truncated.
  - `countsComplete`: `true` unless LogTape's redaction self-reported an
    exceeded limit or failure.
  - `closed`: `true` when the log file descriptor was cleanly closed before
    freezing (marker creation is attempted after closing, and a marker failure
    does not clear `closed`).
- When `status` is `"unavailable"`, it reports `reason` (`"status-invalid"` or
  `"status-unavailable"`) and `trusted` (the subset of fields still trusted,
  such as `file`, `sinkFailure`, `closed` and `countsComplete`).

## Plain-mode `Diagnostics:` line

Without `--json`, when the diagnostics add-on is attached, the kernel appends a
`Diagnostics:` line on stdout after the command's output:

- On a clean success with zero records (`file: null`, `sinkFailure: null`,
  `droppedRecords: 0`, `unflushedRecords: 0`, `truncatedRecords: 0` and
  `countsComplete: true`), no `Diagnostics:` line is printed; `--json` still
  carries the status.
- When a log file was opened cleanly, it prints `Diagnostics: <file>`.
- When a log file was opened and a sink failure occurred, it prints
  `Diagnostics: <file> (incomplete: <sinkFailure>)`.
- When no log file was opened and `sinkFailure` is `"capacity"`, it prints a
  capacity notice explaining that the diagnostics log folder reached its own
  limit (not the disk) or another run held its allocation lock, and advising
  the reader to wait for other runs or delete old logs and their markers in the
  diagnostics folder.
- When no log file was opened with another `sinkFailure`, it prints
  `Diagnostics: no log file (<sinkFailure>)`; with no `sinkFailure` on a
  non-success or lossy run, it prints `Diagnostics: no log file`.
- When `status` is `"unavailable"`, it prints
  `Diagnostics: unavailable (<reason>)` (plus `; log file <file>` when a
  trusted file path is known).

`--json` output never prints a `Diagnostics:` line; it carries the structured
`diagnostics` field in the JSON envelope.
