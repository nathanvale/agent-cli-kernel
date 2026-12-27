import { randomBytes } from "node:crypto";
import { lstatSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { isAbsolute, join } from "node:path";

export const lateFailureGuardOffVariable =
  "FAULT_REPLAY_LATE_FAILURE_GUARD_OFF";
export const lateFailureGuardPath = "tests/support/late-failure-guard.ts";

const tokenPattern = /^[0-9a-f]{32}$/;

export type ReplayGuardLease = {
  readonly env: Readonly<Record<string, string>>;
  readonly release: () => void;
};

export function createReplayGuardLease(folder: string): ReplayGuardLease {
  const token = randomBytes(16).toString("hex");
  const leasePath = join(folder, `late-failure-guard-${token}.lease`);
  writeFileSync(leasePath, token, { mode: 0o600 });
  return {
    env: { [lateFailureGuardOffVariable]: `${token}:${leasePath}` },
    release: () => {
      rmSync(leasePath, { force: true });
    },
  };
}

export function isReplayGuardOff(
  env: Readonly<Record<string, string | undefined>>,
): boolean {
  const raw = Object.hasOwn(env, lateFailureGuardOffVariable)
    ? env[lateFailureGuardOffVariable]
    : undefined;
  if (typeof raw !== "string" || raw === "") return false;
  const separator = raw.indexOf(":");
  if (separator === -1) return false;
  const token = raw.slice(0, separator);
  const leasePath = raw.slice(separator + 1);
  if (!tokenPattern.test(token) || !isAbsolute(leasePath)) return false;
  const stat = lstatSync(leasePath, { throwIfNoEntry: false });
  if (stat === undefined || !stat.isFile()) return false;
  try {
    return readFileSync(leasePath, "utf8") === token;
  } catch {
    return false;
  }
}
