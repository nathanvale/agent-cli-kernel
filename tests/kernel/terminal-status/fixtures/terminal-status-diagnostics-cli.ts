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

const contract = contractFor({
  cli: "dxs",
  causes,
  commands: [quiet, refuse, record],
  installedAddons: ["diagnostics"],
});

await runProcess(contract, {
  addons: {
    diagnostics: diagnosticsAddon({
      cli: "dxs",
      environment: process.env,
      argv: process.argv.slice(2),
    }),
  },
})(process.argv.slice(2));
