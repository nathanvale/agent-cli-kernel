import { chmodSync, lstatSync, unlinkSync } from "node:fs";
import { errorCode } from "./error-code.ts";
import {
  loadLinuxBrokerFfi,
  type LinuxBrokerFfiLoadResult,
} from "./linux-broker-ffi.ts";

export const linuxBrokerFrameVersion = 1;
export const linuxBrokerFrameHeaderBytes = 5;
export const linuxBrokerDefaultMaxFrameBytes = 65_536;
export const linuxBrokerMaxFrameBytesLimit = 16_777_216;
export const linuxBrokerMaxSocketPathBytes = 107;
export const linuxBrokerDefaultSocketMode = 0o600;
export const linuxBrokerDefaultMaxConnections = 16;
export const linuxBrokerDefaultMaxQueuedRequestsPerConnection = 16;
export const linuxBrokerDefaultMaxPendingRequests = 16;
export const linuxBrokerMaxConcurrencyLimit = 1_024;
export const linuxBrokerDefaultIdleTimeoutMilliseconds = 10_000;
export const linuxBrokerDefaultConnectTimeoutMilliseconds = 5_000;
export const linuxBrokerDefaultRequestTimeoutMilliseconds = 30_000;
export const linuxBrokerDefaultShutdownTimeoutMilliseconds = 2_000;

const maxSignedInt32 = 2_147_483_647;
const staleProbeTimeoutMilliseconds = 2_000;

export type LinuxBrokerPeer = {
  readonly pid: number;
  readonly uid: number;
  readonly gid: number;
};

export type LinuxBrokerAllowedUids = readonly [number, ...number[]];

export type LinuxBrokerRequestHandler = (
  payload: Uint8Array,
  peer: LinuxBrokerPeer,
) => Uint8Array | Promise<Uint8Array>;

export type LinuxBrokerSocketServerOptions = {
  readonly socketPath: string;
  readonly allowedPeerUids: LinuxBrokerAllowedUids;
  readonly onRequest: LinuxBrokerRequestHandler;
  readonly socketMode?: number;
  readonly maxFrameBytes?: number;
  readonly maxConnections?: number;
  readonly maxQueuedRequestsPerConnection?: number;
  readonly idleTimeoutMilliseconds?: number;
  readonly shutdownTimeoutMilliseconds?: number;
  readonly onSocketError?: (error: Error) => void;
};

export type LinuxBrokerSocketServer = {
  readonly socketPath: string;
  readonly close: () => Promise<void>;
};

export type LinuxBrokerSocketClientOptions = {
  readonly socketPath: string;
  readonly allowedServerUids: LinuxBrokerAllowedUids;
  readonly maxFrameBytes?: number;
  readonly maxPendingRequests?: number;
  readonly connectTimeoutMilliseconds?: number;
  readonly requestTimeoutMilliseconds?: number;
  readonly onSocketError?: (error: Error) => void;
};

export type LinuxBrokerSocketClient = {
  readonly serverPeer: LinuxBrokerPeer;
  readonly request: (payload: Uint8Array) => Promise<Uint8Array>;
  readonly close: () => void;
};

export type BrokerRawSocket = {
  readonly write: (data: Uint8Array) => number;
  readonly end: () => void;
  readonly terminate: () => void;
};

export type BrokerRawSocketHandlers = {
  readonly open?: (socket: BrokerRawSocket) => void;
  readonly data: (socket: BrokerRawSocket, chunk: Uint8Array) => void;
  readonly drain?: (socket: BrokerRawSocket) => void;
  readonly close?: (socket: BrokerRawSocket) => void;
  readonly end?: (socket: BrokerRawSocket) => void;
  readonly error?: (socket: BrokerRawSocket, error: Error) => void;
  readonly connectError?: (socket: BrokerRawSocket, error: Error) => void;
};

export type BrokerRawListener = {
  readonly stop: (closeActiveConnections?: boolean) => void;
};

export type LinuxBrokerSocketSeam = {
  readonly platform?: string;
  readonly loadFfi?: () => LinuxBrokerFfiLoadResult;
  readonly listen?: (options: {
    readonly unix: string;
    readonly socket: BrokerRawSocketHandlers;
  }) => BrokerRawListener;
  readonly connect?: (options: {
    readonly unix: string;
    readonly socket: BrokerRawSocketHandlers;
  }) => Promise<BrokerRawSocket>;
  readonly chmod?: (path: string, mode: number) => void;
  readonly unlink?: (path: string) => void;
};

export type DecodedFrameResult =
  | { readonly kind: "ok"; readonly frames: readonly Uint8Array[] }
  | {
      readonly kind: "error";
      readonly reason: "bad-version" | "oversized-frame";
    };

export type FrameDecoder = {
  readonly push: (chunk: Uint8Array) => DecodedFrameResult;
};

type WritePump = {
  readonly enqueue: (frame: Uint8Array) => void;
  readonly flush: () => boolean;
  readonly isEmpty: () => boolean;
};

type ServerConnection = {
  readonly socket: BrokerRawSocket;
  readonly peer: LinuxBrokerPeer;
  readonly decoder: FrameDecoder;
  readonly writer: WritePump;
  readonly queued: Uint8Array[];
  processing: boolean;
  closed: boolean;
  idleTimer: ReturnType<typeof setTimeout> | undefined;
  writeStallTimer: ReturnType<typeof setTimeout> | undefined;
};

type ClientWaiter = {
  readonly resolve: (payload: Uint8Array) => void;
  readonly reject: (error: Error) => void;
  readonly timer: ReturnType<typeof setTimeout>;
};

function validatePositiveUidTuple(
  value: unknown,
  optionName: string,
): ReadonlySet<number> {
  if (!Array.isArray(value) || value.length === 0)
    throw new Error(
      `${optionName} must be a non-empty array of positive integers between 1 and ${maxSignedInt32}.`,
    );
  const allowed = new Set<number>();
  for (const entry of value) {
    if (
      typeof entry !== "number" ||
      !Number.isInteger(entry) ||
      entry < 1 ||
      entry > maxSignedInt32
    )
      throw new Error(
        `${optionName} entries must be positive integers between 1 and ${maxSignedInt32}.`,
      );
    allowed.add(entry);
  }
  return allowed;
}

function validateSocketPath(socketPath: unknown): string {
  if (typeof socketPath !== "string" || socketPath.length === 0)
    throw new Error("socketPath must be a non-empty absolute path.");
  if (!socketPath.startsWith("/"))
    throw new Error("socketPath must be an absolute path.");
  if (socketPath.includes("\0"))
    throw new Error("socketPath must not contain NUL bytes.");
  if (Buffer.byteLength(socketPath, "utf8") > linuxBrokerMaxSocketPathBytes)
    throw new Error(
      `socketPath must be at most ${linuxBrokerMaxSocketPathBytes} UTF-8 bytes.`,
    );
  return socketPath;
}

function validateSocketMode(mode: number | undefined): number {
  const resolved = mode ?? linuxBrokerDefaultSocketMode;
  if (
    typeof resolved !== "number" ||
    !Number.isInteger(resolved) ||
    resolved < 0o600 ||
    resolved > 0o777 ||
    (resolved & 0o600) !== 0o600
  )
    throw new Error(
      "socketMode must be an integer with owner read and write bits (0o600..0o777).",
    );
  return resolved;
}

function validateBound(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
  optionName: string,
): number {
  const resolved = value ?? fallback;
  if (
    typeof resolved !== "number" ||
    !Number.isInteger(resolved) ||
    resolved < min ||
    resolved > max
  )
    throw new Error(
      `${optionName} must be an integer between ${min} and ${max}.`,
    );
  return resolved;
}

function readSocketFileDescriptor(socket: BrokerRawSocket): number | undefined {
  const raw: unknown = Reflect.get(socket, "fd");
  if (
    typeof raw !== "number" ||
    !Number.isInteger(raw) ||
    raw < 0 ||
    raw > maxSignedInt32
  )
    return undefined;
  return raw;
}

function toError(value: unknown, fallbackMessage: string): Error {
  if (value instanceof Error) return value;
  return new Error(fallbackMessage);
}

export function encodeLinuxBrokerFrame(
  payload: Uint8Array,
  maxFrameBytes: number = linuxBrokerDefaultMaxFrameBytes,
): Uint8Array {
  const limit = validateBound(
    maxFrameBytes,
    linuxBrokerDefaultMaxFrameBytes,
    1,
    linuxBrokerMaxFrameBytesLimit,
    "maxFrameBytes",
  );
  if (payload.byteLength > limit)
    throw new Error(
      `Frame payload of ${payload.byteLength} bytes exceeds maxFrameBytes (${limit}).`,
    );
  const frame = new Uint8Array(
    linuxBrokerFrameHeaderBytes + payload.byteLength,
  );
  frame[0] = linuxBrokerFrameVersion;
  const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
  view.setUint32(1, payload.byteLength, false);
  frame.set(payload, linuxBrokerFrameHeaderBytes);
  return frame;
}

export function createFrameDecoder(maxFrameBytes: number): FrameDecoder {
  let buffered: Uint8Array = new Uint8Array(0);

  function appendChunk(chunk: Uint8Array): void {
    if (chunk.byteLength === 0) return;
    if (buffered.byteLength === 0) {
      buffered = new Uint8Array(chunk);
      return;
    }
    const merged = new Uint8Array(buffered.byteLength + chunk.byteLength);
    merged.set(buffered, 0);
    merged.set(chunk, buffered.byteLength);
    buffered = merged;
  }

  return {
    push(chunk: Uint8Array): DecodedFrameResult {
      appendChunk(chunk);
      const frames: Uint8Array[] = [];
      let offset = 0;

      while (buffered.byteLength - offset >= linuxBrokerFrameHeaderBytes) {
        const version = buffered[offset];
        if (version !== linuxBrokerFrameVersion) {
          buffered = new Uint8Array(0);
          return { kind: "error", reason: "bad-version" };
        }
        const view = new DataView(
          buffered.buffer,
          buffered.byteOffset + offset,
          linuxBrokerFrameHeaderBytes,
        );
        const payloadLength = view.getUint32(1, false);
        if (payloadLength > maxFrameBytes) {
          buffered = new Uint8Array(0);
          return { kind: "error", reason: "oversized-frame" };
        }
        const totalLength = linuxBrokerFrameHeaderBytes + payloadLength;
        if (buffered.byteLength - offset < totalLength) break;
        frames.push(
          buffered.slice(
            offset + linuxBrokerFrameHeaderBytes,
            offset + totalLength,
          ),
        );
        offset += totalLength;
      }

      if (offset > 0)
        buffered =
          offset === buffered.byteLength
            ? new Uint8Array(0)
            : buffered.slice(offset);
      return { kind: "ok", frames };
    },
  };
}

function createWritePump(socket: BrokerRawSocket): WritePump {
  const queue: Uint8Array[] = [];
  let headOffset = 0;

  function flush(): boolean {
    while (queue.length > 0) {
      const head = queue[0];
      if (head === undefined) break;
      const slice = headOffset === 0 ? head : head.subarray(headOffset);
      const written = socket.write(slice);
      if (written < slice.byteLength) {
        if (written > 0) headOffset += written;
        return false;
      }
      queue.shift();
      headOffset = 0;
    }
    return true;
  }

  return {
    enqueue(frame: Uint8Array): void {
      queue.push(frame);
      flush();
    },
    flush,
    isEmpty(): boolean {
      return queue.length === 0;
    },
  };
}

function bunSocketHandlers(handlers: BrokerRawSocketHandlers) {
  return {
    open(socket: BrokerRawSocket) {
      handlers.open?.(socket);
    },
    data(socket: BrokerRawSocket, data: Uint8Array) {
      handlers.data(socket, data);
    },
    drain(socket: BrokerRawSocket) {
      handlers.drain?.(socket);
    },
    close(socket: BrokerRawSocket) {
      handlers.close?.(socket);
    },
    end(socket: BrokerRawSocket) {
      handlers.end?.(socket);
    },
    error(socket: BrokerRawSocket, error: Error) {
      handlers.error?.(socket, error);
    },
  };
}

function defaultConnect(options: {
  readonly unix: string;
  readonly socket: BrokerRawSocketHandlers;
}): Promise<BrokerRawSocket> {
  return Bun.connect({
    unix: options.unix,
    socket: {
      ...bunSocketHandlers(options.socket),
      connectError(socket, error) {
        options.socket.connectError?.(socket, error);
      },
    },
  });
}

function defaultListen(options: {
  readonly unix: string;
  readonly socket: BrokerRawSocketHandlers;
}): BrokerRawListener {
  return Bun.listen({
    unix: options.unix,
    socket: bunSocketHandlers(options.socket),
  });
}

function requireLinuxBrokerFfi(
  platform: string,
  seam: LinuxBrokerSocketSeam | undefined,
) {
  const loaded = seam?.loadFfi ? seam.loadFfi() : loadLinuxBrokerFfi(platform);
  if (!loaded.ok)
    throw new Error(`Linux broker FFI self-probe failed: ${loaded.step}.`);
  return loaded.ffi;
}

async function probeStaleSocket(
  socketPath: string,
  connectFn: (options: {
    readonly unix: string;
    readonly socket: BrokerRawSocketHandlers;
  }) => Promise<BrokerRawSocket>,
): Promise<"live" | "refused" | "error"> {
  return await new Promise<"live" | "refused" | "error">((resolve) => {
    let settled = false;
    const finish = (outcome: "live" | "refused" | "error"): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };
    const timer = setTimeout(
      () => finish("error"),
      staleProbeTimeoutMilliseconds,
    );
    void connectFn({
      unix: socketPath,
      socket: {
        open(socket) {
          socket.terminate();
          finish("live");
        },
        data() {},
        error(_socket, error) {
          finish(errorCode(error) === "ECONNREFUSED" ? "refused" : "error");
        },
        connectError(_socket, error) {
          finish(errorCode(error) === "ECONNREFUSED" ? "refused" : "error");
        },
      },
    }).then(
      (socket) => {
        socket.terminate();
        finish("live");
      },
      (error: unknown) => {
        finish(errorCode(error) === "ECONNREFUSED" ? "refused" : "error");
      },
    );
  });
}

async function prepareSocketPath(
  socketPath: string,
  connectFn: (options: {
    readonly unix: string;
    readonly socket: BrokerRawSocketHandlers;
  }) => Promise<BrokerRawSocket>,
  unlinkFn: (path: string) => void,
): Promise<void> {
  let stats;
  try {
    stats = lstatSync(socketPath);
  } catch (error: unknown) {
    if (errorCode(error) === "ENOENT") return;
    throw toError(error, `Could not inspect socketPath ${socketPath}.`);
  }
  if (stats.isSymbolicLink() || !stats.isSocket())
    throw new Error(
      `EADDRINUSE: Refusing existing non-socket path at ${socketPath}.`,
    );
  const probe = await probeStaleSocket(socketPath, connectFn);
  if (probe === "live")
    throw new Error(
      `EADDRINUSE: Socket path ${socketPath} is already in use by a live server.`,
    );
  if (probe !== "refused")
    throw new Error(
      `Refusing to unlink socketPath ${socketPath} without ECONNREFUSED confirmation.`,
    );
  unlinkFn(socketPath);
}

function unlinkIfSocket(
  socketPath: string,
  unlinkFn: (path: string) => void,
): void {
  try {
    const stats = lstatSync(socketPath);
    if (!stats.isSymbolicLink() && stats.isSocket()) unlinkFn(socketPath);
  } catch {
    return;
  }
}

function parseServerConfig(options: LinuxBrokerSocketServerOptions) {
  const socketPath = validateSocketPath(options.socketPath);
  const allowedPeerUids = validatePositiveUidTuple(
    options.allowedPeerUids,
    "allowedPeerUids",
  );
  if (typeof options.onRequest !== "function")
    throw new Error("onRequest must be a function.");
  return {
    socketPath,
    allowedPeerUids,
    onRequest: options.onRequest,
    socketMode: validateSocketMode(options.socketMode),
    maxFrameBytes: validateBound(
      options.maxFrameBytes,
      linuxBrokerDefaultMaxFrameBytes,
      1,
      linuxBrokerMaxFrameBytesLimit,
      "maxFrameBytes",
    ),
    maxConnections: validateBound(
      options.maxConnections,
      linuxBrokerDefaultMaxConnections,
      1,
      linuxBrokerMaxConcurrencyLimit,
      "maxConnections",
    ),
    maxQueuedRequestsPerConnection: validateBound(
      options.maxQueuedRequestsPerConnection,
      linuxBrokerDefaultMaxQueuedRequestsPerConnection,
      1,
      linuxBrokerMaxConcurrencyLimit,
      "maxQueuedRequestsPerConnection",
    ),
    idleTimeoutMilliseconds: validateBound(
      options.idleTimeoutMilliseconds,
      linuxBrokerDefaultIdleTimeoutMilliseconds,
      1,
      maxSignedInt32,
      "idleTimeoutMilliseconds",
    ),
    shutdownTimeoutMilliseconds: validateBound(
      options.shutdownTimeoutMilliseconds,
      linuxBrokerDefaultShutdownTimeoutMilliseconds,
      0,
      maxSignedInt32,
      "shutdownTimeoutMilliseconds",
    ),
    onSocketError: options.onSocketError,
  };
}

export async function startLinuxBrokerSocketServer(
  options: LinuxBrokerSocketServerOptions,
  seam?: LinuxBrokerSocketSeam,
): Promise<LinuxBrokerSocketServer> {
  const platform = seam?.platform ?? process.platform;
  if (platform !== "linux")
    throw new Error("Linux broker socket server requires Linux.");

  const config = parseServerConfig(options);
  const ffi = requireLinuxBrokerFfi(platform, seam);
  const connectFn = seam?.connect ?? defaultConnect;
  const listenFn = seam?.listen ?? defaultListen;
  const chmodFn = seam?.chmod ?? chmodSync;
  const unlinkFn = seam?.unlink ?? unlinkSync;

  await prepareSocketPath(config.socketPath, connectFn, unlinkFn);

  const connections = new Map<BrokerRawSocket, ServerConnection>();
  let closing = false;
  let closePromise: Promise<void> | undefined;
  let notifyDrained: (() => void) | undefined;

  const isConnectionIdle = (conn: ServerConnection): boolean =>
    !conn.processing && conn.queued.length === 0 && conn.writer.isEmpty();

  const clearIdleTimer = (conn: ServerConnection): void => {
    if (conn.idleTimer !== undefined) {
      clearTimeout(conn.idleTimer);
      conn.idleTimer = undefined;
    }
  };

  const clearWriteStallTimer = (conn: ServerConnection): void => {
    if (conn.writeStallTimer !== undefined) {
      clearTimeout(conn.writeStallTimer);
      conn.writeStallTimer = undefined;
    }
  };

  const cleanupConnection = (conn: ServerConnection): void => {
    if (conn.closed) return;
    conn.closed = true;
    clearIdleTimer(conn);
    clearWriteStallTimer(conn);
    conn.queued.length = 0;
    connections.delete(conn.socket);
    if (connections.size === 0 && notifyDrained !== undefined) {
      const done = notifyDrained;
      notifyDrained = undefined;
      done();
    }
  };

  const terminateConnection = (conn: ServerConnection): void => {
    cleanupConnection(conn);
    conn.socket.terminate();
  };

  const armWriteStallTimer = (conn: ServerConnection): void => {
    clearWriteStallTimer(conn);
    if (conn.closed || conn.writer.isEmpty()) return;
    conn.writeStallTimer = setTimeout(() => {
      terminateConnection(conn);
    }, config.idleTimeoutMilliseconds);
  };

  const updateIdleState = (conn: ServerConnection): void => {
    clearIdleTimer(conn);
    if (conn.closed || !isConnectionIdle(conn)) return;
    if (closing) {
      conn.socket.end();
      return;
    }
    conn.idleTimer = setTimeout(() => {
      terminateConnection(conn);
    }, config.idleTimeoutMilliseconds);
  };

  const drainRequestQueue = async (conn: ServerConnection): Promise<void> => {
    if (conn.processing || conn.closed || !conn.writer.isEmpty()) return;
    conn.processing = true;
    clearIdleTimer(conn);
    try {
      while (!conn.closed && conn.queued.length > 0 && conn.writer.isEmpty()) {
        const payload = conn.queued.shift();
        if (payload === undefined) break;
        const reply = await config.onRequest(payload, conn.peer);
        if (conn.closed) return;
        const encoded = encodeLinuxBrokerFrame(reply, config.maxFrameBytes);
        conn.writer.enqueue(encoded);
        if (!conn.writer.isEmpty()) {
          armWriteStallTimer(conn);
          break;
        }
      }
    } catch (error: unknown) {
      config.onSocketError?.(
        toError(error, "Linux broker request handler failed."),
      );
      terminateConnection(conn);
      return;
    } finally {
      conn.processing = false;
    }
    if (!conn.writer.isEmpty()) return;
    updateIdleState(conn);
  };

  const listener = listenFn({
    unix: config.socketPath,
    socket: {
      open(socket) {
        if (closing || connections.size >= config.maxConnections) {
          socket.terminate();
          return;
        }
        const fileDescriptor = readSocketFileDescriptor(socket);
        if (fileDescriptor === undefined) {
          socket.terminate();
          return;
        }
        const cred = ffi.peerCred(fileDescriptor);
        if (
          cred.kind !== "ok" ||
          cred.pid <= 0 ||
          !config.allowedPeerUids.has(cred.uid)
        ) {
          socket.terminate();
          return;
        }
        const conn: ServerConnection = {
          socket,
          peer: { pid: cred.pid, uid: cred.uid, gid: cred.gid },
          decoder: createFrameDecoder(config.maxFrameBytes),
          writer: createWritePump(socket),
          queued: [],
          processing: false,
          closed: false,
          idleTimer: undefined,
          writeStallTimer: undefined,
        };
        connections.set(socket, conn);
        updateIdleState(conn);
      },
      data(socket, chunk) {
        const conn = connections.get(socket);
        if (conn === undefined || conn.closed) return;
        clearIdleTimer(conn);
        const decoded = conn.decoder.push(chunk);
        if (decoded.kind === "error") {
          terminateConnection(conn);
          return;
        }
        for (const frame of decoded.frames) {
          if (conn.queued.length >= config.maxQueuedRequestsPerConnection) {
            terminateConnection(conn);
            return;
          }
          conn.queued.push(frame);
        }
        if (conn.queued.length > 0) void drainRequestQueue(conn);
        else updateIdleState(conn);
      },
      drain(socket) {
        const conn = connections.get(socket);
        if (conn === undefined || conn.closed) return;
        if (conn.writer.flush()) {
          clearWriteStallTimer(conn);
          if (conn.queued.length > 0) void drainRequestQueue(conn);
          else updateIdleState(conn);
        } else {
          armWriteStallTimer(conn);
        }
      },
      close(socket) {
        const conn = connections.get(socket);
        if (conn !== undefined) cleanupConnection(conn);
      },
      end(socket) {
        const conn = connections.get(socket);
        if (conn !== undefined) cleanupConnection(conn);
      },
      error(socket, error) {
        config.onSocketError?.(error);
        const conn = connections.get(socket);
        if (conn !== undefined) terminateConnection(conn);
        else socket.terminate();
      },
    },
  });

  try {
    chmodFn(config.socketPath, config.socketMode);
  } catch (error: unknown) {
    listener.stop(true);
    unlinkIfSocket(config.socketPath, unlinkFn);
    throw toError(error, `Could not set socket mode on ${config.socketPath}.`);
  }

  return {
    socketPath: config.socketPath,
    close(): Promise<void> {
      if (closePromise !== undefined) return closePromise;
      closePromise = (async () => {
        closing = true;
        listener.stop(false);
        for (const conn of [...connections.values()]) {
          clearIdleTimer(conn);
          if (isConnectionIdle(conn)) conn.socket.end();
        }
        if (connections.size > 0 && config.shutdownTimeoutMilliseconds > 0) {
          await new Promise<void>((resolve) => {
            const timer = setTimeout(() => {
              notifyDrained = undefined;
              resolve();
            }, config.shutdownTimeoutMilliseconds);
            notifyDrained = () => {
              clearTimeout(timer);
              resolve();
            };
            if (connections.size === 0) {
              clearTimeout(timer);
              notifyDrained = undefined;
              resolve();
            }
          });
        }
        for (const conn of [...connections.values()]) terminateConnection(conn);
        listener.stop(true);
        unlinkIfSocket(config.socketPath, unlinkFn);
      })();
      return closePromise;
    },
  };
}

function parseClientConfig(options: LinuxBrokerSocketClientOptions) {
  return {
    socketPath: validateSocketPath(options.socketPath),
    allowedServerUids: validatePositiveUidTuple(
      options.allowedServerUids,
      "allowedServerUids",
    ),
    maxFrameBytes: validateBound(
      options.maxFrameBytes,
      linuxBrokerDefaultMaxFrameBytes,
      1,
      linuxBrokerMaxFrameBytesLimit,
      "maxFrameBytes",
    ),
    maxPendingRequests: validateBound(
      options.maxPendingRequests,
      linuxBrokerDefaultMaxPendingRequests,
      1,
      linuxBrokerMaxConcurrencyLimit,
      "maxPendingRequests",
    ),
    connectTimeoutMilliseconds: validateBound(
      options.connectTimeoutMilliseconds,
      linuxBrokerDefaultConnectTimeoutMilliseconds,
      1,
      maxSignedInt32,
      "connectTimeoutMilliseconds",
    ),
    requestTimeoutMilliseconds: validateBound(
      options.requestTimeoutMilliseconds,
      linuxBrokerDefaultRequestTimeoutMilliseconds,
      1,
      maxSignedInt32,
      "requestTimeoutMilliseconds",
    ),
    onSocketError: options.onSocketError,
  };
}

export async function connectLinuxBrokerSocket(
  options: LinuxBrokerSocketClientOptions,
  seam?: LinuxBrokerSocketSeam,
): Promise<LinuxBrokerSocketClient> {
  const platform = seam?.platform ?? process.platform;
  if (platform !== "linux")
    throw new Error("Linux broker socket client requires Linux.");

  const config = parseClientConfig(options);
  const ffi = requireLinuxBrokerFfi(platform, seam);
  const connectFn = seam?.connect ?? defaultConnect;

  const decoder = createFrameDecoder(config.maxFrameBytes);
  const waiters: ClientWaiter[] = [];
  let activeSocket: BrokerRawSocket | undefined;
  let writer: WritePump | undefined;
  let closed = false;

  const rejectAllWaiters = (error: Error): void => {
    const pending = waiters.splice(0, waiters.length);
    for (const waiter of pending) {
      clearTimeout(waiter.timer);
      waiter.reject(error);
    }
  };

  const failClient = (error: Error): void => {
    if (closed) return;
    closed = true;
    const socket = activeSocket;
    activeSocket = undefined;
    socket?.terminate();
    rejectAllWaiters(error);
  };

  const serverPeer = await new Promise<LinuxBrokerPeer>((resolve, reject) => {
    let connectSettled = false;
    const finishConnect = (
      outcome:
        | { readonly ok: true; readonly peer: LinuxBrokerPeer }
        | { readonly ok: false; readonly error: Error },
    ): void => {
      if (connectSettled) return;
      connectSettled = true;
      clearTimeout(connectTimer);
      if (outcome.ok) resolve(outcome.peer);
      else reject(outcome.error);
    };

    const connectTimer = setTimeout(() => {
      const error = new Error(
        `Linux broker socket connect timed out after ${config.connectTimeoutMilliseconds} ms.`,
      );
      finishConnect({ ok: false, error });
      failClient(error);
    }, config.connectTimeoutMilliseconds);

    const verifyPeer = (socket: BrokerRawSocket): void => {
      if (connectSettled) {
        if (socket !== activeSocket) socket.terminate();
        return;
      }
      activeSocket = socket;
      writer = createWritePump(socket);
      const fileDescriptor = readSocketFileDescriptor(socket);
      if (fileDescriptor === undefined) {
        const error = new Error(
          "Linux broker socket file descriptor is missing or invalid.",
        );
        finishConnect({ ok: false, error });
        failClient(error);
        return;
      }
      const cred = ffi.peerCred(fileDescriptor);
      if (
        cred.kind !== "ok" ||
        cred.pid <= 0 ||
        cred.uid <= 0 ||
        !config.allowedServerUids.has(cred.uid)
      ) {
        const error = new Error(
          cred.kind === "ok"
            ? `Linux broker server UID ${cred.uid} is not permitted by allowedServerUids.`
            : `Linux broker server SO_PEERCRED verification failed: ${cred.detail}`,
        );
        finishConnect({ ok: false, error });
        failClient(error);
        return;
      }
      finishConnect({
        ok: true,
        peer: { pid: cred.pid, uid: cred.uid, gid: cred.gid },
      });
    };

    void connectFn({
      unix: config.socketPath,
      socket: {
        open(socket) {
          verifyPeer(socket);
        },
        data(_socket, chunk) {
          if (closed) return;
          const decoded = decoder.push(chunk);
          if (decoded.kind === "error") {
            failClient(
              new Error(
                `Linux broker socket protocol error: ${decoded.reason}.`,
              ),
            );
            return;
          }
          for (const frame of decoded.frames) {
            const waiter = waiters.shift();
            if (waiter === undefined) {
              failClient(
                new Error(
                  "Linux broker socket received an unexpected reply with no pending request.",
                ),
              );
              return;
            }
            clearTimeout(waiter.timer);
            waiter.resolve(frame);
          }
        },
        drain() {
          if (!closed) writer?.flush();
        },
        close() {
          const error = new Error("Linux broker socket closed.");
          if (!connectSettled) finishConnect({ ok: false, error });
          failClient(error);
        },
        end() {
          const error = new Error("Linux broker socket ended by peer.");
          if (!connectSettled) finishConnect({ ok: false, error });
          failClient(error);
        },
        error(_socket, error) {
          config.onSocketError?.(error);
          if (!connectSettled) finishConnect({ ok: false, error });
          failClient(error);
        },
        connectError(_socket, error) {
          config.onSocketError?.(error);
          if (!connectSettled) finishConnect({ ok: false, error });
          failClient(error);
        },
      },
    }).then(
      (socket) => {
        if (connectSettled) {
          if (socket !== activeSocket) socket.terminate();
          return;
        }
        verifyPeer(socket);
      },
      (error: unknown) => {
        const wrapped = toError(error, "Linux broker socket connect failed.");
        if (!connectSettled) finishConnect({ ok: false, error: wrapped });
        failClient(wrapped);
      },
    );
  });

  return {
    serverPeer,
    request(payload: Uint8Array): Promise<Uint8Array> {
      if (closed || activeSocket === undefined || writer === undefined)
        return Promise.reject(
          new Error("Linux broker socket client is closed."),
        );
      if (waiters.length >= config.maxPendingRequests)
        return Promise.reject(
          new Error(
            `Linux broker socket pending request limit (${config.maxPendingRequests}) exceeded.`,
          ),
        );
      let encoded: Uint8Array;
      try {
        encoded = encodeLinuxBrokerFrame(payload, config.maxFrameBytes);
      } catch (error: unknown) {
        return Promise.reject(
          toError(error, "Linux broker frame payload exceeds maxFrameBytes."),
        );
      }
      const activeWriter = writer;
      return new Promise<Uint8Array>((resolve, reject) => {
        const timer = setTimeout(() => {
          failClient(
            new Error(
              `Linux broker socket request timed out after ${config.requestTimeoutMilliseconds} ms.`,
            ),
          );
        }, config.requestTimeoutMilliseconds);
        waiters.push({ resolve, reject, timer });
        activeWriter.enqueue(encoded);
      });
    },
    close(): void {
      failClient(new Error("Linux broker socket client closed."));
    },
  };
}
