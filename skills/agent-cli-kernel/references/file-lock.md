# File lock

Use `takeFileLock(path)` and `checkFileLock(path)` from
`agent-cli-kernel/file-lock` when a command or program needs a non-blocking,
close-on-exec, exclusive file lock on a local disk without a state transaction.
There is no waiting, expiry, shared mode, or holder process number.

## Taking and releasing a lock

`takeFileLock(path)` returns a `TakeFileLockResult`:

- `{ status: "taken", lock }`: `lock` is a `HeldFileLock` with
  `lock.stillHeld()` and `lock.release()`. Call `lock.stillHeld()` just before
  a step that cannot be undone to confirm the path still names the locked file.
  Call `lock.release()` when done; calling it twice is safe, and the operating
  system also releases the lock if the process exits or is killed.
- `{ status: "held" }`: another open file description already holds the lock
  (including a second take in the same process).
- `{ status: "unusable", cause, detail? }`: `cause` is `"link"`,
  `"not-a-plain-file"`, `"wrong-owner"`, `"wrong-mode"`,
  `"folder-not-private"`, `"replaced"`, or `"cannot-open"`.
- `{ status: "unsupported", detail }`: the host platform, system library, or
  disk is not supported.

## Checking a lock

`checkFileLock(path)` asks the operating system whether a lock is held without
creating the file, changing its bytes, or taking a lock. It returns a
`CheckFileLockResult`:

- `{ status: "held" }`: the opened file had a holder when asked. The check does
  not then confirm that the file is still at `path`.
- `{ status: "free" }`: the file exists, carries its own inode mark, has no
  holder, and still sits at `path`.
- `{ status: "missing" }`: no file exists at `path`.
- `{ status: "unusable", cause, detail? }`: same seven causes as
  `takeFileLock`. With no holder, an empty file, or one deleted or replaced
  during the check, answers `unusable` with `cause: "replaced"`; the next
  `takeFileLock` repairs an empty file.
- `{ status: "unsupported", detail }`: unsupported platform, library, or disk.

## Limits

- Relative paths are resolved once at the `takeFileLock` or `checkFileLock`
  call, so `stillHeld()` keeps checking the original path even if the process
  later changes its working folder.
- The private folder (`0700`, owned by the current user) is the protection. If
  someone deletes the file or swaps in an empty one, a second program can take
  the new file while the first still runs; the first sees this only when it
  asks `stillHeld()`.
- Keep the private folder where no other user can rename or replace it. The
  folders above it are not checked.
- Ask `stillHeld()` just before a step that cannot be undone.
- After a kill, the lock can still read `held` for a moment until the operating
  system finishes closing the dead process's descriptors.
- A holder killed between creating and marking a new file leaves it empty;
  `checkFileLock` answers `unusable` with `cause: "replaced"` until the next
  `takeFileLock` repairs it.
- Local disks only. Unreadable, unknown, network, FUSE, and shared disks answer
  `unsupported` before any file is created and before any answer of `free`,
  `held`, or `missing`. Only the folder's disk is read, so one shared file
  mounted into a local folder is not spotted.
- Intel macOS, musl Linux, and real network disks are untested.
- Never share the file with the state add-on's coordination lock. On Linux,
  `file-lock` uses open file description locks (`F_OFD_SETLK` / `F_OFD_GETLK`),
  which do not see the state add-on's `flock` locks.
