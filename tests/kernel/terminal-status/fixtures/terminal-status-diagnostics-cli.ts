import { existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { diagnosticsAddon } from "../../../../kernel/src/addons/diagnostics/index.ts";
import {
  command,
  commonCauses,
  contractFor,
  runProcess,
  station,
} from "../../../../kernel/src/kernel/index.ts";
import type { CauseTable } from "../../../../kernel/src/kernel/index.ts";
import {
  emptyInput,
  refusedHandoff,
  stationWords,
  unchanged,
} from "../../kernel-repair/shapes.ts";
import { terminalStatus } from "agent-cli-kernel/terminal-status";

const causes = {
  ...commonCauses,
  DOMAIN_DXS_REFUSED: { ...refusedHandoff, guidance: "next" },
} as const satisfies CauseTable;

const quiet = command({
  identity: "dxs.quiet",
  route: ["quiet"],
  summary: "Succeed without recording diagnostics.",
  input: emptyInput,
  capabilities: { diagnostics: true },
  run: (_input, context) => {
    terminalStatus(context).working({ message: "Working quietly." });
    return context.result(
      { commandIdentity: "dxs.quiet", causeCode: "SUCCESS_UNCHANGED" },
      { message: "Quiet.", data: null, effects: unchanged },
    );
  },
});

const refuse = command({
  identity: "dxs.refuse",
  route: ["refuse"],
  summary: "Refuse without recording diagnostics.",
  input: emptyInput,
  capabilities: { diagnostics: true },
  stations: [
    station(causes, {
      ...stationWords,
      commandIdentity: "dxs.refuse",
      causeCode: "DOMAIN_DXS_REFUSED",
      trigger: "Refused.",
      independentObservable: "Item remains blocked.",
      repairAction: "Unblock item.",
      guidance: {
        next: { kind: "instruction", text: "Unblock item." },
      },
    }),
  ],
  run: (_input, context) => {
    terminalStatus(context).working({ message: "Checking." });
    return context.result(
      { commandIdentity: "dxs.refuse", causeCode: "DOMAIN_DXS_REFUSED" },
      { message: "Refused.", data: null, effects: unchanged },
    );
  },
});

const record = command({
  identity: "dxs.record",
  route: ["record"],
  summary: "Record once after reporting terminal status.",
  input: emptyInput,
  capabilities: { diagnostics: true },
  run: (_input, context) => {
    terminalStatus(context).working({ message: "Before record." });
    context.diagnostics.record("handler-step", { ok: true });
    terminalStatus(context).working({ message: "After record." });
    return context.result(
      { commandIdentity: "dxs.record", causeCode: "SUCCESS_UNCHANGED" },
      { message: "Recorded.", data: null, effects: unchanged },
    );
  },
});

const crashQuiet = command({
  identity: "dxs.crash-quiet",
  route: ["crash-quiet"],
  summary: "Crash without recording diagnostics.",
  input: emptyInput,
  capabilities: { diagnostics: true },
  run: async (_input, context) => {
    terminalStatus(context).working({ message: "Before crash." });
    setTimeout(() => {
      throw new Error("uncaught crash without handler record");
    }, 1);
    await new Promise(() => undefined);
    return context.result(
      { commandIdentity: "dxs.crash-quiet", causeCode: "SUCCESS_UNCHANGED" },
      { message: "Unreachable.", data: null, effects: unchanged },
    );
  },
});

const crashRecord = command({
  identity: "dxs.crash-record",
  route: ["crash-record"],
  summary: "Crash after recording diagnostics.",
  input: emptyInput,
  capabilities: { diagnostics: true },
  run: async (_input, context) => {
    terminalStatus(context).working({ message: "Before record." });
    context.diagnostics.record("handler-step", { ok: true });
    terminalStatus(context).working({ message: "After record." });
    process.nextTick(() => {
      throw new Error("uncaught crash with handler record");
    });
    await new Promise(() => undefined);
    return context.result(
      { commandIdentity: "dxs.crash-record", causeCode: "SUCCESS_UNCHANGED" },
      { message: "Unreachable.", data: null, effects: unchanged },
    );
  },
});

const contract = contractFor({
  cli: "dxs",
  causes,
  commands: [quiet, refuse, record, crashQuiet, crashRecord],
  installedAddons: ["diagnostics"],
});

function ownField(value: unknown, key: string): unknown {
  return typeof value === "object" &&
    value !== null &&
    Object.hasOwn(value, key)
    ? Reflect.get(value, key)
    : undefined;
}

function snapshotDiagnosticsAtEmergency(state: string): {
  readonly files: readonly string[];
  readonly events: readonly unknown[];
  readonly records: readonly {
    readonly seq: number;
    readonly event: unknown;
  }[];
} {
  const dir = join(state, "my-agent-dojo", "dxs", "diagnostics");
  if (!existsSync(dir)) return { files: [], events: [], records: [] };
  const files = readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  const first = files[0];
  if (first === undefined) return { files, events: [], records: [] };
  const entries = readFileSync(join(dir, first), "utf8")
    .split("\n")
    .filter((line) => line !== "")
    .map((line): unknown => JSON.parse(line));
  return {
    files,
    events: entries.map((entry): unknown => ownField(entry, "event")),
    records: entries.map((entry) => ({
      seq: Number(ownField(entry, "seq")),
      event: ownField(entry, "event"),
    })),
  };
}

const emergencyLedger = process.env["DXS_EMERGENCY_LEDGER"];

await runProcess(contract, {
  addons: {
    diagnostics: diagnosticsAddon({
      cli: "dxs",
      environment: process.env,
      argv: process.argv.slice(2),
    }),
  },
  ...(emergencyLedger !== undefined && emergencyLedger !== ""
    ? {
        emergencyRecord(facts) {
          const state = process.env["XDG_STATE_HOME"] ?? "";
          const snapshot = snapshotDiagnosticsAtEmergency(state);
          writeFileSync(
            emergencyLedger,
            JSON.stringify({ phase: facts.phase, ...snapshot }),
            "utf8",
          );
        },
      }
    : {}),
})(process.argv.slice(2));
