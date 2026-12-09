import { dlopen, ptr, read } from "bun:ffi";

const linuxBrokerLibc = "libc.so.6";
// Platform: <sys/socket.h>, Linux x86_64 and aarch64.
const linuxBrokerSolSocket = 1;
const linuxBrokerSoPeercred = 17;
const linuxBrokerUcredBytes = 12;
// Platform: <errno.h>, Linux.
const linuxBrokerEbadfErrno = 9;
// Platform: <sys/prctl.h>, Linux.
export const linuxBrokerPrGetDumpable = 3;
export const linuxBrokerPrSetDumpable = 4;
export const linuxBrokerPrCapAmbient = 47;
export const linuxBrokerPrCapAmbientClearAll = 4n;
// Platform: <linux/capability.h>, Linux.
export const linuxBrokerCapabilityVersion3 = 0x20080522;
const maxSignedInt32 = 2_147_483_647;
const loaderMessageCharacters = 160;

export type LinuxBrokerPeerCredResult =
  | {
      readonly kind: "ok";
      readonly pid: number;
      readonly uid: number;
      readonly gid: number;
    }
  | {
      readonly kind: "failed";
      readonly errno: number | undefined;
      readonly detail: string;
    };

export type LinuxBrokerSyscallResult =
  | { readonly kind: "ok"; readonly value: number }
  | { readonly kind: "failed"; readonly errno: number | undefined };

export type LinuxBrokerFfi = {
  readonly peerCred: (fileDescriptor: number) => LinuxBrokerPeerCredResult;
  readonly prctl: (
    option: number,
    arg2: bigint,
    arg3?: bigint,
    arg4?: bigint,
    arg5?: bigint,
  ) => LinuxBrokerSyscallResult;
  readonly capget: (
    header: Uint32Array,
    data: Uint32Array,
  ) => LinuxBrokerSyscallResult;
  readonly capset: (
    header: Uint32Array,
    data: Uint32Array,
  ) => LinuxBrokerSyscallResult;
};

export type LinuxBrokerFfiLoadResult =
  | { readonly ok: true; readonly ffi: LinuxBrokerFfi }
  | { readonly ok: false; readonly step: string };

export type LinuxBrokerRawCalls = {
  readonly getsockopt: (
    fileDescriptor: number,
    level: number,
    optionName: number,
    optionValue: Uint8Array,
    optionLength: Uint32Array,
  ) => number;
  readonly prctl: (
    option: number,
    arg2: bigint,
    arg3: bigint,
    arg4: bigint,
    arg5: bigint,
  ) => number;
  readonly capget: (header: Uint32Array, data: Uint32Array) => number;
  readonly capset: (header: Uint32Array, data: Uint32Array) => number;
  readonly errno: () => number | undefined;
};

let cachedLinuxBrokerFfi: LinuxBrokerFfiLoadResult | undefined;

function formatErrno(errno: number | undefined): string {
  if (errno === undefined) return "an unreadable error code";
  return errno === linuxBrokerEbadfErrno ? "EBADF" : `errno-${errno}`;
}

export function checkedLinuxBrokerFfi(
  calls: LinuxBrokerRawCalls,
): LinuxBrokerFfiLoadResult {
  const probeBuffer = new Uint8Array(linuxBrokerUcredBytes);
  const probeLength = new Uint32Array([linuxBrokerUcredBytes]);
  const probe = calls.getsockopt(
    -1,
    linuxBrokerSolSocket,
    linuxBrokerSoPeercred,
    probeBuffer,
    probeLength,
  );
  const probeError = probe === -1 ? calls.errno() : undefined;
  if (probe !== -1 || probeError !== linuxBrokerEbadfErrno)
    return {
      ok: false,
      step:
        probe === -1
          ? `getsockopt(-1, SOL_SOCKET, SO_PEERCRED) returned -1 with ${formatErrno(probeError)}, expected -1 with EBADF`
          : `getsockopt(-1, SOL_SOCKET, SO_PEERCRED) returned ${probe}, expected -1 with EBADF`,
    };

  return {
    ok: true,
    ffi: {
      peerCred(fileDescriptor: number): LinuxBrokerPeerCredResult {
        if (
          !Number.isInteger(fileDescriptor) ||
          fileDescriptor < 0 ||
          fileDescriptor > maxSignedInt32
        )
          return {
            kind: "failed",
            errno: undefined,
            detail: "Socket file descriptor must be a non-negative integer.",
          };
        const buffer = new ArrayBuffer(linuxBrokerUcredBytes);
        const bytes = new Uint8Array(buffer);
        const length = new Uint32Array([linuxBrokerUcredBytes]);
        const result = calls.getsockopt(
          fileDescriptor,
          linuxBrokerSolSocket,
          linuxBrokerSoPeercred,
          bytes,
          length,
        );
        if (result !== 0) {
          const errno = calls.errno();
          return {
            kind: "failed",
            errno,
            detail: `getsockopt(SO_PEERCRED) failed with ${formatErrno(errno)}.`,
          };
        }
        if (length[0] !== linuxBrokerUcredBytes)
          return {
            kind: "failed",
            errno: undefined,
            detail: `getsockopt(SO_PEERCRED) returned ${String(length[0])} bytes, expected ${linuxBrokerUcredBytes}.`,
          };
        const view = new DataView(buffer);
        return {
          kind: "ok",
          pid: view.getInt32(0, true),
          uid: view.getUint32(4, true),
          gid: view.getUint32(8, true),
        };
      },
      prctl(
        option: number,
        arg2: bigint,
        arg3 = 0n,
        arg4 = 0n,
        arg5 = 0n,
      ): LinuxBrokerSyscallResult {
        const result = calls.prctl(option, arg2, arg3, arg4, arg5);
        return result < 0
          ? { kind: "failed", errno: calls.errno() }
          : { kind: "ok", value: result };
      },
      capget(header: Uint32Array, data: Uint32Array): LinuxBrokerSyscallResult {
        const result = calls.capget(header, data);
        return result !== 0
          ? { kind: "failed", errno: calls.errno() }
          : { kind: "ok", value: 0 };
      },
      capset(header: Uint32Array, data: Uint32Array): LinuxBrokerSyscallResult {
        const result = calls.capset(header, data);
        return result !== 0
          ? { kind: "failed", errno: calls.errno() }
          : { kind: "ok", value: 0 };
      },
    },
  };
}

function openLinuxBrokerFfi(library: string): LinuxBrokerFfiLoadResult {
  let symbols;
  try {
    symbols = dlopen(library, {
      __errno_location: { args: [], returns: "ptr" },
      getsockopt: {
        args: ["i32", "i32", "i32", "ptr", "ptr"],
        returns: "i32",
      },
      prctl: {
        args: ["i32", "u64", "u64", "u64", "u64"],
        returns: "i32",
      },
      capget: { args: ["ptr", "ptr"], returns: "i32" },
      capset: { args: ["ptr", "ptr"], returns: "i32" },
    }).symbols;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      step: `load: ${reason.slice(0, loaderMessageCharacters)}`,
    };
  }
  const {
    __errno_location: errnoLocation,
    getsockopt,
    prctl,
    capget,
    capset,
  } = symbols;
  return checkedLinuxBrokerFfi({
    getsockopt: (
      fileDescriptor,
      level,
      optionName,
      optionValue,
      optionLength,
    ) =>
      getsockopt(
        fileDescriptor,
        level,
        optionName,
        ptr(optionValue),
        ptr(optionLength),
      ),
    prctl: (option, arg2, arg3, arg4, arg5) =>
      prctl(option, arg2, arg3, arg4, arg5),
    capget: (header, data) => capget(ptr(header), ptr(data)),
    capset: (header, data) => capset(ptr(header), ptr(data)),
    errno() {
      const pointer = errnoLocation();
      return pointer === null || pointer === 0
        ? undefined
        : read.i32(pointer, 0);
    },
  });
}

export function loadLinuxBrokerFfi(
  platform: string = process.platform,
  library: string = linuxBrokerLibc,
): LinuxBrokerFfiLoadResult {
  if (platform !== "linux")
    return { ok: false, step: "Linux broker FFI requires Linux." };
  if (library !== linuxBrokerLibc) return openLinuxBrokerFfi(library);
  cachedLinuxBrokerFfi ??= openLinuxBrokerFfi(library);
  return cachedLinuxBrokerFfi;
}
