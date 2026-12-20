# Rooted files

Use `readRootedFile(root, path, limitBytes)` and
`writeRootedFile(root, path, bytes, options?)` from
`agent-cli-kernel/rooted-file` instead of `node:fs` when reading or writing a
single file inside a folder root from an externally derived or user-given path
(checked in review, not `kernelLint`). The kernel has no rooted delete.

## Reading a rooted file

- `readRootedFile(root, path, limitBytes)` returns a `RootedFileResult`:
  - `{ kind: "read", bytes, facts }`: `bytes` is a `Uint8Array`; `facts`
    holds `dev`, `ino`, `uid`, `gid`, `mode`, `size` and `mtimeMs`. Decode
    with `new TextDecoder("utf-8", { fatal: true }).decode(result.bytes)`
    when invalid UTF-8 must be refused.
  - `{ kind: "missing" }`: the root, a parent folder or the file is absent.
  - `{ kind: "refused", path, reason, message }`: `reason` is
    `"parent-step"`, `"outside-root"`, `"symbolic-link"`, `"linked-folder"`,
    `"hard-link"`, `"not-regular"` or `"over-limit"`; `message` ends with a
    `Repair:` line.
- `readRootedFile` opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, checks
  for post-open swaps, and throws `RangeError` if `limitBytes` is not a
  non-negative safe integer.
- Walking a folder: resolve the root with `realpath`, `readdir`, `lstat`
  every entry, recurse only into real folders (`isDirectory()` and not
  `isSymbolicLink()`), refuse symlinks, FIFOs, sockets and devices, and read
  regular files with `readRootedFile`.

## Writing a rooted file

`writeRootedFile(root, path, bytes, options?)` writes one file durably inside
a root (exclusive temporary file, file `fsync`, atomic publication, parent
folder `fsync`, and read-back verification), refusing what `readRootedFile`
refuses.

### Options (`RootedWriteOptions`)

With no `options`, `writeRootedFile` replaces any existing target using the
process's default mode (`0o666 & ~umask`). Passing an invalid `options` value
throws `RangeError` (for an invalid `mode`) or `TypeError` (for a non-object
`options` or non-boolean `createOnly`) before any file is written.

- `mode`: either a permission-bit integer from `0o0000` to `0o7777` or
  `"keep"`.
  - An explicit mode is applied to the temporary file's descriptor with
    `fchmod` before any bytes are written, so the process umask cannot widen
    or narrow it, and read-back verifies the published mode matches.
  - `"keep"` copies the existing target's permission bits from the pre-write
    `lstat` and verifies them on read-back; when no target exists it falls
    back to the default mode (`0o666 & ~umask`).
  - When an explicit mode or `"keep"` (with an existing target) applies,
    `writeRootedFile` re-applies `fchmod` after the file `fsync`, checks the
    descriptor's mode, and runs a second `fsync` so the mode, including setuid
    and setgid, is synced before publication.
- `createOnly`: when `true`, publishes atomically with `link` followed by
  `unlink` of the temporary file rather than `rename`. If the target already
  exists at publish time (including under a race), `writeRootedFile` removes
  the temporary file, leaves the existing target's bytes and mode untouched,
  and returns `failed` with `step: "already-exists"` and `code: "EEXIST"`. A
  filesystem that refuses hard links (`EPERM`, `ENOTSUP`) returns `failed`
  with `step: "link"` and its `code`, never falling back to `rename`.

### Results (`RootedWriteResult`)

- `{ kind: "written", facts }`: the file was published, synced, and confirmed
  on read-back (bytes and expected mode).
- `{ kind: "missing" }`: the root or a parent folder is absent. Nothing was
  written.
- `{ kind: "refused", path, reason, message }`: policy refusal (`parent-step`,
  `outside-root`, `symbolic-link`, `linked-folder`, `hard-link`, or
  `not-regular`). Nothing was published.
- `{ kind: "failed", path, step, code, message }`: failed before publication
  with target unchanged and temporary file removed. `step` is `"open"`,
  `"chmod"`, `"write"`, `"file-sync"`, `"rename"`, `"link"`, or
  `"already-exists"` (with `code: "EEXIST"` for `createOnly`).
- `{ kind: "unconfirmed", path, step, code?, message }`: target was published,
  but a post-publication check failed. `step` is `"unlink-temp"` (temporary
  file could not be removed after `link`), `"folder-sync"` (parent folder
  could not be synced), or `"read-back"` (bytes or expected mode did not
  match).
