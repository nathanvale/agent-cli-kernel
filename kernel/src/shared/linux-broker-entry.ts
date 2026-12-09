import {
  hardenLinuxBrokerProcess as hardenLinuxBrokerProcessWithSeam,
  type LinuxBrokerHardeningRefusalCode,
  type LinuxBrokerHardeningResult,
} from "./linux-broker-process.ts";
import {
  connectLinuxBrokerSocket as connectLinuxBrokerSocketWithSeam,
  encodeLinuxBrokerFrame,
  linuxBrokerDefaultConnectTimeoutMilliseconds,
  linuxBrokerDefaultIdleTimeoutMilliseconds,
  linuxBrokerDefaultMaxConnections,
  linuxBrokerDefaultMaxFrameBytes,
  linuxBrokerDefaultMaxPendingRequests,
  linuxBrokerDefaultMaxQueuedRequestsPerConnection,
  linuxBrokerDefaultRequestTimeoutMilliseconds,
  linuxBrokerDefaultShutdownTimeoutMilliseconds,
  linuxBrokerDefaultSocketMode,
  linuxBrokerFrameHeaderBytes,
  linuxBrokerFrameVersion,
  linuxBrokerMaxConcurrencyLimit,
  linuxBrokerMaxFrameBytesLimit,
  linuxBrokerMaxSocketPathBytes,
  startLinuxBrokerSocketServer as startLinuxBrokerSocketServerWithSeam,
  type LinuxBrokerAllowedUids,
  type LinuxBrokerPeer,
  type LinuxBrokerRequestHandler,
  type LinuxBrokerSocketClient,
  type LinuxBrokerSocketClientOptions,
  type LinuxBrokerSocketServer,
  type LinuxBrokerSocketServerOptions,
} from "./linux-broker-socket.ts";

export {
  encodeLinuxBrokerFrame,
  linuxBrokerDefaultConnectTimeoutMilliseconds,
  linuxBrokerDefaultIdleTimeoutMilliseconds,
  linuxBrokerDefaultMaxConnections,
  linuxBrokerDefaultMaxFrameBytes,
  linuxBrokerDefaultMaxPendingRequests,
  linuxBrokerDefaultMaxQueuedRequestsPerConnection,
  linuxBrokerDefaultRequestTimeoutMilliseconds,
  linuxBrokerDefaultShutdownTimeoutMilliseconds,
  linuxBrokerDefaultSocketMode,
  linuxBrokerFrameHeaderBytes,
  linuxBrokerFrameVersion,
  linuxBrokerMaxConcurrencyLimit,
  linuxBrokerMaxFrameBytesLimit,
  linuxBrokerMaxSocketPathBytes,
};

export type {
  LinuxBrokerAllowedUids,
  LinuxBrokerHardeningRefusalCode,
  LinuxBrokerHardeningResult,
  LinuxBrokerPeer,
  LinuxBrokerRequestHandler,
  LinuxBrokerSocketClient,
  LinuxBrokerSocketClientOptions,
  LinuxBrokerSocketServer,
  LinuxBrokerSocketServerOptions,
};

export function hardenLinuxBrokerProcess(): LinuxBrokerHardeningResult {
  return hardenLinuxBrokerProcessWithSeam();
}

export function startLinuxBrokerSocketServer(
  options: LinuxBrokerSocketServerOptions,
): Promise<LinuxBrokerSocketServer> {
  return startLinuxBrokerSocketServerWithSeam(options);
}

export function connectLinuxBrokerSocket(
  options: LinuxBrokerSocketClientOptions,
): Promise<LinuxBrokerSocketClient> {
  return connectLinuxBrokerSocketWithSeam(options);
}
