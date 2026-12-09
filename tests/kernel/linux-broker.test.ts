import { describe, expect, test } from "bun:test";
import { existsSync, lstatSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  connectLinuxBrokerSocket,
  encodeLinuxBrokerFrame,
  hardenLinuxBrokerProcess,
  linuxBrokerDefaultMaxConnections,
  linuxBrokerDefaultMaxFrameBytes,
  linuxBrokerDefaultSocketMode,
  linuxBrokerFrameHeaderBytes,
  linuxBrokerFrameVersion,
  linuxBrokerMaxSocketPathBytes,
  startLinuxBrokerSocketServer,
  type LinuxBrokerPeer,
} from "../../kernel/src/shared/linux-broker-entry.ts";
import {
  checkedLinuxBrokerFfi,
  linuxBrokerCapabilityVersion3,
  linuxBrokerPrCapAmbient,
  linuxBrokerPrCapAmbientClearAll,
  linuxBrokerPrGetDumpable,
  linuxBrokerPrSetDumpable,
  loadLinuxBrokerFfi,
  type LinuxBrokerRawCalls,
} from "../../kernel/src/shared/linux-broker-ffi.ts";
import { hardenLinuxBrokerProcess as hardenWithSeam } from "../../kernel/src/shared/linux-broker-process.ts";
import {
  connectLinuxBrokerSocket as connectWithSeam,
  createFrameDecoder,
  startLinuxBrokerSocketServer as startServerWithSeam,
  type BrokerRawSocket,
  type BrokerRawSocketHandlers,
  type DecodedFrameResult,
  type FrameDecoder,
} from "../../kernel/src/shared/linux-broker-socket.ts";
import { ownedFolders } from "../support/fixture-files.ts";
import { spawnBounded } from "./kernel-repair/swarm-process.ts";

const folder = ownedFolders();
const entryUrl = new URL(
  "../../kernel/src/shared/linux-broker-entry.ts",
  import.meta.url,
).href;
const encode = (text: string) => new TextEncoder().encode(text);
const decode = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const currentUid = process.getuid?.() ?? 1000;
const currentGid = process.getgid?.() ?? 1000;
const isLinux = process.platform === "linux";

function linuxTest(title: string, body: () => Promise<void> | void): void {
  if (isLinux) test(title, body);
}

function makeFakeFfiSeam(peerUid = 1000) {
  return () => ({
    ok: true as const,
    ffi: {
      peerCred: () => ({
        kind: "ok" as const,
        pid: 222,
        uid: peerUid,
        gid: peerUid,
      }),
      prctl: () => ({ kind: "ok" as const, value: 0 }),
      capget: () => ({ kind: "ok" as const, value: 0 }),
      capset: () => ({ kind: "ok" as const, value: 0 }),
    },
  });
}

function deferred<T>() {
  let resolve!: (value: T | PromiseLike<T>) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

async function expectRejection(
  work: Promise<unknown>,
  pattern: RegExp,
): Promise<void> {
  try {
    await work;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : String(error);
    expect(message).toMatch(pattern);
    return;
  }
  throw new Error(`Expected rejection matching ${String(pattern)}.`);
}

function makeStatefulHardeningSeam(overrides?: {
  readonly platform?: string;
  readonly uid?: number;
  readonly euid?: number;
  readonly gid?: number;
  readonly egid?: number;
  readonly groups?: readonly number[];
  readonly failSetDumpable?: boolean;
  readonly failGetDumpable?: boolean;
  readonly failAmbientClear?: boolean;
  readonly failCapget?: boolean;
  readonly failCapset?: boolean;
  readonly throwProcStatus?: boolean;
  readonly statusOverride?: string;
  readonly ignoreCapClear?: boolean;
}) {
  let dumpable = 1;
  let capAmbient = 0x10n;
  let capInheritable = 0x20n;
  const calls: string[] = [];

  const seam = {
    platform: overrides?.platform ?? "linux",
    getuid: () => overrides?.uid ?? 1000,
    geteuid: () => overrides?.euid ?? 1000,
    getgid: () => overrides?.gid ?? 1000,
    getegid: () => overrides?.egid ?? 1000,
    getgroups: () => overrides?.groups ?? [1000],
    loadFfi: () => ({
      ok: true as const,
      ffi: {
        peerCred: () => ({
          kind: "ok" as const,
          pid: 123,
          uid: 1000,
          gid: 1000,
        }),
        prctl(option: number, arg2: bigint, arg3 = 0n, arg4 = 0n, arg5 = 0n) {
          calls.push(`prctl:${option}:${arg2}:${arg3}:${arg4}:${arg5}`);
          if (option === linuxBrokerPrSetDumpable) {
            if (overrides?.failSetDumpable)
              return { kind: "failed" as const, errno: 1 };
            dumpable = Number(arg2);
            return { kind: "ok" as const, value: 0 };
          }
          if (option === linuxBrokerPrGetDumpable)
            return {
              kind: "ok" as const,
              value: overrides?.failGetDumpable ? 1 : dumpable,
            };
          const isClearAmbient =
            option === linuxBrokerPrCapAmbient &&
            arg2 === linuxBrokerPrCapAmbientClearAll &&
            arg3 === 0n &&
            arg4 === 0n &&
            arg5 === 0n;
          if (!isClearAmbient || overrides?.failAmbientClear)
            return { kind: "failed" as const, errno: 22 };
          if (!overrides?.ignoreCapClear) capAmbient = 0n;
          return { kind: "ok" as const, value: 0 };
        },
        capget(header: Uint32Array, data: Uint32Array) {
          calls.push(`capget:${header[0]}`);
          if (
            overrides?.failCapget ||
            header[0] !== linuxBrokerCapabilityVersion3
          )
            return { kind: "failed" as const, errno: 22 };
          data[0] = 0;
          data[1] = 0;
          data[2] = Number(capInheritable & 0xffffffffn);
          data[3] = 0;
          data[4] = 0;
          data[5] = Number(capInheritable >> 32n);
          return { kind: "ok" as const, value: 0 };
        },
        capset(header: Uint32Array, data: Uint32Array) {
          calls.push(`capset:${header[0]}:${data[2]}:${data[5]}`);
          if (
            overrides?.failCapset ||
            header[0] !== linuxBrokerCapabilityVersion3
          )
            return { kind: "failed" as const, errno: 1 };
          if (!overrides?.ignoreCapClear && data[2] === 0 && data[5] === 0)
            capInheritable = 0n;
          return { kind: "ok" as const, value: 0 };
        },
      },
    }),
    readProcSelfStatus() {
      if (overrides?.throwProcStatus) throw new Error("EACCES");
      if (overrides?.statusOverride !== undefined)
        return overrides.statusOverride;
      return [
        "Name:\tbun",
        `CapInh:\t${capInheritable.toString(16).padStart(16, "0")}`,
        "CapPrm:\t0000000000000000",
        "CapEff:\t0000000000000000",
        `CapAmb:\t${capAmbient.toString(16).padStart(16, "0")}`,
      ].join("\n");
    },
  };

  return { seam, calls };
}

describe("hardenLinuxBrokerProcess and FFI startup self-probe", () => {
  linuxTest(
    "real Linux child process hardens cleanly via public entry and verifies zero capabilities",
    async () => {
      const script = [
        `import { hardenLinuxBrokerProcess } from ${JSON.stringify(entryUrl)};`,
        "const result = hardenLinuxBrokerProcess();",
        "console.log(JSON.stringify(result.kind === 'hardened' ? { ...result, capAmbient: result.capAmbient.toString(16), capInheritable: result.capInheritable.toString(16) } : result));",
      ].join("\n");
      const ran = await spawnBounded([process.execPath, "-e", script]);
      expect(ran.stderr).toBe("");
      expect(ran.exit).toBe(0);
      expect(JSON.parse(ran.stdout)).toEqual({
        kind: "hardened",
        uid: currentUid,
        gid: currentGid,
        dumpable: 0,
        capAmbient: "0",
        capInheritable: "0",
      });
    },
  );

  test("stateful seam clears non-zero CapAmb, CapInh, and dumpable only when syscalls execute", () => {
    const { seam, calls } = makeStatefulHardeningSeam();
    expect(hardenWithSeam(seam)).toEqual({
      kind: "hardened",
      uid: 1000,
      gid: 1000,
      dumpable: 0,
      capAmbient: 0n,
      capInheritable: 0n,
    });
    expect(calls).toEqual([
      `prctl:${linuxBrokerPrSetDumpable}:0:0:0:0`,
      `prctl:${linuxBrokerPrGetDumpable}:0:0:0:0`,
      `prctl:${linuxBrokerPrCapAmbient}:${linuxBrokerPrCapAmbientClearAll}:0:0:0`,
      `capget:${linuxBrokerCapabilityVersion3}`,
      `capset:${linuxBrokerCapabilityVersion3}:0:0`,
    ]);
  });

  test("refuses non-Linux platform and never loads libc off Linux", () => {
    const { seam } = makeStatefulHardeningSeam({ platform: "darwin" });
    expect(hardenWithSeam(seam)).toEqual({
      kind: "refused",
      code: "unsupported-platform",
      message: "Linux broker hardening requires Linux.",
    });
    expect(loadLinuxBrokerFfi("darwin")).toEqual({
      ok: false,
      step: "Linux broker FFI requires Linux.",
    });
  });

  test("refuses root UID, root EUID, root GID, root EGID, and supplementary group 0", () => {
    expect(
      hardenWithSeam(makeStatefulHardeningSeam({ uid: 0 }).seam).kind,
    ).toBe("refused");
    expect(
      hardenWithSeam(makeStatefulHardeningSeam({ uid: 0 }).seam),
    ).toMatchObject({ kind: "refused", code: "root-uid" });
    expect(
      hardenWithSeam(makeStatefulHardeningSeam({ euid: 0 }).seam),
    ).toMatchObject({ kind: "refused", code: "root-uid" });
    expect(
      hardenWithSeam(makeStatefulHardeningSeam({ gid: 0 }).seam),
    ).toMatchObject({ kind: "refused", code: "root-gid" });
    expect(
      hardenWithSeam(makeStatefulHardeningSeam({ egid: 0 }).seam),
    ).toMatchObject({ kind: "refused", code: "root-gid" });
    expect(
      hardenWithSeam(makeStatefulHardeningSeam({ groups: [1000, 0] }).seam),
    ).toMatchObject({ kind: "refused", code: "root-group" });
  });

  test("refuses every syscall failure, unreadable /proc/self/status, and unverified capabilities", () => {
    expect(
      hardenWithSeam(makeStatefulHardeningSeam({ failSetDumpable: true }).seam),
    ).toMatchObject({ kind: "refused", code: "dumpable-failed" });
    expect(
      hardenWithSeam(makeStatefulHardeningSeam({ failGetDumpable: true }).seam),
    ).toMatchObject({ kind: "refused", code: "dumpable-failed" });
    expect(
      hardenWithSeam(
        makeStatefulHardeningSeam({ failAmbientClear: true }).seam,
      ),
    ).toMatchObject({ kind: "refused", code: "ambient-clear-failed" });
    expect(
      hardenWithSeam(makeStatefulHardeningSeam({ failCapget: true }).seam),
    ).toMatchObject({ kind: "refused", code: "capget-failed" });
    expect(
      hardenWithSeam(makeStatefulHardeningSeam({ failCapset: true }).seam),
    ).toMatchObject({ kind: "refused", code: "capset-failed" });
    expect(
      hardenWithSeam(makeStatefulHardeningSeam({ throwProcStatus: true }).seam),
    ).toMatchObject({ kind: "refused", code: "proc-status-unreadable" });
    expect(
      hardenWithSeam(
        makeStatefulHardeningSeam({ statusOverride: "Name:\tbun\n" }).seam,
      ),
    ).toMatchObject({ kind: "refused", code: "proc-status-unreadable" });
    expect(
      hardenWithSeam(makeStatefulHardeningSeam({ ignoreCapClear: true }).seam),
    ).toMatchObject({ kind: "refused", code: "capabilities-unverified" });
    expect(
      hardenWithSeam(
        makeStatefulHardeningSeam({
          statusOverride: [
            "Name:\tbun",
            "CapInh:\t0000000000000020",
            "CapAmb:\t0000000000000000",
          ].join("\n"),
        }).seam,
      ),
    ).toMatchObject({ kind: "refused", code: "capabilities-unverified" });
  });

  test("EBADF startup self-probe rejects unexpected return or wrong errno", () => {
    const baseCalls: Pick<LinuxBrokerRawCalls, "prctl" | "capget" | "capset"> =
      {
        prctl: () => 0,
        capget: () => 0,
        capset: () => 0,
      };
    const zeroReturn = checkedLinuxBrokerFfi({
      ...baseCalls,
      getsockopt: () => 0,
      errno: () => 9,
    });
    expect(zeroReturn.ok).toBe(false);
    const wrongErrno = checkedLinuxBrokerFfi({
      ...baseCalls,
      getsockopt: () => -1,
      errno: () => 22,
    });
    expect(wrongErrno.ok).toBe(false);
    const valid = checkedLinuxBrokerFfi({
      ...baseCalls,
      getsockopt: (fd) => (fd === -1 ? -1 : 0),
      errno: () => 9,
    });
    expect(valid.ok).toBe(true);
    if (valid.ok) {
      expect(valid.ffi.peerCred(-1)).toMatchObject({ kind: "failed" });
    }
  });
});

describe("Linux broker Unix-socket SO_PEERCRED auth, framing, and bounds", () => {
  if (!isLinux) {
    test(`Linux broker live syscall and socket tests UNPROVED on ${process.platform}: fail-closed public refusals only`, async () => {
      const dir = folder("linux-broker-unproved-");
      const socketPath = join(dir, "broker.sock");
      expect(hardenLinuxBrokerProcess()).toEqual({
        kind: "refused",
        code: "unsupported-platform",
        message: "Linux broker hardening requires Linux.",
      });
      await expectRejection(
        startLinuxBrokerSocketServer({
          socketPath,
          allowedPeerUids: [1000],
          onRequest: (p) => p,
        }),
        /requires Linux/,
      );
      await expectRejection(
        connectLinuxBrokerSocket({
          socketPath,
          allowedServerUids: [1000],
        }),
        /requires Linux/,
      );
    });
  }

  linuxTest(
    "cross-process SO_PEERCRED verifies distinct child and parent PIDs on both server and client",
    async () => {
      const dir = folder("linux-broker-xproc-");
      const socketPath = join(dir, "broker.sock");
      const observedPeers: LinuxBrokerPeer[] = [];
      const server = await startLinuxBrokerSocketServer({
        socketPath,
        allowedPeerUids: [currentUid],
        onRequest(payload, peer) {
          observedPeers.push(peer);
          return encode(`echo:${decode(payload)}`);
        },
      });
      try {
        expect(lstatSync(socketPath).mode & 0o777).toBe(
          linuxBrokerDefaultSocketMode,
        );
        const clientScript = [
          `import { connectLinuxBrokerSocket } from ${JSON.stringify(entryUrl)};`,
          `const client = await connectLinuxBrokerSocket({ socketPath: ${JSON.stringify(socketPath)}, allowedServerUids: [${currentUid}] });`,
          "const reply = await client.request(new TextEncoder().encode('hello'));",
          "client.close();",
          "console.log(JSON.stringify({ childPid: process.pid, serverPeer: client.serverPeer, reply: new TextDecoder().decode(reply) }));",
        ].join("\n");
        const ran = await spawnBounded([process.execPath, "-e", clientScript]);
        expect(ran.stderr).toBe("");
        expect(ran.exit).toBe(0);
        const rawOutput: unknown = JSON.parse(ran.stdout);
        expect(typeof rawOutput === "object" && rawOutput !== null).toBe(true);
        const childPid: unknown =
          typeof rawOutput === "object" && rawOutput !== null
            ? Reflect.get(rawOutput, "childPid")
            : undefined;
        expect(typeof childPid).toBe("number");
        expect(childPid).not.toBe(process.pid);
        expect(rawOutput).toEqual({
          childPid,
          serverPeer: {
            pid: process.pid,
            uid: currentUid,
            gid: currentGid,
          },
          reply: "echo:hello",
        });
        expect(observedPeers).toEqual([
          {
            pid: typeof childPid === "number" ? childPid : -1,
            uid: currentUid,
            gid: currentGid,
          },
        ]);
      } finally {
        await server.close();
      }
      expect(existsSync(socketPath)).toBe(false);
    },
  );

  linuxTest(
    "allowedPeerUids mismatch closes peer before onRequest and allowedServerUids mismatch rejects connect",
    async () => {
      const dir = folder("linux-broker-uid-");
      const socketPath = join(dir, "broker.sock");
      let requestCount = 0;
      const server = await startLinuxBrokerSocketServer({
        socketPath,
        allowedPeerUids: [currentUid + 1],
        onRequest(payload) {
          requestCount += 1;
          return payload;
        },
      });
      try {
        const client = await connectLinuxBrokerSocket({
          socketPath,
          allowedServerUids: [currentUid],
        });
        await expectRejection(
          client.request(encode("blocked")),
          /Linux broker socket/,
        );
        client.close();
        expect(requestCount).toBe(0);
      } finally {
        await server.close();
      }

      const permissiveServer = await startLinuxBrokerSocketServer({
        socketPath,
        allowedPeerUids: [currentUid],
        onRequest(payload) {
          requestCount += 1;
          return payload;
        },
      });
      try {
        await expectRejection(
          connectLinuxBrokerSocket({
            socketPath,
            allowedServerUids: [currentUid + 1],
          }),
          /allowedServerUids/,
        );
        expect(requestCount).toBe(0);
      } finally {
        await permissiveServer.close();
      }
    },
  );

  linuxTest(
    "refuses missing, empty, zero, negative, float, and oversized UID lists and invalid socket paths",
    async () => {
      const dir = folder("linux-broker-validate-");
      const validPath = join(dir, "valid.sock");
      const invalidUidLists: readonly unknown[] = [
        undefined,
        [],
        [0],
        [-1],
        [1.5],
        [2_147_483_648],
        ["1000"],
      ];
      for (const badUids of invalidUidLists) {
        await expectRejection(
          Promise.resolve().then((): unknown => {
            const result: unknown = Reflect.apply(
              startLinuxBrokerSocketServer,
              undefined,
              [
                {
                  socketPath: validPath,
                  allowedPeerUids: badUids,
                  onRequest: (p: Uint8Array) => p,
                },
              ],
            );
            return result;
          }),
          /allowedPeerUids/,
        );
        await expectRejection(
          Promise.resolve().then((): unknown => {
            const result: unknown = Reflect.apply(
              connectLinuxBrokerSocket,
              undefined,
              [
                {
                  socketPath: validPath,
                  allowedServerUids: badUids,
                },
              ],
            );
            return result;
          }),
          /allowedServerUids/,
        );
      }

      const tooLongPath = `/${"a".repeat(linuxBrokerMaxSocketPathBytes)}`;
      for (const badPath of [
        "",
        "relative.sock",
        "/tmp/bad\0.sock",
        tooLongPath,
      ]) {
        await expectRejection(
          startLinuxBrokerSocketServer({
            socketPath: badPath,
            allowedPeerUids: [currentUid],
            onRequest: (p) => p,
          }),
          /socketPath/,
        );
      }

      for (const badMode of [0o400, 0o200, 0o1000, -1]) {
        await expectRejection(
          startLinuxBrokerSocketServer({
            socketPath: validPath,
            allowedPeerUids: [currentUid],
            socketMode: badMode,
            onRequest: (p) => p,
          }),
          /socketMode/,
        );
      }
    },
  );

  linuxTest(
    "refuses existing regular file, symlink, and live socket; recovers confirmed ECONNREFUSED stale socket",
    async () => {
      const dir = folder("linux-broker-stale-");
      const regularFile = join(dir, "regular.sock");
      writeFileSync(regularFile, "not a socket");
      await expectRejection(
        startLinuxBrokerSocketServer({
          socketPath: regularFile,
          allowedPeerUids: [currentUid],
          onRequest: (p) => p,
        }),
        /EADDRINUSE/,
      );
      expect(existsSync(regularFile)).toBe(true);

      const symlinkPath = join(dir, "link.sock");
      symlinkSync(regularFile, symlinkPath);
      await expectRejection(
        startLinuxBrokerSocketServer({
          socketPath: symlinkPath,
          allowedPeerUids: [currentUid],
          onRequest: (p) => p,
        }),
        /EADDRINUSE/,
      );
      expect(lstatSync(symlinkPath).isSymbolicLink()).toBe(true);

      const livePath = join(dir, "live.sock");
      const liveServer = await startLinuxBrokerSocketServer({
        socketPath: livePath,
        allowedPeerUids: [currentUid],
        onRequest: (p) => p,
      });
      try {
        await expectRejection(
          startLinuxBrokerSocketServer({
            socketPath: livePath,
            allowedPeerUids: [currentUid],
            onRequest: (p) => p,
          }),
          /EADDRINUSE/,
        );
      } finally {
        await liveServer.close();
      }

      const stalePath = join(dir, "stale.sock");
      const killScript = [
        `import { startLinuxBrokerSocketServer } from ${JSON.stringify(entryUrl)};`,
        `await startLinuxBrokerSocketServer({ socketPath: ${JSON.stringify(stalePath)}, allowedPeerUids: [${currentUid}], onRequest: (p) => p });`,
        "process.kill(process.pid, 'SIGKILL');",
      ].join("\n");
      const killed = await spawnBounded([process.execPath, "-e", killScript]);
      expect(killed.signal).toBe("SIGKILL");
      expect(lstatSync(stalePath).isSocket()).toBe(true);

      const recovered = await startLinuxBrokerSocketServer({
        socketPath: stalePath,
        allowedPeerUids: [currentUid],
        onRequest: (p) => p,
      });
      try {
        const client = await connectLinuxBrokerSocket({
          socketPath: stalePath,
          allowedServerUids: [currentUid],
        });
        expect(decode(await client.request(encode("recovered")))).toBe(
          "recovered",
        );
        client.close();
      } finally {
        await recovered.close();
      }
    },
  );

  linuxTest(
    "handles 256 KiB drain round-trip and partial write() backpressure via internal seam",
    async () => {
      const dir = folder("linux-broker-drain-");
      const socketPath = join(dir, "broker.sock");
      const maxFrameBytes = 512 * 1024;
      const server = await startLinuxBrokerSocketServer({
        socketPath,
        allowedPeerUids: [currentUid],
        maxFrameBytes,
        onRequest(payload) {
          return payload;
        },
      });
      try {
        const client = await connectLinuxBrokerSocket({
          socketPath,
          allowedServerUids: [currentUid],
          maxFrameBytes,
        });
        const big = new Uint8Array(256 * 1024);
        for (let i = 0; i < big.length; i += 1) big[i] = i & 0xff;
        const reply = await client.request(big);
        expect(reply.byteLength).toBe(big.byteLength);
        expect(reply[0]).toBe(big[0]);
        expect(reply[big.length - 1]).toBe(big[big.length - 1]);
        client.close();
      } finally {
        await server.close();
      }

      const writtenChunks: Uint8Array[] = [];
      let clientHandlers: BrokerRawSocketHandlers | undefined;
      let fakeSocket: BrokerRawSocket | undefined;
      const partialClient = await connectWithSeam(
        {
          socketPath: "/tmp/seam-partial.sock",
          allowedServerUids: [1000],
        },
        {
          platform: "linux",
          loadFfi: () => ({
            ok: true,
            ffi: {
              peerCred: () => ({ kind: "ok", pid: 222, uid: 1000, gid: 1000 }),
              prctl: () => ({ kind: "ok", value: 0 }),
              capget: () => ({ kind: "ok", value: 0 }),
              capset: () => ({ kind: "ok", value: 0 }),
            },
          }),
          connect({ socket }) {
            clientHandlers = socket;
            const sock: BrokerRawSocket & { readonly fd: number } = {
              fd: 7,
              write(data: Uint8Array) {
                const take = Math.min(3, data.byteLength);
                writtenChunks.push(data.slice(0, take));
                return take;
              },
              end() {},
              terminate() {},
            };
            fakeSocket = sock;
            socket.open?.(sock);
            return Promise.resolve(sock);
          },
        },
      );
      const pending = partialClient.request(encode("partial-drain-test"));
      if (fakeSocket !== undefined) {
        for (let step = 0; step < 20; step += 1)
          clientHandlers?.drain?.(fakeSocket);
      }
      const merged = Buffer.concat(writtenChunks);
      const decoded = createFrameDecoder(linuxBrokerDefaultMaxFrameBytes).push(
        merged,
      );
      expect(decoded.kind).toBe("ok");
      if (decoded.kind === "ok") {
        expect(decoded.frames.length).toBe(1);
        expect(decode(decoded.frames[0] ?? new Uint8Array(0))).toBe(
          "partial-drain-test",
        );
        if (fakeSocket !== undefined)
          clientHandlers?.data(
            fakeSocket,
            encodeLinuxBrokerFrame(encode("ok")),
          );
      }
      expect(decode(await pending)).toBe("ok");
      partialClient.close();
    },
  );

  linuxTest(
    "rejects bad frame version and oversized frame header before onRequest",
    async () => {
      const dir = folder("linux-broker-proto-");
      const socketPath = join(dir, "broker.sock");
      let requestCount = 0;
      const closed = deferred<void>();
      const server = await startLinuxBrokerSocketServer({
        socketPath,
        allowedPeerUids: [currentUid],
        maxFrameBytes: 32,
        onRequest(payload) {
          requestCount += 1;
          return payload;
        },
      });
      try {
        const badVersionSocket = await Bun.connect({
          unix: socketPath,
          socket: {
            open(socket) {
              socket.write(new Uint8Array([2, 0, 0, 0, 1, 65]));
            },
            data() {},
            close() {
              closed.resolve();
            },
            end() {
              closed.resolve();
            },
          },
        });
        await closed.promise;
        badVersionSocket.terminate();

        const oversizedClosed = deferred<void>();
        const oversizedSocket = await Bun.connect({
          unix: socketPath,
          socket: {
            open(socket) {
              const header = new Uint8Array(linuxBrokerFrameHeaderBytes);
              header[0] = linuxBrokerFrameVersion;
              new DataView(header.buffer).setUint32(1, 64, false);
              socket.write(header);
            },
            data() {},
            close() {
              oversizedClosed.resolve();
            },
            end() {
              oversizedClosed.resolve();
            },
          },
        });
        await oversizedClosed.promise;
        oversizedSocket.terminate();
        expect(requestCount).toBe(0);
      } finally {
        await server.close();
      }
    },
  );

  linuxTest(
    "enforces maxConnections, maxQueuedRequestsPerConnection, maxPendingRequests, idleTimeoutMilliseconds, requestTimeoutMilliseconds, and bounded shutdown",
    async () => {
      const dir = folder("linux-broker-bounds-");
      const capPath = join(dir, "cap.sock");
      const capServer = await startLinuxBrokerSocketServer({
        socketPath: capPath,
        allowedPeerUids: [currentUid],
        maxConnections: linuxBrokerDefaultMaxConnections,
        onRequest: (p) => p,
      });
      const clients = [];
      try {
        for (let i = 0; i < linuxBrokerDefaultMaxConnections; i += 1) {
          clients.push(
            await connectLinuxBrokerSocket({
              socketPath: capPath,
              allowedServerUids: [currentUid],
            }),
          );
        }
        const extra = await connectLinuxBrokerSocket({
          socketPath: capPath,
          allowedServerUids: [currentUid],
        });
        await expectRejection(
          extra.request(encode("17th")),
          /Linux broker socket/,
        );
        extra.close();
      } finally {
        for (const client of clients) client.close();
        await capServer.close();
      }

      const queuePath = join(dir, "queue.sock");
      const gate = deferred<void>();
      let entered = 0;
      const queueServer = await startLinuxBrokerSocketServer({
        socketPath: queuePath,
        allowedPeerUids: [currentUid],
        maxQueuedRequestsPerConnection: 1,
        async onRequest(payload) {
          entered += 1;
          await gate.promise;
          return payload;
        },
      });
      try {
        const client = await connectLinuxBrokerSocket({
          socketPath: queuePath,
          allowedServerUids: [currentUid],
          maxPendingRequests: 4,
        });
        const results = await Promise.allSettled([
          client.request(encode("one")),
          client.request(encode("two")),
          client.request(encode("three")),
        ]);
        for (const result of results) {
          expect(result.status).toBe("rejected");
          if (result.status === "rejected")
            expect(String(result.reason)).toMatch(/Linux broker socket/);
        }
        gate.resolve();
        expect(entered).toBeLessThanOrEqual(1);
        client.close();
      } finally {
        await queueServer.close();
      }

      const pendingPath = join(dir, "pending.sock");
      const pendingGate = deferred<void>();
      const pendingServer = await startLinuxBrokerSocketServer({
        socketPath: pendingPath,
        allowedPeerUids: [currentUid],
        async onRequest(payload) {
          await pendingGate.promise;
          return payload;
        },
      });
      try {
        const client = await connectLinuxBrokerSocket({
          socketPath: pendingPath,
          allowedServerUids: [currentUid],
          maxPendingRequests: 2,
        });
        const r1 = client.request(encode("1"));
        const r2 = client.request(encode("2"));
        await expectRejection(
          client.request(encode("3")),
          /pending request limit/,
        );
        pendingGate.resolve();
        expect(decode(await r1)).toBe("1");
        expect(decode(await r2)).toBe("2");
        client.close();
      } finally {
        await pendingServer.close();
      }

      const idlePath = join(dir, "idle.sock");
      const idleServer = await startLinuxBrokerSocketServer({
        socketPath: idlePath,
        allowedPeerUids: [currentUid],
        idleTimeoutMilliseconds: 50,
        onRequest: (p) => p,
      });
      try {
        const idleClosed = deferred<void>();
        const raw = await Bun.connect({
          unix: idlePath,
          socket: {
            data() {},
            close() {
              idleClosed.resolve();
            },
            end() {
              idleClosed.resolve();
            },
          },
        });
        await idleClosed.promise;
        raw.terminate();
      } finally {
        await idleServer.close();
      }

      const timeoutPath = join(dir, "timeout.sock");
      const stall = deferred<void>();
      const timeoutServer = await startLinuxBrokerSocketServer({
        socketPath: timeoutPath,
        allowedPeerUids: [currentUid],
        async onRequest(payload) {
          await stall.promise;
          return payload;
        },
      });
      try {
        const client = await connectLinuxBrokerSocket({
          socketPath: timeoutPath,
          allowedServerUids: [currentUid],
          requestTimeoutMilliseconds: 50,
        });
        const timedOut = await Promise.allSettled([
          client.request(encode("first")),
          client.request(encode("second")),
        ]);
        for (const result of timedOut) {
          expect(result.status).toBe("rejected");
          if (result.status === "rejected")
            expect(String(result.reason)).toMatch(/timed out/);
        }
        await expectRejection(
          client.request(encode("after-timeout")),
          /closed/,
        );
        stall.resolve();
        client.close();
      } finally {
        await timeoutServer.close();
      }

      const shutdownPath = join(dir, "shutdown.sock");
      const stuck = deferred<void>();
      const started = deferred<void>();
      const shutdownServer = await startLinuxBrokerSocketServer({
        socketPath: shutdownPath,
        allowedPeerUids: [currentUid],
        shutdownTimeoutMilliseconds: 50,
        async onRequest(payload) {
          started.resolve();
          await stuck.promise;
          return payload;
        },
      });
      const stuckClient = await connectLinuxBrokerSocket({
        socketPath: shutdownPath,
        allowedServerUids: [currentUid],
      });
      const stuckReq = stuckClient.request(encode("stuck"));
      await started.promise;
      const t0 = Date.now();
      await shutdownServer.close();
      await shutdownServer.close();
      expect(Date.now() - t0).toBeLessThan(1_000);
      await expectRejection(stuckReq, /Linux broker socket/);
      stuck.resolve();
      stuckClient.close();
    },
  );

  test("property-style framing round-trips across generated payloads, chunk splits, and coalesced batches", () => {
    let seed = 0x51a7;
    const nextByte = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed & 0xff;
    };
    const payloads: Uint8Array[] = [];
    for (const length of [0, 1, 2, 5, 17, 64, 255, 1024]) {
      const buf = new Uint8Array(length);
      for (let i = 0; i < length; i += 1) buf[i] = nextByte();
      payloads.push(buf);
    }
    const stream = Buffer.concat(
      payloads.map((p) => encodeLinuxBrokerFrame(p, 2048)),
    );
    for (const step of [1, 2, 3, 5, 13, 64, stream.byteLength]) {
      const decoder: FrameDecoder = createFrameDecoder(2048);
      const out: Uint8Array[] = [];
      for (let offset = 0; offset < stream.byteLength; offset += step) {
        const res: DecodedFrameResult = decoder.push(
          stream.subarray(offset, Math.min(stream.byteLength, offset + step)),
        );
        expect(res.kind).toBe("ok");
        if (res.kind === "ok") out.push(...res.frames);
      }
      expect(out.length).toBe(payloads.length);
      for (let i = 0; i < payloads.length; i += 1)
        expect(out[i]).toEqual(payloads[i]);
    }
  });

  test("public entry strips internal seam parameters and server rejects off-Linux platform", async () => {
    expect(hardenLinuxBrokerProcess.length).toBe(0);
    expect(startLinuxBrokerSocketServer.length).toBe(1);
    expect(connectLinuxBrokerSocket.length).toBe(1);
    await expectRejection(
      startServerWithSeam(
        {
          socketPath: "/tmp/off-linux.sock",
          allowedPeerUids: [1000],
          onRequest: (p) => p,
        },
        { platform: "darwin" },
      ),
      /requires Linux/,
    );
    await expectRejection(
      connectWithSeam(
        {
          socketPath: "/tmp/off-linux.sock",
          allowedServerUids: [1000],
        },
        { platform: "darwin" },
      ),
      /requires Linux/,
    );
  });

  test("pauses onRequest when outbound write() stalls, resumes on drain, and terminates on queue overflow", async () => {
    const dir = folder("linux-broker-backpressure-");
    const socketPath = join(dir, "backpressure.sock");
    const cap = 2;
    let serverHandlers: BrokerRawSocketHandlers | undefined;
    let requestCount = 0;
    let terminated = false;
    const server = await startServerWithSeam(
      {
        socketPath,
        allowedPeerUids: [1000],
        maxQueuedRequestsPerConnection: cap,
        idleTimeoutMilliseconds: 5_000,
        onRequest(payload) {
          requestCount += 1;
          return payload;
        },
      },
      {
        platform: "linux",
        loadFfi: makeFakeFfiSeam(1000),
        listen({ socket }) {
          serverHandlers = socket;
          return { stop() {} };
        },
        chmod() {},
        unlink() {},
      },
    );
    try {
      const stalledSocket: BrokerRawSocket & { readonly fd: number } = {
        fd: 11,
        write() {
          return 0;
        },
        end() {},
        terminate() {
          terminated = true;
        },
      };
      serverHandlers?.open?.(stalledSocket);
      for (let i = 0; i < cap + 2; i += 1) {
        serverHandlers?.data(
          stalledSocket,
          encodeLinuxBrokerFrame(encode(`req-${i}`)),
        );
        await Promise.resolve();
      }
      expect(terminated).toBe(true);
      expect(requestCount).toBeLessThanOrEqual(1 + cap);
      expect(requestCount).toBe(1);

      let allowWrites = false;
      let resumedRequests = 0;
      const writtenChunks: Uint8Array[] = [];
      const secondReplyWritten = deferred<void>();
      const resumeServer = await startServerWithSeam(
        {
          socketPath: join(dir, "resume.sock"),
          allowedPeerUids: [1000],
          maxQueuedRequestsPerConnection: cap,
          idleTimeoutMilliseconds: 5_000,
          onRequest(payload) {
            resumedRequests += 1;
            return payload;
          },
        },
        {
          platform: "linux",
          loadFfi: makeFakeFfiSeam(1000),
          listen({ socket }) {
            serverHandlers = socket;
            return { stop() {} };
          },
          chmod() {},
          unlink() {},
        },
      );
      try {
        const resumeSocket: BrokerRawSocket & { readonly fd: number } = {
          fd: 12,
          write(data: Uint8Array) {
            if (!allowWrites) return 0;
            writtenChunks.push(new Uint8Array(data));
            if (writtenChunks.length >= 2) secondReplyWritten.resolve();
            return data.byteLength;
          },
          end() {},
          terminate() {},
        };
        serverHandlers?.open?.(resumeSocket);
        serverHandlers?.data(
          resumeSocket,
          encodeLinuxBrokerFrame(encode("first")),
        );
        await Promise.resolve();
        serverHandlers?.data(
          resumeSocket,
          encodeLinuxBrokerFrame(encode("second")),
        );
        await Promise.resolve();
        expect(resumedRequests).toBe(1);
        allowWrites = true;
        serverHandlers?.drain?.(resumeSocket);
        await secondReplyWritten.promise;
        expect(resumedRequests).toBe(2);
        const decoded = createFrameDecoder(
          linuxBrokerDefaultMaxFrameBytes,
        ).push(Buffer.concat(writtenChunks));
        expect(decoded.kind).toBe("ok");
        if (decoded.kind === "ok") {
          expect(decoded.frames.map((frame) => decode(frame))).toEqual([
            "first",
            "second",
          ]);
        }
      } finally {
        await resumeServer.close();
      }
    } finally {
      await server.close();
    }
  });

  test("terminates stalled outbound connection when write-stall timer expires", async () => {
    const dir = folder("linux-broker-writestall-");
    const socketPath = join(dir, "writestall.sock");
    let serverHandlers: BrokerRawSocketHandlers | undefined;
    const terminated = deferred<void>();
    const server = await startServerWithSeam(
      {
        socketPath,
        allowedPeerUids: [1000],
        idleTimeoutMilliseconds: 40,
        onRequest(payload) {
          return payload;
        },
      },
      {
        platform: "linux",
        loadFfi: makeFakeFfiSeam(1000),
        listen({ socket }) {
          serverHandlers = socket;
          return { stop() {} };
        },
        chmod() {},
        unlink() {},
      },
    );
    try {
      const stalledSocket: BrokerRawSocket & { readonly fd: number } = {
        fd: 13,
        write() {
          return 0;
        },
        end() {},
        terminate() {
          terminated.resolve();
        },
      };
      serverHandlers?.open?.(stalledSocket);
      serverHandlers?.data(
        stalledSocket,
        encodeLinuxBrokerFrame(encode("stall")),
      );
      await terminated.promise;
    } finally {
      await server.close();
    }
  });

  test("terminates late socket when connect opens after connectTimeoutMilliseconds", async () => {
    const lateConnect = deferred<BrokerRawSocket>();
    let capturedHandlers: BrokerRawSocketHandlers | undefined;
    const connectPromise = connectWithSeam(
      {
        socketPath: "/tmp/late-connect.sock",
        allowedServerUids: [1000],
        connectTimeoutMilliseconds: 20,
      },
      {
        platform: "linux",
        loadFfi: makeFakeFfiSeam(1000),
        connect({ socket }) {
          capturedHandlers = socket;
          return lateConnect.promise;
        },
      },
    );
    await expectRejection(connectPromise, /connect timed out/);
    let lateTerminated = 0;
    const lateSocket: BrokerRawSocket & { readonly fd: number } = {
      fd: 14,
      write: (data) => data.byteLength,
      end() {},
      terminate() {
        lateTerminated += 1;
      },
    };
    capturedHandlers?.open?.(lateSocket);
    lateConnect.resolve(lateSocket);
    await Promise.resolve();
    expect(lateTerminated).toBeGreaterThanOrEqual(1);
  });

  test("refuses to unlink existing socket when stale probe fails without ECONNREFUSED", async () => {
    const dir = folder("linux-broker-nonrefused-");
    const socketPath = join(dir, "existing.sock");
    const placeholder = Bun.listen({
      unix: socketPath,
      socket: {
        data() {},
      },
    });
    let unlinkCalled = false;
    try {
      expect(lstatSync(socketPath).isSocket()).toBe(true);
      await expectRejection(
        startServerWithSeam(
          {
            socketPath,
            allowedPeerUids: [1000],
            onRequest: (p) => p,
          },
          {
            platform: "linux",
            loadFfi: makeFakeFfiSeam(1000),
            connect() {
              const error: Error & { code?: string } = new Error("EACCES");
              error.code = "EACCES";
              return Promise.reject(error);
            },
            unlink() {
              unlinkCalled = true;
            },
          },
        ),
        /without ECONNREFUSED confirmation/,
      );
      expect(unlinkCalled).toBe(false);
      expect(lstatSync(socketPath).isSocket()).toBe(true);
    } finally {
      placeholder.stop(true);
    }
  });
});
