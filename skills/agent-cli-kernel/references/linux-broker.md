# Linux broker primitives

Import from `agent-cli-kernel/linux-broker`. Kernel lint keeps raw `bun:ffi`,
`Bun.listen`, and `Bun.connect` banned in consumer source files, so a Linux
privilege-separated broker imports these two primitives instead.

## Process hardening

Call `hardenLinuxBrokerProcess(): LinuxBrokerHardeningResult` once during
single-threaded broker startup before spawning worker threads or opening a
listening socket.

`hardenLinuxBrokerProcess` checks and enforces:

- Linux host (`unsupported-platform` off Linux).
- Non-zero real and effective UID (`root-uid`), non-zero real and effective
  GID (`root-gid`), and no supplementary group `0` in `process.getgroups()`
  (`root-group`).
- `prctl(PR_SET_DUMPABLE, 0)` verified with `PR_GET_DUMPABLE === 0`
  (`dumpable-failed`).
- `prctl(PR_CAP_AMBIENT, PR_CAP_AMBIENT_CLEAR_ALL)` (`ambient-clear-failed`).
- `capget` and `capset` (version `0x20080522`) clearing inheritable
  capabilities (`capget-failed`, `capset-failed`).
- `/proc/self/status` `CapAmb` and `CapInh` parsed as hex and verified equal
  to `0n` (`proc-status-unreadable`, `capabilities-unverified`).

On success it returns `{ kind: "hardened", uid, gid, dumpable: 0, capAmbient: 0n, capInheritable: 0n }`.
On refusal it returns `{ kind: "refused", code, message }`.

## Peer-authenticated Unix-socket IPC

Use `startLinuxBrokerSocketServer(options: LinuxBrokerSocketServerOptions): Promise<LinuxBrokerSocketServer>`
and `connectLinuxBrokerSocket(options: LinuxBrokerSocketClientOptions): Promise<LinuxBrokerSocketClient>`.

Both sides load `libc.so.6` lazily on Linux only, pass a cached
`getsockopt(-1, SOL_SOCKET, SO_PEERCRED)` `EBADF` startup self-probe, check
that the socket file descriptor is a non-negative integer, and verify
`SO_PEERCRED` (`pid`, `uid`, `gid`) before handling or sending any frame.

### Required options and bounds

- `socketPath`: absolute path without NUL bytes, at most `107` UTF-8 bytes
  (`linuxBrokerMaxSocketPathBytes`). The server refuses existing non-sockets
  (including symbolic links and regular files), refuses live sockets
  (`EADDRINUSE`), and unlinks an existing socket only after a confirmed
  `ECONNREFUSED` probe.
- `allowedPeerUids` (server) and `allowedServerUids` (client): required
  non-empty tuples `readonly [number, ...number[]]` of positive integers in
  `1..2147483647`. Unlisted peers are closed before `onRequest` runs, and
  unlisted servers reject `connectLinuxBrokerSocket`.
- `socketMode` (server, default `0o600`): integer with owner read/write bits
  (`(mode & 0o600) === 0o600` and `mode <= 0o777`).
- Framing: 5-byte header `[version: u8 = 1][length: u32be][payload]`
  (`linuxBrokerFrameVersion`, `linuxBrokerFrameHeaderBytes`,
  `encodeLinuxBrokerFrame`). `maxFrameBytes` defaults to `65536` (`1..16777216`)
  and is checked at the 5-byte header before buffering payload bytes.
- Concurrency and queues: `maxConnections` (default `16`, `1..1024`),
  `maxQueuedRequestsPerConnection` (default `16`, `1..1024`; overflow
  terminates the socket with zero extra `onRequest` calls), and
  `maxPendingRequests` (default `16`, `1..1024`; overflow rejects
  synchronously). Partial writes flush via `drain` backpressure.
- Timeouts: `idleTimeoutMilliseconds` (default `10000`, active only between
  idle frames), `connectTimeoutMilliseconds` (default `5000`),
  `requestTimeoutMilliseconds` (default `30000`; expiry closes the socket and
  rejects every queued waiter so late replies never misroute), and
  `shutdownTimeoutMilliseconds` (default `2000`, `0..2147483647`).
- `server.close()` is idempotent: it stops new accepts, drains active
  connections up to `shutdownTimeoutMilliseconds`, terminates remaining
  sockets, stops the listener, and unlinks `socketPath`.
