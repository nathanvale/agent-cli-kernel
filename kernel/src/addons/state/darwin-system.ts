import { dlopen, ptr } from "bun:ffi";

const darwinSystemLibrary = "/usr/lib/libSystem.B.dylib";
export const darwinBootSessionUuidName = "kern.bootsessionuuid";
// Platform: Darwin <sys/mount.h> (__DARWIN_64_BIT_INO_T, arm64 struct statfs):
// sizeof(struct statfs) === 2168; uint32_t f_type at byte 60;
// char f_fstypename[MFSTYPENAMELEN] (16 bytes, NUL padded) at byte 72.
export const darwinStatfsBytes = 2168;
export const darwinStatfsTypeOffset = 60;
export const darwinStatfsNameOffset = 72;
export const darwinStatfsNameBytes = 16;

const bootIdentityBufferBytes = 128;
const loaderMessageCharacters = 160;
const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder("utf-8", { fatal: true });

export type DarwinStatfs = {
  readonly type: number;
  readonly name: string;
};

export type DarwinSystemCalls = {
  readonly sysctlbyname: (
    name: Uint8Array,
    buffer: Uint8Array,
    length: BigUint64Array,
  ) => number;
  readonly statfs: (path: Uint8Array, buffer: Uint8Array) => number;
};

export type DarwinSystem =
  | {
      readonly ok: true;
      readonly library: string;
      readonly readBootIdentity: () => string | undefined;
      readonly readStatfs: (path: string) => DarwinStatfs | undefined;
    }
  | { readonly ok: false; readonly library: string; readonly step: string };

function cString(value: string): Uint8Array {
  const encoded = textEncoder.encode(value);
  const bytes = new Uint8Array(encoded.byteLength + 1);
  bytes.set(encoded);
  return bytes;
}

function decodeNulTerminated(bytes: Uint8Array): string | undefined {
  const nul = bytes.indexOf(0);
  const slice = nul === -1 ? bytes : bytes.subarray(0, nul);
  try {
    return textDecoder.decode(slice);
  } catch {
    return undefined;
  }
}

export function checkedDarwinSystem(
  library: string,
  calls: DarwinSystemCalls,
): DarwinSystem {
  const bootName = cString(darwinBootSessionUuidName);
  return {
    ok: true,
    library,
    readBootIdentity() {
      const buffer = new Uint8Array(bootIdentityBufferBytes);
      const length = new BigUint64Array([BigInt(buffer.byteLength)]);
      if (calls.sysctlbyname(bootName, buffer, length) !== 0) return undefined;
      const written = Number(length[0] ?? 0n);
      if (
        !Number.isInteger(written) ||
        written <= 0 ||
        written > buffer.byteLength
      )
        return undefined;
      const decoded = decodeNulTerminated(buffer.subarray(0, written))?.trim();
      return decoded === undefined || decoded === "" ? undefined : decoded;
    },
    readStatfs(path) {
      if (path === "" || path.includes("\0")) return undefined;
      const buffer = new Uint8Array(darwinStatfsBytes);
      if (calls.statfs(cString(path), buffer) !== 0) return undefined;
      const view = new DataView(
        buffer.buffer,
        buffer.byteOffset,
        buffer.byteLength,
      );
      const type = view.getUint32(darwinStatfsTypeOffset, true);
      const name = decodeNulTerminated(
        buffer.subarray(
          darwinStatfsNameOffset,
          darwinStatfsNameOffset + darwinStatfsNameBytes,
        ),
      );
      return name === undefined || name === "" ? undefined : { type, name };
    },
  };
}

function statfsSymbolForArch(
  architecture: string,
): "statfs" | "statfs$INODE64" | undefined {
  if (architecture === "arm64") return "statfs";
  if (architecture === "x64") return "statfs$INODE64";
  return undefined;
}

export function loadDarwinSystem(library = darwinSystemLibrary): DarwinSystem {
  const statfsSymbol = statfsSymbolForArch(process.arch);
  if (statfsSymbol === undefined)
    return {
      ok: false,
      library,
      step: `unsupported architecture: ${process.arch}`,
    };
  let sysctlbyname: (
    name: ReturnType<typeof ptr>,
    oldp: ReturnType<typeof ptr>,
    oldlenp: ReturnType<typeof ptr>,
    newp: null,
    newlen: bigint,
  ) => number;
  let statfs: (
    path: ReturnType<typeof ptr>,
    buf: ReturnType<typeof ptr>,
  ) => number;
  try {
    // Platform: Darwin <sys/sysctl.h> sysctlbyname and <sys/mount.h> statfs
    // in /usr/lib/libSystem.B.dylib.
    const sysctlDef = {
      args: ["ptr", "ptr", "ptr", "ptr", "u64"],
      returns: "i32",
    } as const;
    const statfsDef = {
      args: ["ptr", "ptr"],
      returns: "i32",
    } as const;
    const sysctlLib = dlopen(library, { sysctlbyname: sysctlDef });
    sysctlbyname = (name, oldp, oldlenp, newp, newlen) =>
      sysctlLib.symbols.sysctlbyname(name, oldp, oldlenp, newp, newlen);
    statfs =
      statfsSymbol === "statfs"
        ? dlopen(library, { statfs: statfsDef }).symbols.statfs
        : dlopen(library, { statfs$INODE64: statfsDef }).symbols.statfs$INODE64;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return {
      ok: false,
      library,
      step: `load: ${reason.slice(0, loaderMessageCharacters)}`,
    };
  }
  return checkedDarwinSystem(library, {
    sysctlbyname: (name, buffer, length) =>
      sysctlbyname(ptr(name), ptr(buffer), ptr(length), null, 0n),
    statfs: (path, buffer) => statfs(ptr(path), ptr(buffer)),
  });
}

let cachedDefaultSystem:
  | Extract<DarwinSystem, { readonly ok: true }>
  | undefined;

function loadedDarwinSystem(library: string): DarwinSystem {
  if (library === darwinSystemLibrary && cachedDefaultSystem !== undefined)
    return cachedDefaultSystem;
  const loaded = loadDarwinSystem(library);
  if (library === darwinSystemLibrary && loaded.ok)
    cachedDefaultSystem = loaded;
  return loaded;
}

export function readDarwinBootIdentity(
  library = darwinSystemLibrary,
): string | undefined {
  const system = loadedDarwinSystem(library);
  return system.ok ? system.readBootIdentity() : undefined;
}

export function readDarwinStatfs(
  path: string,
  library = darwinSystemLibrary,
): DarwinStatfs | undefined {
  const system = loadedDarwinSystem(library);
  return system.ok ? system.readStatfs(path) : undefined;
}
