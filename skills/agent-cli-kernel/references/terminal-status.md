# Reporting terminal status

The kernel tells the terminal what a run is doing through OSC 7501 status
reports on `stderr`. It reports `working` when the handler starts, `done` or
`error` when the run ends, and `idle` when the operator interrupts the run.
A command reports more itself through `terminalStatus(context)`: a wait on
the operator, progress, or named pieces of work (status spans).

## When status reports are sent

A run sends status reports only when all of these hold: it started through
`runProcess`, its `stderr` is a terminal, `--json` is off, the command is not
a raw passthrough command, and `NO_OSC_STATUS` is unset or empty. Otherwise
every call below does nothing, so a handler never branches on it. A
`runInProcess` test sees no status report.

## The status handle

Import `terminalStatus` from `agent-cli-kernel/terminal-status` and call it
with the handler's `context`. It returns a status handle with four methods,
each of which returns nothing:

- `working({ message, progress })`: the run is working. Both fields are
  optional. `progress` is rounded and kept between 0 and 100; `NaN` leaves it
  out.
- `blocked({ kind, message })`: the run waits on the operator. `kind` is
  `"question"`, `"auth"` or `"permission"`; any other kind sends nothing.
- `span(segment)`: returns a status handle for a status span, one named piece
  of the run's work, under the current one. Each character outside
  `A-Z a-z 0-9 _ . + -` becomes `_`, and the segment is cut to 32 bytes.
  Spans nest up to 8 deep; past that, `span()` returns a handle that does
  nothing. A status span's whole id is at most 128 bytes, or its reports are
  dropped.
- `clear()`: removes this status span and every span under it. On the handle
  `terminalStatus(context)` returns, `clear()` does nothing.

A command cannot report `done`, `error` or `idle`; the kernel sends those.
When the run ends, the kernel clears each status span still open before its
final report, and after that final report every call does nothing.

## Secrets

Messages go through public redaction, like the envelope: each declared secret
becomes `[REDACTED]`. A span segment that holds a declared secret drops every
report of that span, and when public redaction is unavailable no span report
is sent at all. Never build a segment from a secret.

## The menu and diagnostics add-ons

While `context.menu.show` waits for a choice, the menu add-on reports
`blocked` with kind `"question"`, then reports `working` again with the last
message and progress the command gave. With the diagnostics add-on, status
reports the run sends are redacted and held in memory (keeping only the
newest 14 while held) until the command records its first diagnostic record,
so a run whose handler records nothing opens no log file and discards them
on a clean finish. When the command writes its first record, or when the
process crashes, the held reports are written as diagnostic records with the
event `"status-report"` ahead of that record or the emergency record, any
earlier reports evicted from the hold buffer are counted in
`droppedRecords`, and later status reports write straight to the open log.
On a catchable crash, when the log file can be opened synchronously or is
already open with no partial write in flight, the add-on writes every held and
queued record synchronously ahead of the emergency record, losing at most the
single record whose asynchronous write was already in flight. Two failure cases
lose more records: if another process holds the allocation lock at crash time,
synchronous allocation fails with `"capacity"`, no log file is opened, and held
status reports are discarded (or queued records remain unflushed if a handler
record already arrived); if a partial asynchronous write is already in flight,
the add-on skips synchronous writes for the queued records behind it to avoid
interleaving bytes, leaving those records unflushed.
