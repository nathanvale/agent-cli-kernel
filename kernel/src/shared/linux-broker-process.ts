import { readFileSync } from "node:fs";
import {
  linuxBrokerCapabilityVersion3,
  linuxBrokerPrCapAmbient,
  linuxBrokerPrCapAmbientClearAll,
  linuxBrokerPrGetDumpable,
  linuxBrokerPrSetDumpable,
  loadLinuxBrokerFfi,
  type LinuxBrokerFfiLoadResult,
} from "./linux-broker-ffi.ts";

export type LinuxBrokerHardeningRefusalCode =
  | "unsupported-platform"
  | "root-uid"
  | "root-gid"
  | "root-group"
  | "dumpable-failed"
  | "ambient-clear-failed"
  | "capget-failed"
  | "capset-failed"
  | "proc-status-unreadable"
  | "capabilities-unverified";

export type LinuxBrokerHardeningResult =
  | {
      readonly kind: "hardened";
      readonly uid: number;
      readonly gid: number;
      readonly dumpable: 0;
      readonly capAmbient: 0n;
      readonly capInheritable: 0n;
    }
  | {
      readonly kind: "refused";
      readonly code: LinuxBrokerHardeningRefusalCode;
      readonly message: string;
    };

export type LinuxBrokerProcessSeam = {
  readonly platform?: string;
  readonly getuid?: () => number | undefined;
  readonly geteuid?: () => number | undefined;
  readonly getgid?: () => number | undefined;
  readonly getegid?: () => number | undefined;
  readonly getgroups?: () => readonly number[] | undefined;
  readonly loadFfi?: () => LinuxBrokerFfiLoadResult;
  readonly readProcSelfStatus?: () => string;
};

function refused(
  code: LinuxBrokerHardeningRefusalCode,
  message: string,
): LinuxBrokerHardeningResult {
  return { kind: "refused", code, message };
}

function parseHexStatusField(status: string, fieldName: string): bigint | null {
  const lines = status.split("\n");
  const prefix = `${fieldName}:`;
  for (const line of lines) {
    if (!line.startsWith(prefix)) continue;
    const raw = line.slice(prefix.length).trim();
    if (!/^[0-9a-fA-F]+$/.test(raw)) return null;
    return BigInt(`0x${raw}`);
  }
  return null;
}

function readPositiveIdentity(
  read: (() => number | undefined) | undefined,
  fallback: (() => number) | undefined,
): number | undefined {
  const value = read ? read() : fallback?.();
  if (value === undefined || !Number.isInteger(value) || value <= 0)
    return undefined;
  return value;
}

function checkProcessIdentity(
  seam: LinuxBrokerProcessSeam | undefined,
):
  | { readonly ok: true; readonly uid: number; readonly gid: number }
  | { readonly ok: false; readonly refusal: LinuxBrokerHardeningResult } {
  const uid = readPositiveIdentity(seam?.getuid, process.getuid);
  const euid = readPositiveIdentity(seam?.geteuid, process.geteuid);
  if (uid === undefined || euid === undefined)
    return {
      ok: false,
      refusal: refused(
        "root-uid",
        "Linux broker hardening refuses root or missing user identity.",
      ),
    };

  const gid = readPositiveIdentity(seam?.getgid, process.getgid);
  const egid = readPositiveIdentity(seam?.getegid, process.getegid);
  if (gid === undefined || egid === undefined)
    return {
      ok: false,
      refusal: refused(
        "root-gid",
        "Linux broker hardening refuses root or missing group identity.",
      ),
    };

  const groups = seam?.getgroups ? seam.getgroups() : process.getgroups?.();
  if (
    groups === undefined ||
    groups.some((group) => !Number.isInteger(group) || group <= 0)
  )
    return {
      ok: false,
      refusal: refused(
        "root-group",
        "Linux broker hardening refuses root or missing supplementary groups.",
      ),
    };

  return { ok: true, uid, gid };
}

function clearDumpableAndAmbient(
  ffi: Extract<LinuxBrokerFfiLoadResult, { readonly ok: true }>["ffi"],
): LinuxBrokerHardeningResult | undefined {
  const setDumpable = ffi.prctl(linuxBrokerPrSetDumpable, 0n);
  if (setDumpable.kind !== "ok" || setDumpable.value !== 0)
    return refused(
      "dumpable-failed",
      "Linux broker hardening failed to clear PR_SET_DUMPABLE.",
    );

  const getDumpable = ffi.prctl(linuxBrokerPrGetDumpable, 0n);
  if (getDumpable.kind !== "ok" || getDumpable.value !== 0)
    return refused(
      "dumpable-failed",
      "Linux broker hardening could not verify PR_GET_DUMPABLE is 0.",
    );

  const clearAmbient = ffi.prctl(
    linuxBrokerPrCapAmbient,
    linuxBrokerPrCapAmbientClearAll,
    0n,
    0n,
    0n,
  );
  if (clearAmbient.kind !== "ok" || clearAmbient.value !== 0)
    return refused(
      "ambient-clear-failed",
      "Linux broker hardening failed to clear ambient capabilities.",
    );
  return undefined;
}

function clearInheritableCapabilities(
  ffi: Extract<LinuxBrokerFfiLoadResult, { readonly ok: true }>["ffi"],
): LinuxBrokerHardeningResult | undefined {
  const header = new Uint32Array([linuxBrokerCapabilityVersion3, 0]);
  const data = new Uint32Array(6);
  if (ffi.capget(header, data).kind !== "ok")
    return refused(
      "capget-failed",
      "Linux broker hardening failed to read process capabilities.",
    );

  header[0] = linuxBrokerCapabilityVersion3;
  header[1] = 0;
  data[2] = 0;
  data[5] = 0;
  if (ffi.capset(header, data).kind !== "ok")
    return refused(
      "capset-failed",
      "Linux broker hardening failed to clear inheritable capabilities.",
    );
  return undefined;
}

function verifyProcSelfStatus(
  seam: LinuxBrokerProcessSeam | undefined,
): LinuxBrokerHardeningResult | undefined {
  let statusText: string;
  try {
    statusText = seam?.readProcSelfStatus
      ? seam.readProcSelfStatus()
      : readFileSync("/proc/self/status", "utf8");
  } catch {
    return refused(
      "proc-status-unreadable",
      "Linux broker hardening could not read /proc/self/status.",
    );
  }

  const capAmb = parseHexStatusField(statusText, "CapAmb");
  const capInh = parseHexStatusField(statusText, "CapInh");
  if (capAmb === null || capInh === null)
    return refused(
      "proc-status-unreadable",
      "Linux broker hardening could not parse CapAmb and CapInh from /proc/self/status.",
    );

  if (capAmb !== 0n || capInh !== 0n)
    return refused(
      "capabilities-unverified",
      "Linux broker hardening observed non-zero CapAmb or CapInh after clearing.",
    );
  return undefined;
}

export function hardenLinuxBrokerProcess(
  seam?: LinuxBrokerProcessSeam,
): LinuxBrokerHardeningResult {
  const platform = seam?.platform ?? process.platform;
  if (platform !== "linux")
    return refused(
      "unsupported-platform",
      "Linux broker hardening requires Linux.",
    );

  const identity = checkProcessIdentity(seam);
  if (!identity.ok) return identity.refusal;

  const loaded = seam?.loadFfi ? seam.loadFfi() : loadLinuxBrokerFfi(platform);
  if (!loaded.ok)
    return refused(
      "dumpable-failed",
      `Linux broker hardening could not load libc: ${loaded.step}.`,
    );

  const failure =
    clearDumpableAndAmbient(loaded.ffi) ??
    clearInheritableCapabilities(loaded.ffi) ??
    verifyProcSelfStatus(seam);
  if (failure !== undefined) return failure;

  return {
    kind: "hardened",
    uid: identity.uid,
    gid: identity.gid,
    dumpable: 0,
    capAmbient: 0n,
    capInheritable: 0n,
  };
}
