# Shared kernel modules glossary

This file holds the words of the shared kernel modules; `GLOSSARY-MAP.md` lists every glossary.

### Internal kernel names

**Rooted file**:
A path derived or given from outside under a folder root, read with
`readRootedFile` from `agent-cli-kernel/rooted-file` (implemented in
`kernel/src/shared/rooted-file.ts`). It reads regular files inside the
resolved root up to a byte limit, and refuses paths with a `..` segment
(`parent-step`), paths outside the root, symbolic links, linked folders, hard
links, non-regular files, over-limit files and post-open swaps, returning a
`RootedRefusal` whose message ends with a `Repair:` line.
_Avoid_: safe path, guard (unqualified), helper (for a rooted-file module)

**RootedFileResult**:
What `readRootedFile` returns: `{ kind: "read", bytes, facts }` for a file it
read, `{ kind: "missing" }` when the path does not exist, or a
`RootedRefusal`. Exported from `agent-cli-kernel/rooted-file`.

**Rooted write**:
A durable write of one file inside a folder root through an exclusive temporary
file, optional descriptor `fchmod` before writing bytes, file `fsync`, re-applied
`fchmod`, descriptor mode check and second `fsync` when an explicit mode or
`"keep"` applies (so the mode, including setuid and setgid, is synced before
publication), rename (or atomic `link` then temporary `unlink` when `createOnly`
is true), parent folder `fsync` (with `O_NOFOLLOW` and identity check) and
read-back comparison (bytes and expected mode), refusing parent steps, links and
escapes. Provided by
`writeRootedFile(root, path, bytes, options?)` from `agent-cli-kernel/rooted-file`
with `RootedWriteOptions` (`mode`: permission bits `0o0000` to `0o7777` or
`"keep"`, falling back to the default mode `0o666 & ~umask` when absent;
`createOnly`: refuse atomically when the target already exists). Returns
`RootedWriteResult`: `written` (facts), `missing` (absent root or parent),
`refused` (policy refusal with `reason`), `failed` (`open`, `chmod`, `write`,
`file-sync`, `rename`, `link`, or `already-exists` with `step` and `code`,
target unchanged and temporary file removed), or `unconfirmed` (`unlink-temp`,
`folder-sync` or `read-back` failure with `step`, target changed). It rechecks
the parent folder, temporary file and target after opening the temporary file
and immediately before publication; the remaining window inside `renameSync`
itself cannot be closed because Node exposes no `renameat`.

**XDG base folder**:
A user-scoped base folder for config, data, state, cache or runtime files,
resolved with `xdgBaseFolder` from `agent-cli-kernel/xdg-base` (implemented in
`kernel/src/shared/xdg-base.ts`).

**Process result reading**:
The verdict `readProcessResult` gives on one real `--json` run: a valid
envelope of the contract, or the first reason it is not (`not-one-json-value`,
`stderr-not-empty`, `contract-refused` or `exit-disagrees`). Exported with
`ProcessResultReading` from `agent-cli-kernel/testing` (implemented in
`kernel/src/shared/testing.ts`).

**Recorded run**:
What `runProcessRecorded` returns for one process-path run without touching
process globals: `{ exitCode, stdout, stderr }`, matching what
`readProcessResult` reads. Exported as `RecordedRun` with `runProcessRecorded`
from `agent-cli-kernel/testing` (implemented in `kernel/src/kernel/lifecycle.ts`
and `kernel/src/kernel/recorded-host.ts`, re-exported from
`kernel/src/shared/testing.ts`).

**Linux broker hardening**:
The single-threaded Linux startup step `hardenLinuxBrokerProcess` from
`agent-cli-kernel/linux-broker` (implemented in
`kernel/src/shared/linux-broker-process.ts`). It refuses non-Linux hosts,
refuses root real or effective UID, GID, or supplementary group `0`, clears
`PR_SET_DUMPABLE`, clears ambient and inheritable capabilities, verifies
`/proc/self/status` `CapAmb` and `CapInh` are zero, and returns a
`LinuxBrokerHardeningResult`.

**Linux broker socket**:
The `SO_PEERCRED`-authenticated Unix-socket IPC pair
`startLinuxBrokerSocketServer` and `connectLinuxBrokerSocket` from
`agent-cli-kernel/linux-broker` (implemented in
`kernel/src/shared/linux-broker-socket.ts` over
`kernel/src/shared/linux-broker-ffi.ts`). Both sides verify peer credentials
against required non-empty positive UID lists, exchange 5-byte length-prefixed
frames with `drain` backpressure, and enforce connection, queue, pending,
idle, connect, request, and shutdown bounds.

**File lock**:
A non-blocking, close-on-exec, exclusive file lock on a local disk, held and
checked through `takeFileLock(path)` and `checkFileLock(path)` from
`agent-cli-kernel/file-lock` (implemented in `kernel/src/shared/file-lock.ts`
and exported through `kernel/src/shared/file-lock-entry.ts`). Resolves a
relative path once at the call, uses `O_EXLOCK` and `F_GETLK` on macOS and
`F_OFD_SETLK` and `F_OFD_GETLK` on Linux, stamps the file with its own inode
number, and refuses links, non-plain files, wrong owners, wrong modes,
non-private folders, replaced files, and unreadable, unknown, network, FUSE, or
shared disks before creating any file. Checks read the mark, query the holder,
and confirm the path still names the opened file before answering `free`, so
with no holder a file deleted or replaced during the check answers `unusable`
with `replaced`; `held` describes the opened file only. After a kill the lock
can still read `held` for a moment. The folders above the private folder are not
checked. Only the folder's disk is read, so one shared file mounted into a local
folder is not spotted; Intel macOS, musl Linux, and
real network disks are untested. Returns `TakeFileLockResult` (with
`HeldFileLock` carrying `stillHeld()` and `release()`), `CheckFileLockResult`,
and `FileLockCause`.
