import { terminalStatusOf } from "./terminal-status.ts";
import type { BlockedKind, TerminalStatusRun } from "./terminal-status.ts";

export type StatusHandle = {
  readonly working: (report?: {
    readonly message?: string;
    readonly progress?: number;
  }) => void;
  readonly blocked: (report: {
    readonly kind: BlockedKind;
    readonly message?: string;
  }) => void;
  readonly span: (segment: string) => StatusHandle;
  readonly clear: () => void;
};

const spanDepthLimit = 8;
const segmentLimitBytes = 32;
const illegalSegmentCharacter = /[^A-Za-z0-9_.+-]/gu;

const inert: StatusHandle = Object.freeze({
  working: () => undefined,
  blocked: () => undefined,
  span: () => inert,
  clear: () => undefined,
});

function wireSegment(raw: string): string {
  return raw.replace(illegalSegmentCharacter, "_").slice(0, segmentLimitBytes);
}

function fieldOf(report: unknown, key: string): unknown {
  return typeof report === "object" &&
    report !== null &&
    Object.hasOwn(report, key)
    ? Reflect.get(report, key)
    : undefined;
}

function handleFor(
  run: TerminalStatusRun,
  raw: readonly string[],
  id: readonly string[],
): StatusHandle {
  return Object.freeze({
    working: (report?: unknown) => {
      run.report({
        id,
        raw,
        value: "working",
        message: fieldOf(report, "message"),
        progress: fieldOf(report, "progress"),
      });
    },
    blocked: (report: unknown) => {
      run.report({
        id,
        raw,
        value: "blocked",
        kind: fieldOf(report, "kind"),
        message: fieldOf(report, "message"),
      });
    },
    span: (segment: unknown) =>
      typeof segment !== "string" || raw.length >= spanDepthLimit
        ? inert
        : handleFor(run, [...raw, segment], [...id, wireSegment(segment)]),
    clear: () => {
      run.report({ id, raw, value: "clear" });
    },
  });
}

export function terminalStatus(context: {
  readonly signal: AbortSignal;
}): StatusHandle {
  const signal: unknown = fieldOf(context, "signal");
  const run =
    signal instanceof AbortSignal ? terminalStatusOf(signal) : undefined;
  return run === undefined ? inert : handleFor(run, [], []);
}
