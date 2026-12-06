import { existsSync, writeFileSync } from "node:fs";
import {
  changing,
  command,
  contractFor,
  runProcess,
  station,
} from "../../../../kernel/src/kernel/index.ts";
import { menuAddon } from "../../../../kernel/src/addons/menu/index.ts";
import { stateAddon } from "../../../../kernel/src/addons/state/index.ts";
import {
  emptyInput,
  stationWords,
  unchanged,
} from "../../kernel-repair/shapes.ts";
import { allCauses, baseStations, menuCauses } from "../menu-helpers.ts";

function requiredEnvironment(name: string): string {
  const value = process.env[name];
  if (!value) throw new Error(`Missing required environment variable ${name}.`);
  return value;
}

const stateRoot = requiredEnvironment("MENU_TRANSACTION_STATE_ROOT");
const effectFile = requiredEnvironment("MENU_TRANSACTION_EFFECT_FILE");

const state = stateAddon({
  root: stateRoot,
  report: "doorway.pending",
});

const apply = changing({
  identity: "doorway.apply",
  route: ["apply"],
  summary: "Attempt a menu inside a transaction.",
  input: emptyInput,
  capabilities: { menu: true },
  notInteractiveCause: "DOMAIN_DOORWAY_NEEDS_TERMINAL",
  effectClass: "repository-local",
  effects: ["doorway.write"],
  ifNoResult: state.descriptor.ifNoResult,
  heldLockCause: "DOMAIN_DOORWAY_LOCK_HELD",
  unresolvedCaseCause: "DOMAIN_DOORWAY_UNRESOLVED",
  stations: [
    ...baseStations("doorway.apply"),
    station(allCauses, {
      ...stationWords,
      commandIdentity: "doorway.apply",
      causeCode: "SUCCESS_COMPLETED",
      trigger: "The change completed.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      independentObservable: "doorway.apply:completed",
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: "doorway.apply",
      causeCode: "DOMAIN_DOORWAY_FAILED",
      trigger: "The change failed.",
      repairAction: "Inspect the error and run again.",
      guidance: {
        next: { kind: "instruction", text: "Fix the handler and try again." },
      },
      independentObservable: "doorway.apply:failed",
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: "doorway.apply",
      causeCode: "DOMAIN_DOORWAY_LOCK_HELD",
      trigger: "Another run holds the coordination lock.",
      repairAction: "Wait for the other run to finish.",
      guidance: {
        handoff: {
          owner: "human",
          reason: "Wait for the other run to finish.",
          inspect: [{ kind: "instruction", text: "Check doorway pending." }],
        },
      },
      independentObservable: "doorway.apply:held",
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: "doorway.apply",
      causeCode: "DOMAIN_DOORWAY_UNRESOLVED",
      trigger: "An unfinished case blocks this scope.",
      repairAction: "Inspect doorway pending.",
      guidance: {
        handoff: {
          owner: "human",
          reason: "Inspect doorway pending before retrying.",
          inspect: [{ kind: "instruction", text: "Run doorway pending." }],
        },
      },
      independentObservable: "doorway.apply:unresolved",
    }),
  ],
  run: async (_input, context) => {
    let caught = "";
    const outcome = await state.transaction(
      context.state,
      {
        command: "doorway.apply",
        scope: { resources: [{ resource: "doorway", key: "process" }] },
      },
      async (transaction) => {
        const pendingMenu = context.menu.show({
          lines: ["Choose inside transaction:"],
          rows: [{ label: "alpha", value: "a" }],
        });
        try {
          await pendingMenu;
        } catch (error) {
          caught = error instanceof Error ? error.message : String(error);
          return;
        }
        await transaction.record(
          "doorway.write",
          () => {
            writeFileSync(effectFile, "recorded\n", "utf8");
            return Promise.resolve();
          },
          () => Promise.resolve(existsSync(effectFile)),
        );
      },
    );
    if (outcome.kind !== "ran")
      return context.result(
        {
          commandIdentity: "doorway.apply",
          causeCode: "DOMAIN_DOORWAY_LOCK_HELD",
        },
        { message: "Held.", data: null, effects: unchanged },
      );
    if (caught !== "")
      return context.result(
        {
          commandIdentity: "doorway.apply",
          causeCode: "DOMAIN_DOORWAY_FAILED",
        },
        { message: caught, data: null, transaction: outcome.proof },
      );
    return context.result(
      {
        commandIdentity: "doorway.apply",
        causeCode: "SUCCESS_COMPLETED",
      },
      { message: "Applied.", data: null, transaction: outcome.proof },
    );
  },
});

const pending = command({
  identity: "doorway.pending",
  route: ["pending"],
  summary: "Report unfinished cases.",
  input: emptyInput,
  capabilities: {},
  stations: [
    station(allCauses, {
      ...stationWords,
      commandIdentity: "doorway.pending",
      causeCode: "SUCCESS_UNCHANGED",
      trigger: "Unfinished cases reported.",
      repairAction: null,
      guidance: {
        next: {
          kind: "instruction",
          text: "Inspect any unfinished case before retrying.",
        },
      },
      independentObservable: "doorway.pending:reported",
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: "doorway.pending",
      causeCode: "DOMAIN_DOORWAY_FAILED",
      trigger: "The state report could not be read.",
      repairAction: "Inspect the state store before retrying.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Repair or initialize the state store and try again.",
        },
      },
      independentObservable: "doorway.pending:failed",
    }),
  ],
  run: (_input, context) => {
    const report = state.report();
    if (!report.ok)
      return context.result(
        {
          commandIdentity: "doorway.pending",
          causeCode: "DOMAIN_DOORWAY_FAILED",
        },
        {
          message: `State report failed: ${report.reason}.`,
          data: null,
          effects: unchanged,
        },
      );
    const unfinished = report.unfinished.map((entry) => entry.operationId);
    return context.result(
      {
        commandIdentity: "doorway.pending",
        causeCode: "SUCCESS_UNCHANGED",
      },
      {
        message: `Unfinished: ${String(unfinished.length)}.`,
        data: { unfinished },
        effects: unchanged,
      },
    );
  },
});

const contract = contractFor({
  cli: "doorway",
  commands: [apply, pending],
  causes: menuCauses,
  installedAddons: ["state", "menu"],
  state: state.descriptor,
});

await runProcess(contract, {
  addons: { menu: menuAddon() },
  emergencyRecord: state.emergencyRecord,
})(process.argv.slice(2));
