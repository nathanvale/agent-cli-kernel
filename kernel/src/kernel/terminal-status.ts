import { Buffer } from "node:buffer";
import { conceal, forms } from "../shared/secrets.ts";
import type { CommandStdio } from "./raw-passthrough.ts";
import type { Validation } from "./types.ts";
import { record } from "./validation/primitives.ts";

type StatusValue = "working" | "blocked" | "done" | "error" | "idle" | "clear";

export type StatusGate = {
  readonly entry: "process" | "in-process";
  readonly stderrIsTerminal: boolean;
  readonly machineOutput: boolean;
  readonly stdio: CommandStdio;
  readonly optOut: string | undefined;
};

export type FinalStatus =
  | { readonly value: "done" }
  | { readonly value: "error"; readonly message: string };

export const runFailed: FinalStatus = { value: "error", message: "run failed" };

export type TerminalStatusRun = {
  readonly working: (route: readonly string[]) => void;
  readonly finish: (
    final: FinalStatus,
    secrets: readonly string[] | undefined,
  ) => Promise<void>;
};

const appPattern = /^[A-Za-z0-9_.+-]{1,32}$/;
const controlCharacter = /\p{Cc}/gu;
const msgLimitBytes = 2048;
const titleLimitBytes = 192;
const opening = "\u001b]7501;";
const terminator = "\u001b\\";
const encoder = new TextEncoder();
const runs = new WeakMap<AbortSignal, TerminalStatusRun>();

function gateOpen(gate: StatusGate): boolean {
  return (
    gate.entry === "process" &&
    gate.stderrIsTerminal &&
    !gate.machineOutput &&
    gate.stdio !== "raw-passthrough" &&
    (gate.optOut === undefined || gate.optOut === "")
  );
}

function truncated(text: string, limitBytes: number): string {
  let kept = "";
  let used = 0;
  for (const point of text) {
    const size = encoder.encode(point).byteLength;
    if (used + size > limitBytes) break;
    used += size;
    kept += point;
  }
  return kept;
}

function fieldValue(
  text: string,
  secretForms: readonly string[],
  limitBytes: number,
): string {
  const neutral = conceal(text, secretForms).replace(controlCharacter, " ");
  return Buffer.from(truncated(neutral, limitBytes), "utf8").toString("base64");
}

function statusReport(
  state: StatusValue,
  fields: {
    readonly app: string | undefined;
    readonly title: string;
    readonly msg: string;
    readonly secrets: readonly string[] | undefined;
  },
): string {
  const pairs = [`state=${state}`];
  if (fields.app !== undefined) pairs.push(`app=${fields.app}`);
  if (fields.secrets !== undefined) {
    const secretForms = forms(fields.secrets);
    if (fields.title !== "")
      pairs.push(
        `title=${fieldValue(fields.title, secretForms, titleLimitBytes)}`,
      );
    if (fields.msg !== "")
      pairs.push(`msg=${fieldValue(fields.msg, secretForms, msgLimitBytes)}`);
  }
  return `${opening}${pairs.join(":")}${terminator}`;
}

function reporter(options: {
  readonly cli: string;
  readonly secrets: () => readonly string[] | undefined;
  readonly write: (bytes: Uint8Array) => Promise<boolean>;
}): TerminalStatusRun {
  const app = appPattern.test(options.cli) ? options.cli : undefined;
  let phase: "ready" | "working" | "closed" = "ready";
  let title = "";
  let written: Promise<unknown> = Promise.resolve();
  const send = (
    state: StatusValue,
    msg: string,
    secrets: readonly string[] | undefined,
  ): Promise<void> => {
    const report = statusReport(state, { app, title, msg, secrets });
    const next = written
      .then(() => options.write(encoder.encode(report)))
      .catch(() => false);
    written = next;
    return next.then(() => undefined);
  };
  return {
    working(route) {
      if (phase !== "ready") return;
      phase = "working";
      title = route.join(" ");
      void send("working", "", options.secrets());
    },
    finish(final, secrets) {
      const started = phase === "working";
      phase = "closed";
      if (!started) return Promise.resolve();
      return send(
        final.value,
        final.value === "error" ? final.message : "",
        secrets,
      );
    },
  };
}

export function openTerminalStatus(options: {
  readonly signal: AbortSignal;
  readonly gate: StatusGate;
  readonly cli: string;
  readonly secrets: () => readonly string[] | undefined;
  readonly write: (bytes: Uint8Array) => Promise<boolean>;
}): void {
  if (gateOpen(options.gate)) runs.set(options.signal, reporter(options));
}

export function terminalStatusOf(
  signal: AbortSignal,
): TerminalStatusRun | undefined {
  return runs.get(signal);
}

export function finalStatusOf(candidate: Validation<unknown>): FinalStatus {
  if (!candidate.ok || !record(candidate.value)) return runFailed;
  const { message, result } = candidate.value;
  const outcome = record(result) ? result.outcome : undefined;
  if (outcome === "success") return { value: "done" };
  if (
    (outcome === "refused" || outcome === "failed") &&
    typeof message === "string"
  )
    return { value: "error", message };
  return runFailed;
}
