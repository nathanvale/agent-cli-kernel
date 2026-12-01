import {
  command,
  commonCauses,
  contractFor,
  station,
} from "../../../kernel/src/kernel/index.ts";
import type {
  ApprovalCapability,
  CauseTable,
  MenuCapability,
  RunAddon,
  RunSetup,
} from "../../../kernel/src/kernel/index.ts";
import type {
  PlainEnvelope,
  PlainRenderer,
} from "../../../kernel/src/kernel/declarations.ts";
import { menuAddon } from "../../../kernel/src/addons/menu/index.ts";
import {
  authority,
  resource,
} from "../../../kernel/src/kernel/validation/brands.ts";
import { record } from "../../../kernel/src/kernel/validation/primitives.ts";
import { inertState, stationWords } from "../kernel-repair/shapes.ts";

export const marker = "PL-MARKER";

const plOwnCauses = {
  DOMAIN_PL_CHECK_REFUSED: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
    carriesData: true,
  },
  DOMAIN_PL_CHECK_FAILED: {
    outcome: "failed",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
  },
  DOMAIN_PL_NEEDS_TERMINAL: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
  },
} as const satisfies CauseTable;
const plCauses = { ...commonCauses, ...plOwnCauses } as const;

const empty = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

const findings = [
  "  planets.3.name  unknown-moon",
  "  planets.5.mass  out-of-range",
] as const;

const text = <const Name extends string>(name: Name) =>
  ({
    name,
    aliases: [],
    summary: `Fixture ${name}.`,
    required: false,
    repeatable: false,
    value: {
      kind: "string",
      minLength: 1,
      maxLength: 20,
      choices: null,
      pattern: null,
    },
  }) as const;
const integer = <const Name extends string>(name: Name) =>
  ({
    name,
    aliases: [],
    summary: `Fixture ${name}.`,
    required: false,
    repeatable: false,
    value: { kind: "integer", minimum: 0, maximum: 200_000 },
  }) as const;
const input = {
  arguments: [],
  constraints: [],
  deadlineSupported: true,
  additionalArguments: false,
  additionalOptions: false,
} as const;

function numberOf(data: unknown, key: string): number {
  const value = record(data) ? data[key] : undefined;
  return typeof value === "number" ? value : 0;
}

function hostileLines(): readonly string[] {
  return [
    "  esc\u001b[31mred\u001b[0m",
    "cr\rlf\ntab\tnul\u0000end",
    "c1\u009bbidi‮zero​ls ps end",
    "    trailing   \u0007",
  ];
}

function badLines(kind: string): readonly string[];
function badLines(kind: string): unknown {
  switch (kind) {
    case "throws":
      throw new Error(`${marker} renderer fault`);
    case "promise":
      return Promise.resolve([marker]);
    case "rejects":
      return Promise.reject(new Error(marker));
    case "object":
      return { length: 1, 0: marker };
    default:
      return [marker, 7];
  }
}

const render: PlainRenderer = (envelope: PlainEnvelope) => {
  const data = envelope.result.data;
  const kind = record(data) && typeof data.kind === "string" ? data.kind : "";
  const width = numberOf(data, "width");
  switch (kind) {
    case "findings":
      return [...findings, `Next: fix every finding (${marker}).`];
    case "empty":
      return [];
    case "hostile":
      return hostileLines();
    case "long":
      return ["z".repeat(width)];
    case "many":
      return Array.from(
        { length: numberOf(data, "count") },
        (_, index) => `${String(index).padStart(width, "0")}`,
      );
    default:
      return badLines(kind);
  }
};

const words = <const Identity extends string>(
  identity: Identity,
  causeCode: string,
) => ({
  ...stationWords,
  commandIdentity: identity,
  causeCode,
  independentObservable: `${identity}:${causeCode}`,
});

function checkData(options: {
  readonly "--kind"?: string | undefined;
  readonly "--count"?: number | undefined;
  readonly "--width"?: number | undefined;
}) {
  return {
    kind: options["--kind"] ?? "findings",
    count: options["--count"] ?? 0,
    width: options["--width"] ?? 0,
  };
}

async function pause(outcome: string, signal: AbortSignal): Promise<void> {
  if (outcome === "throw") throw new Error(`${marker} handler fault`);
  if (outcome === "wait")
    await new Promise((resolve) => signal.addEventListener("abort", resolve));
}

const checkStations = [
  station(plCauses, {
    ...words("pl.check", "SUCCESS_UNCHANGED"),
    causeCode: "SUCCESS_UNCHANGED",
    trigger: "The check finished.",
    repairAction: null,
    guidance: { next: { kind: "done" } },
  }),
  station(plCauses, {
    ...words("pl.check", "DOMAIN_PL_CHECK_REFUSED"),
    causeCode: "DOMAIN_PL_CHECK_REFUSED",
    trigger: "The check found problems.",
    repairAction: "Fix every finding.",
    guidance: {
      next: { kind: "instruction", text: "Fix every finding." },
    },
  }),
  station(plCauses, {
    ...words("pl.check", "DOMAIN_PL_CHECK_FAILED"),
    causeCode: "DOMAIN_PL_CHECK_FAILED",
    trigger: "The check could not finish.",
    repairAction: "Run the check again.",
    guidance: {
      next: { kind: "instruction", text: "Run the check again." },
    },
  }),
  station(plCauses, {
    ...words("pl.check", "SCHEMA_INVALID_INPUT"),
    causeCode: "SCHEMA_INVALID_INPUT",
    trigger: "The fixture input was invalid.",
    repairAction: "Correct the input.",
    guidance: {
      next: { kind: "instruction", text: "Correct the input." },
    },
  }),
] as const;

function checkCommand(plain: PlainRenderer | undefined) {
  return command({
    identity: "pl.check",
    route: ["check"],
    summary: "Check fixture planets.",
    input: {
      ...input,
      options: [
        text("--outcome"),
        text("--kind"),
        integer("--count"),
        integer("--width"),
      ],
    },
    capabilities: {},
    plain,
    stations: checkStations,
    run: async (options, context) => {
      const outcome = options["--outcome"] ?? "success";
      const data = checkData(options);
      await pause(outcome, context.signal);
      if (outcome === "refuse")
        return context.result(
          { commandIdentity: "pl.check", causeCode: "DOMAIN_PL_CHECK_REFUSED" },
          { message: "The check found 2 findings.", data, effects: empty },
        );
      if (outcome === "fail")
        return context.result(
          { commandIdentity: "pl.check", causeCode: "DOMAIN_PL_CHECK_FAILED" },
          {
            message: "The check could not finish.",
            data: null,
            effects: empty,
          },
        );
      if (outcome === "schema")
        return context.result(
          { commandIdentity: "pl.check", causeCode: "SCHEMA_INVALID_INPUT" },
          {
            message: "The fixture input was invalid.",
            data: null,
            effects: empty,
          },
        );
      return context.result(
        { commandIdentity: "pl.check", causeCode: "SUCCESS_UNCHANGED" },
        {
          message: "Checked 8 planets: 2 findings.",
          data: outcome === "nan" ? { ...data, count: Number.NaN } : data,
          effects: empty,
        },
      );
    },
  });
}

function bareCommand(plain: PlainRenderer | undefined) {
  return command({
    identity: "pl.bare",
    route: ["bare"],
    summary: "Report with no declared stations.",
    input: { ...input, options: [] },
    capabilities: {},
    plain,
    run: (_options, context) =>
      context.result(
        { commandIdentity: "pl.bare", causeCode: "SUCCESS_UNCHANGED" },
        { message: "Bare report.", data: { kind: "findings" }, effects: empty },
      ),
  });
}

function guardedCommand(plain: PlainRenderer | undefined) {
  return command({
    identity: "pl.guarded",
    route: ["guarded"],
    summary: "Report behind approval.",
    input: { ...input, options: [] },
    capabilities: { approval: true },
    plain,
    approval: () => ({
      authority: authority("pl.owner"),
      resource: resource("pl.item"),
      resourceRevision: "1",
      effects: [],
      preview: "pl-preview",
    }),
    stations: [
      station(plCauses, {
        ...words("pl.guarded", "SUCCESS_UNCHANGED"),
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "The guarded report finished.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
      }),
    ],
    run: (_options, context) =>
      context.result(
        { commandIdentity: "pl.guarded", causeCode: "SUCCESS_UNCHANGED" },
        { message: "Guarded.", data: { kind: "findings" }, effects: empty },
      ),
  });
}

function menuCommand(plain: PlainRenderer | undefined) {
  return command({
    identity: "pl.pick",
    route: ["pick"],
    summary: "Pick a planet.",
    input: { ...input, options: [] },
    capabilities: { menu: true },
    notInteractiveCause: "DOMAIN_PL_NEEDS_TERMINAL",
    plain,
    stations: [
      station(plCauses, {
        ...words("pl.pick", "SUCCESS_UNCHANGED"),
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "A planet was picked.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
      }),
      station(plCauses, {
        ...words("pl.pick", "DOMAIN_PL_NEEDS_TERMINAL"),
        causeCode: "DOMAIN_PL_NEEDS_TERMINAL",
        trigger: "A terminal is required to pick.",
        repairAction: "Run in an interactive terminal.",
        guidance: {
          next: { kind: "instruction", text: "Run in a terminal." },
        },
      }),
    ],
    run: (_options, context) =>
      context.result(
        { commandIdentity: "pl.pick", causeCode: "SUCCESS_UNCHANGED" },
        { message: "Picked.", data: { kind: "findings" }, effects: empty },
      ),
  });
}

const denyApproval: RunAddon<ApprovalCapability> = {
  attach: () => ({
    capability: { check: () => Promise.resolve(false) },
    settle: () => Promise.resolve(true),
    killNow: () => undefined,
  }),
};

export function plainCli(withRenderer: boolean) {
  const plain = withRenderer ? render : undefined;
  const contract = contractFor({
    cli: "pl",
    commands: [
      checkCommand(plain),
      bareCommand(plain),
      guardedCommand(plain),
      menuCommand(plain),
    ],
    causes: plOwnCauses,
    state: inertState("pl"),
    installedAddons: ["state", "approval", "menu"],
  });
  const menu: RunAddon<MenuCapability> = menuAddon();
  const setup: RunSetup = { addons: { approval: denyApproval, menu } };
  return { contract, setup };
}
