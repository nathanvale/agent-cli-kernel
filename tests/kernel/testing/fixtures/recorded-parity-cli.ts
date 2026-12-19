import {
  type CauseTable,
  command,
  commonCauses,
  contractFor,
  runProcess,
  station,
  unchangedEffects,
} from "agent-cli-kernel";

const causes = {
  ...commonCauses,
  DOMAIN_PARITY_MISSING: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
  },
} as const satisfies CauseTable;

const items = ["alpha", "beta", "gamma"] as const;

const listCommand = command({
  identity: "parity.list",
  route: ["list"],
  summary: "List recorded parity items.",
  input: {
    arguments: [],
    options: [
      {
        name: "--limit",
        aliases: [],
        summary: "Maximum number of items to include.",
        required: false,
        repeatable: false,
        value: { kind: "integer", minimum: 1, maximum: 3 },
      },
      {
        name: "--label",
        aliases: [],
        summary: "Label printed ahead of the items.",
        required: false,
        repeatable: false,
        value: {
          kind: "string",
          minLength: 1,
          maxLength: 64,
          choices: null,
          pattern: null,
        },
      },
    ],
    constraints: [],
    deadlineSupported: false,
    additionalArguments: false,
    additionalOptions: false,
  },
  capabilities: {},
  plain: (envelope) => {
    const data = envelope.result.data;
    if (typeof data !== "object" || data === null) return [];
    const label: unknown = Reflect.get(data, "label");
    const listed: unknown = Reflect.get(data, "items");
    const rows = Array.isArray(listed)
      ? listed.map((item) => `  ${String(item)}`)
      : [];
    return typeof label === "string" ? [`label: ${label}`, ...rows] : rows;
  },
  run: (input, context) => {
    const limit = typeof input["--limit"] === "number" ? input["--limit"] : 3;
    const label =
      typeof input["--label"] === "string" ? input["--label"] : null;
    const selected = items.slice(0, limit);
    return context.result(
      { commandIdentity: "parity.list", causeCode: "SUCCESS_UNCHANGED" },
      {
        message: `${String(selected.length)} items.`,
        data: { label, items: selected },
        effects: unchangedEffects,
      },
    );
  },
});

const showCommand = command({
  identity: "parity.show",
  route: ["show"],
  summary: "Show one recorded parity item by identifier.",
  input: {
    arguments: [],
    options: [
      {
        name: "--id",
        aliases: [],
        summary: "Identifier of the item to show.",
        required: true,
        repeatable: false,
        value: {
          kind: "string",
          minLength: 1,
          maxLength: 32,
          choices: null,
          pattern: null,
        },
      },
    ],
    constraints: [],
    deadlineSupported: false,
    additionalArguments: false,
    additionalOptions: false,
  },
  capabilities: {},
  stations: [
    station(causes, {
      commandIdentity: "parity.show",
      causeCode: "SUCCESS_UNCHANGED",
      trigger: "The named item exists.",
      guidance: { next: { kind: "done" } },
      repairAction: null,
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "parity.show:found",
    }),
    station(causes, {
      commandIdentity: "parity.show",
      causeCode: "DOMAIN_PARITY_MISSING",
      trigger: "No item matches the identifier.",
      guidance: {
        next: { kind: "command", command: "parity.list", args: [] },
      },
      repairAction: "Run parity list to see valid identifiers.",
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "parity.show:missing",
    }),
  ],
  run: (input, context) => {
    const id = String(input["--id"]);
    if (!items.some((item) => item === id))
      return context.result(
        {
          commandIdentity: "parity.show",
          causeCode: "DOMAIN_PARITY_MISSING",
        },
        {
          message: `No item named ${id}.`,
          data: null,
          effects: unchangedEffects,
        },
      );
    return context.result(
      { commandIdentity: "parity.show", causeCode: "SUCCESS_UNCHANGED" },
      {
        message: `Item ${id}.`,
        data: { id },
        effects: unchangedEffects,
      },
    );
  },
});

export const recordedParityContract = contractFor({
  cli: "parity",
  version: "1.0.0",
  causes,
  commands: [listCommand, showCommand],
});

if (import.meta.main)
  await runProcess(recordedParityContract)(process.argv.slice(2));
