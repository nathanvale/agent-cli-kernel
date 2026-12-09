import {
  closeSync,
  constants,
  fstatSync,
  lstatSync,
  openSync,
  readSync,
} from "node:fs";
import type { Stats } from "node:fs";

export function at(value: unknown, ...names: readonly string[]): unknown {
  return names.reduce<unknown>(
    (current, name) =>
      typeof current === "object" &&
      current !== null &&
      Object.hasOwn(current, name)
        ? Reflect.get(current, name)
        : undefined,
    value,
  );
}

export function parsedJson(text: string): unknown {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed;
  } catch {
    return undefined;
  }
}

export const evidenceBytesLimit = 134_217_728;

export type FileRead =
  | { readonly kind: "missing" }
  | { readonly kind: "read"; readonly bytes: Buffer; readonly stats: Stats }
  | { readonly kind: "unreadable"; readonly reason: string };

function failureReason(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function lstatSafe(
  path: string,
):
  | { readonly kind: "ok"; readonly stats: Stats }
  | { readonly kind: "missing" }
  | { readonly kind: "error"; readonly reason: string } {
  try {
    return { kind: "ok", stats: lstatSync(path) };
  } catch (error) {
    return errorCode(error) === "ENOENT"
      ? { kind: "missing" }
      : { kind: "error", reason: failureReason(error) };
  }
}

export function readRealDirectory(
  label: string,
  folder: string,
):
  | { readonly kind: "directory"; readonly stats: Stats }
  | { readonly kind: "missing" }
  | { readonly kind: "invalid"; readonly reason: string } {
  const stat = lstatSafe(folder);
  if (stat.kind === "missing") return { kind: "missing" };
  if (stat.kind === "error")
    return {
      kind: "invalid",
      reason: `Cannot stat ${folder}: ${stat.reason}`,
    };
  if (stat.stats.isSymbolicLink() || !stat.stats.isDirectory())
    return {
      kind: "invalid",
      reason: `${label} ${folder} is not a real directory.`,
    };
  return { kind: "directory", stats: stat.stats };
}

function overLimit(path: string, limit: number): FileRead {
  return {
    kind: "unreadable",
    reason: `${path} exceeded ${String(limit)} bytes while reading`,
  };
}

function readOpened(
  descriptor: number,
  path: string,
  limit: number,
  seam?: { readonly afterStat?: () => void },
): FileRead {
  const stats = fstatSync(descriptor);
  if (!stats.isFile())
    return { kind: "unreadable", reason: `${path} is not a regular file` };
  if (stats.size > limit)
    return {
      kind: "unreadable",
      reason: `${path} is ${String(stats.size)} bytes, over ${String(limit)}`,
    };
  seam?.afterStat?.();
  let buffer = Buffer.alloc(Math.min(stats.size, limit) + 1);
  let filled = 0;
  for (;;) {
    if (filled === buffer.byteLength) {
      if (filled > limit) return overLimit(path, limit);
      const grown = Buffer.alloc(limit + 1);
      buffer.copy(grown, 0, 0, filled);
      buffer = grown;
    }
    const got = readSync(
      descriptor,
      buffer,
      filled,
      buffer.byteLength - filled,
      null,
    );
    if (got === 0)
      return { kind: "read", bytes: buffer.subarray(0, filled), stats };
    filled += got;
  }
}

function readFile(
  path: string,
  limit: number,
  follow: boolean,
  seam?: { readonly afterStat?: () => void },
): FileRead {
  const noFollow = follow ? 0 : (constants.O_NOFOLLOW ?? 0);
  let descriptor: number;
  try {
    descriptor = openSync(
      path,
      constants.O_RDONLY | constants.O_NONBLOCK | noFollow,
    );
  } catch (error) {
    if (errorCode(error) === "ENOENT") return { kind: "missing" };
    if (!follow && errorCode(error) === "ELOOP")
      return { kind: "unreadable", reason: `${path} is a symbolic link` };
    return { kind: "unreadable", reason: failureReason(error) };
  }
  try {
    return readOpened(descriptor, path, limit, seam);
  } catch (error) {
    return { kind: "unreadable", reason: failureReason(error) };
  } finally {
    closeSync(descriptor);
  }
}

function readRegularFile(path: string, limit: number): FileRead {
  return readFile(path, limit, true);
}

export function readRegularFileNoFollow(
  path: string,
  limit: number,
  seam?: { readonly afterStat?: () => void },
): FileRead {
  return readFile(path, limit, false, seam);
}

export type JsonRead =
  | { readonly kind: "missing" }
  | { readonly kind: "read"; readonly value: unknown }
  | { readonly kind: "unreadable"; readonly reason: string };

function errorCode(error: unknown): unknown {
  return at(error, "code");
}

export type JsonParse =
  | { readonly kind: "read"; readonly value: unknown }
  | { readonly kind: "unreadable"; readonly reason: string };

export function parseJson(path: string, text: string): JsonParse {
  try {
    const value: unknown = JSON.parse(text);
    return { kind: "read", value };
  } catch (error) {
    return {
      kind: "unreadable",
      reason: `${path} is not JSON: ${failureReason(error)}`,
    };
  }
}

export function readJsonFile(
  path: string,
  limit = evidenceBytesLimit,
): JsonRead {
  const file = readRegularFile(path, limit);
  if (file.kind !== "read") return file;
  return parseJson(path, file.bytes.toString("utf8"));
}

export function listOf(value: unknown): readonly unknown[] {
  return Array.isArray(value) ? Array.from(value, (item: unknown) => item) : [];
}
