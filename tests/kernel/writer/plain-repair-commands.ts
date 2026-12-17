import {
  command,
  commonCauses,
  contractFor,
  station,
  stationDefaults,
} from "../../../kernel/src/kernel/index.ts";
import type { CauseTable } from "../../../kernel/src/kernel/index.ts";

const ownCauses = {
  DOMAIN_PR_UNKNOWN_PLANET: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
  },
  DOMAIN_PR_MULTILINE_REPAIR: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
  },
  DOMAIN_PR_FAILED: {
    outcome: "failed",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
  },
} as const satisfies CauseTable;

const causes = { ...commonCauses, ...ownCauses } as const;

const emptyEffects = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

const modeOption = {
  name: "--mode",
  aliases: [],
  summary: "Select the result mode.",
  required: false,
  repeatable: false,
  value: {
    kind: "string",
    minLength: 1,
    maxLength: 32,
    choices: [
      "ok",
      "refuse",
      "refuse-with-repair",
      "refuse-leading-repair",
      "refuse-lowercase-repair",
      "refuse-multiline",
      "fail-domain",
      "fail-internal",
    ],
    pattern: null,
  },
} as const;

export function plainRepairContract() {
  const show = command({
    identity: "pr.show",
    route: ["show"],
    summary: "Show a planet.",
    input: {
      arguments: [],
      options: [modeOption],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: {},
    stations: [
      station(causes, {
        ...stationDefaults,
        commandIdentity: "pr.show",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "The planet is known.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "pr.show:ok",
      }),
      station(causes, {
        ...stationDefaults,
        commandIdentity: "pr.show",
        causeCode: "DOMAIN_PR_UNKNOWN_PLANET",
        trigger: "The planet is unknown.",
        repairAction: "Run pr list to see known planets.",
        guidance: { next: { kind: "instruction", text: "Run pr list." } },
        independentObservable: "pr.show:unknown",
      }),
      station(causes, {
        ...stationDefaults,
        commandIdentity: "pr.show",
        causeCode: "DOMAIN_PR_MULTILINE_REPAIR",
        trigger: "The planet needs a two-step repair.",
        repairAction: "First check the list.\n  Then pass mars.\r\n\tDone.",
        guidance: { next: { kind: "instruction", text: "Pass mars." } },
        independentObservable: "pr.show:multiline",
      }),
      station(causes, {
        ...stationDefaults,
        commandIdentity: "pr.show",
        causeCode: "DOMAIN_PR_FAILED",
        trigger: "The planet check failed.",
        repairAction: "Check the planet catalog and run pr show again.",
        guidance: { next: { kind: "instruction", text: "Retry pr show." } },
        independentObservable: "pr.show:failed",
      }),
    ],
    run(input, context) {
      const mode = input["--mode"] ?? "ok";
      switch (mode) {
        case "refuse":
          return context.result(
            {
              commandIdentity: "pr.show",
              causeCode: "DOMAIN_PR_UNKNOWN_PLANET",
            },
            {
              message: "No planet named pluto.",
              data: null,
              effects: emptyEffects,
            },
          );
        case "refuse-with-repair":
          return context.result(
            {
              commandIdentity: "pr.show",
              causeCode: "DOMAIN_PR_UNKNOWN_PLANET",
            },
            {
              message: "No planet named pluto. Repair: pass mars or earth.",
              data: null,
              effects: emptyEffects,
            },
          );
        case "refuse-leading-repair":
          return context.result(
            {
              commandIdentity: "pr.show",
              causeCode: "DOMAIN_PR_UNKNOWN_PLANET",
            },
            {
              message: "Repair: pass mars or earth.",
              data: null,
              effects: emptyEffects,
            },
          );
        case "refuse-lowercase-repair":
          return context.result(
            {
              commandIdentity: "pr.show",
              causeCode: "DOMAIN_PR_UNKNOWN_PLANET",
            },
            {
              message: "No planet named pluto. repair: pass mars.",
              data: null,
              effects: emptyEffects,
            },
          );
        case "refuse-multiline":
          return context.result(
            {
              commandIdentity: "pr.show",
              causeCode: "DOMAIN_PR_MULTILINE_REPAIR",
            },
            {
              message: "Planet lookup refused.",
              data: null,
              effects: emptyEffects,
            },
          );
        case "fail-domain":
          return context.result(
            { commandIdentity: "pr.show", causeCode: "DOMAIN_PR_FAILED" },
            {
              message: "Catalog lookup failed.",
              data: null,
              effects: emptyEffects,
            },
          );
        case "fail-internal":
          throw new Error("Simulated internal fault.");
        default:
          return context.result(
            { commandIdentity: "pr.show", causeCode: "SUCCESS_UNCHANGED" },
            {
              message: "mars has 2 moons.",
              data: { planet: "mars", moons: 2 },
              effects: emptyEffects,
            },
          );
      }
    },
  });

  return contractFor({
    cli: "pr",
    causes,
    commands: [show],
  });
}
