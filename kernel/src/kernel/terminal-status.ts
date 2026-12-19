import { Buffer } from "node:buffer";
import { conceal, forms } from "../shared/secrets.ts";
import type { WriteResult } from "./process-types.ts";
import type { CommandStdio } from "./raw-passthrough.ts";
import type { Validation } from "./types.ts";
import { record } from "./validation/primitives.ts";

type StatusValue = "working" | "blocked" | "done" | "error" | "idle" | "clear";

export type BlockedKind = "question" | "auth" | "permission";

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

export type StatusReportRequest = {
  readonly id: readonly string[];
  readonly raw: readonly string[];
} & (
  | {
      readonly value: "working";
      readonly message?: unknown;
      readonly progress?: unknown;
    }
  | {
      readonly value: "blocked";
      readonly kind: unknown;
      readonly message?: unknown;
    }
  | { readonly value: "clear" }
);

export type StatusReportFields = Readonly<Record<string, string>>;

export type TerminalStatusRun = {
  readonly working: (route: readonly string[]) => void;
  readonly report: (request: StatusReportRequest) => void;
  readonly restoreWorking: () => void;
  readonly observe: (observer: (fields: StatusReportFields) => void) => void;
  readonly decide: (final: FinalStatus) => void;
  readonly finish: (
    final: FinalStatus,
    secrets: readonly string[] | undefined,
  ) => Promise<void>;
  readonly interrupt: () => Promise<void>;
};

const appPattern = /^[A-Za-z0-9_.+-]{1,32}$/;
const segmentPattern = /^[A-Za-z0-9_.+-]{1,32}$/;
const idSegmentLimit = 8;
const idLimitBytes = 128;
const controlCharacter = /\p{Cc}/gu;
const msgLimitBytes = 2048;
const titleLimitBytes = 192;
const opening = "\u001b]7501;";
const terminator = "\u001b\\";
const encodedKeys = new Set(["msg", "title"]);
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

function idOf(segments: readonly string[]): string | undefined {
  const id = segments.join("/");
  return segments.length > 0 &&
    segments.length <= idSegmentLimit &&
    segments.every((segment) => segmentPattern.test(segment)) &&
    encoder.encode(id).byteLength <= idLimitBytes
    ? id
    : undefined;
}

function blockedKindOf(kind: unknown): BlockedKind | undefined {
  return kind === "question" || kind === "auth" || kind === "permission"
    ? kind
    : undefined;
}

function textOf(message: unknown): string {
  return typeof message === "string" ? message : "";
}

function progressOf(progress: unknown): number | undefined {
  if (typeof progress !== "number" || Number.isNaN(progress)) return undefined;
  return Math.min(100, Math.max(0, Math.round(progress)));
}

function holdsSecret(
  span: { readonly raw: readonly string[]; readonly id: readonly string[] },
  secrets: readonly string[],
): boolean {
  const secretForms = forms(secrets);
  const shown = [
    ...span.raw,
    ...span.id,
    span.raw.join("/"),
    span.id.join("/"),
  ];
  return shown.some((text) => secretForms.some((form) => text.includes(form)));
}

function fieldText(
  text: string,
  secretForms: readonly string[],
  limitBytes: number,
): string {
  const neutral = conceal(text, secretForms).replace(controlCharacter, " ");
  return truncated(neutral, limitBytes);
}

type OpenSpan = { readonly raw: string };

type EncodedReport = {
  readonly text: string;
  readonly fields: StatusReportFields;
};

function statusReport(
  state: StatusValue,
  fields: {
    readonly id?: string;
    readonly kind?: BlockedKind;
    readonly progress?: number | undefined;
    readonly app: string | undefined;
    readonly title: string;
    readonly msg: string;
    readonly secrets: readonly string[] | undefined;
  },
): EncodedReport {
  const shown: Record<string, string> = { state };
  if (fields.id !== undefined) shown.id = fields.id;
  if (fields.kind !== undefined) shown.kind = fields.kind;
  if (fields.progress !== undefined) shown.progress = String(fields.progress);
  if (fields.app !== undefined) shown.app = fields.app;
  if (fields.secrets !== undefined) {
    const secretForms = forms(fields.secrets);
    if (fields.title !== "")
      shown.title = fieldText(fields.title, secretForms, titleLimitBytes);
    if (fields.msg !== "")
      shown.msg = fieldText(fields.msg, secretForms, msgLimitBytes);
  }
  const pairs = Object.entries(shown).map(([key, value]) =>
    encodedKeys.has(key)
      ? `${key}=${Buffer.from(value, "utf8").toString("base64")}`
      : `${key}=${value}`,
  );
  return {
    text: `${opening}${pairs.join(":")}${terminator}`,
    fields: Object.freeze(shown),
  };
}

function spanOf(
  request: StatusReportRequest,
  secrets: readonly string[] | undefined,
):
  | { readonly id: string; readonly top: string; readonly rawTop: string }
  | undefined {
  if (secrets === undefined || holdsSecret(request, secrets)) return undefined;
  const id = idOf(request.id);
  const [top] = request.id;
  const [rawTop] = request.raw;
  return id === undefined || top === undefined || rawTop === undefined
    ? undefined
    : { id, top, rawTop };
}

function openingReport(
  request: StatusReportRequest,
  fields: {
    readonly id?: string;
    readonly app: string | undefined;
    readonly title?: string;
    readonly secrets: readonly string[] | undefined;
  },
): EncodedReport | undefined {
  const shown = { ...fields, title: fields.title ?? "" };
  if (request.value === "working")
    return statusReport("working", {
      ...shown,
      progress: progressOf(request.progress),
      msg: textOf(request.message),
    });
  if (request.value !== "blocked") return undefined;
  const kind = blockedKindOf(request.kind);
  return kind === undefined
    ? undefined
    : statusReport("blocked", {
        ...shown,
        kind,
        msg: textOf(request.message),
      });
}

function spanClears(
  open: ReadonlyMap<string, OpenSpan>,
  app: string | undefined,
  secrets: readonly string[] | undefined,
): readonly EncodedReport[] {
  if (secrets === undefined) return [];
  return [...open]
    .filter(
      ([id, span]) => !holdsSecret({ raw: [span.raw], id: [id] }, secrets),
    )
    .map(([id]) =>
      statusReport("clear", { id, app, title: "", msg: "", secrets }),
    );
}

function reporter(options: {
  readonly cli: string;
  readonly secrets: () => readonly string[] | undefined;
  readonly write: (bytes: Uint8Array) => Promise<WriteResult>;
}): TerminalStatusRun {
  const app = appPattern.test(options.cli) ? options.cli : undefined;
  let phase: "ready" | "working" | "final" | "closed" | "interrupted" = "ready";
  let title = "";
  let rootWorking: { readonly msg: string; readonly progress?: number } = {
    msg: "",
  };
  const queuedSpans = new Map<string, OpenSpan>();
  const openSpans = new Map<string, OpenSpan>();
  const observers: ((fields: StatusReportFields) => void)[] = [];
  let written: Promise<unknown> = Promise.resolve();
  const notify = (reports: readonly EncodedReport[]): void => {
    for (const report of reports)
      for (const observer of observers)
        try {
          observer(report.fields);
        } catch {
          continue;
        }
  };
  const send = (
    reports: () => readonly EncodedReport[],
    sending: {
      readonly closes?: boolean;
      readonly cleared?: readonly [id: string, span: OpenSpan | undefined];
    } = {},
  ): Promise<void> => {
    const next = written
      .then((): Promise<unknown> | undefined => {
        if (phase === "interrupted") return undefined;
        if (sending.closes) phase = "closed";
        const [cleared, span] = sending.cleared ?? [];
        if (cleared !== undefined && openSpans.get(cleared) === span)
          openSpans.delete(cleared);
        const text = reports()
          .map((report) => report.text)
          .join("");
        return options.write(encoder.encode(text));
      })
      .catch(() => undefined);
    written = next;
    return next.then(() => undefined);
  };
  const queue = (
    report: EncodedReport,
    cleared?: readonly [id: string, span: OpenSpan | undefined],
  ): void => {
    notify([report]);
    void send(() => [report], cleared === undefined ? {} : { cleared });
  };
  const rootWorkingReport = (
    secrets: readonly string[] | undefined,
  ): EncodedReport =>
    statusReport("working", {
      app,
      title,
      msg: rootWorking.msg,
      progress: rootWorking.progress,
      secrets,
    });
  const rootReport = (request: StatusReportRequest): void => {
    const secrets = options.secrets();
    if (request.value === "working") {
      const progress = progressOf(request.progress);
      rootWorking = {
        msg: textOf(request.message),
        ...(progress === undefined ? {} : { progress }),
      };
      queue(rootWorkingReport(secrets));
      return;
    }
    const report = openingReport(request, { app, title, secrets });
    if (report !== undefined) queue(report);
  };
  const spanReport = (request: StatusReportRequest): void => {
    const secrets = options.secrets();
    const span = spanOf(request, secrets);
    if (span === undefined || secrets === undefined) return;
    const fields = { id: span.id, app, secrets };
    if (request.value === "clear") {
      const whole = request.id.length === 1;
      if (whole) queuedSpans.delete(span.top);
      queue(
        statusReport("clear", { ...fields, title: "", msg: "" }),
        whole ? [span.top, openSpans.get(span.top)] : undefined,
      );
      return;
    }
    const report = openingReport(request, fields);
    if (report === undefined) return;
    const open: OpenSpan = { raw: span.rawTop };
    queuedSpans.set(span.top, open);
    openSpans.set(span.top, open);
    queue(report);
  };
  const finalReport = (
    final: FinalStatus,
    secrets: readonly string[] | undefined,
  ): EncodedReport =>
    statusReport(final.value, {
      app,
      title,
      msg: final.value === "error" ? final.message : "",
      secrets,
    });
  return {
    working(route) {
      if (phase !== "ready") return;
      phase = "working";
      title = route.join(" ");
      queue(rootWorkingReport(options.secrets()));
    },
    report(request) {
      if (phase !== "working") return;
      if (request.id.length === 0) {
        if (request.value !== "clear") rootReport(request);
        return;
      }
      spanReport(request);
    },
    restoreWorking() {
      if (phase !== "working") return;
      queue(rootWorkingReport(options.secrets()));
    },
    observe(observer) {
      observers.push(observer);
    },
    decide(final) {
      if (phase !== "working") return;
      phase = "final";
      const secrets = options.secrets();
      notify([
        ...spanClears(queuedSpans, app, secrets),
        finalReport(final, secrets),
      ]);
    },
    finish(final, secrets) {
      if (phase !== "working" && phase !== "final") {
        if (phase === "ready") phase = "closed";
        return Promise.resolve();
      }
      phase = "final";
      return send(
        () => [
          ...spanClears(openSpans, app, secrets),
          finalReport(final, secrets),
        ],
        { closes: true },
      );
    },
    interrupt() {
      if (phase === "closed" || phase === "interrupted")
        return Promise.resolve();
      const started = phase === "working" || phase === "final";
      phase = "interrupted";
      if (!started) return Promise.resolve();
      return Promise.resolve()
        .then(() => {
          const secrets = options.secrets();
          const reports = [
            ...spanClears(openSpans, app, secrets),
            statusReport("idle", { app, title, msg: "", secrets }),
          ];
          notify(reports);
          return options.write(
            encoder.encode(reports.map((report) => report.text).join("")),
          );
        })
        .then(
          () => undefined,
          () => undefined,
        );
    },
  };
}

export function openTerminalStatus(options: {
  readonly signal: AbortSignal;
  readonly gate: StatusGate;
  readonly cli: string;
  readonly secrets: () => readonly string[] | undefined;
  readonly write: (bytes: Uint8Array) => Promise<WriteResult>;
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
