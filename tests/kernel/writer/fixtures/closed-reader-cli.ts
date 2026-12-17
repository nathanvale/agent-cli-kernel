import {
  command,
  commonCauses,
  contractFor,
  runProcess,
  station,
} from "../../../../kernel/src/kernel/index.ts";
import type { CauseTable } from "../../../../kernel/src/kernel/index.ts";

const unchangedEffects = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

const extraCauses = {
  DOMAIN_READER_REFUSED: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
  },
  SCHEMA_READER_REFUSED: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "schema",
    exitCode: 4,
    retryable: false,
    guidance: "next",
  },
  TRANSIENT_READER_REFUSED: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "transient",
    exitCode: 75,
    retryable: true,
    guidance: "next",
  },
  USAGE_READER_REFUSED: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "usage",
    exitCode: 2,
    retryable: false,
    guidance: "next",
  },
} as const satisfies CauseTable;

const allCauses = { ...commonCauses, ...extraCauses };

const stationByKind = {
  domain: "DOMAIN_READER_REFUSED",
  schema: "SCHEMA_READER_REFUSED",
  transient: "TRANSIENT_READER_REFUSED",
  usage: "USAGE_READER_REFUSED",
} as const;

type RefusalKind = keyof typeof stationByKind;

function refusalKindOf(raw: unknown): RefusalKind {
  if (
    raw === "domain" ||
    raw === "schema" ||
    raw === "transient" ||
    raw === "usage"
  )
    return raw;
  return "domain";
}

function sizeOf(raw: unknown): number {
  const parsed = Number(raw);
  return Number.isSafeInteger(parsed) && parsed >= 0 ? parsed : 0;
}

const big = command({
  identity: "cr.big",
  route: ["big"],
  summary: "Return a large payload.",
  input: {
    arguments: [],
    options: [
      {
        name: "--bytes",
        aliases: [],
        required: true,
        repeatable: false,
        value: {
          kind: "string",
          minLength: 1,
          maxLength: 32,
          choices: null,
          pattern: null,
        },
        summary: "Payload byte count.",
      },
    ],
    constraints: [],
    deadlineSupported: false,
    additionalArguments: false,
    additionalOptions: false,
  },
  capabilities: {},
  stations: [
    station(allCauses, {
      commandIdentity: "cr.big",
      causeCode: "SUCCESS_UNCHANGED",
      trigger: "Payload returned.",
      guidance: { next: { kind: "done" } },
      repairAction: null,
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "cr.big:returned",
    }),
  ],
  run: (input, context) => {
    const bytes = sizeOf(input["--bytes"]);
    return context.result(
      { commandIdentity: "cr.big", causeCode: "SUCCESS_UNCHANGED" },
      {
        message: "Payload returned.",
        data: { payload: "x".repeat(bytes) },
        effects: unchangedEffects,
      },
    );
  },
});

const refusalWords = {
  commandIdentity: "cr.refuse",
  trigger: "Refused by fixture.",
  repairAction: "Fix the condition and retry.",
  retryDelayPolicy: { kind: "none" },
  reachability: "required",
  unreachableRationale: null,
} as const;

const refuse = command({
  identity: "cr.refuse",
  route: ["refuse"],
  summary: "Return a large refusal.",
  input: {
    arguments: [],
    options: [
      {
        name: "--station",
        aliases: [],
        required: true,
        repeatable: false,
        value: {
          kind: "string",
          minLength: 1,
          maxLength: 32,
          choices: null,
          pattern: null,
        },
        summary: "Refusal station kind.",
      },
      {
        name: "--bytes",
        aliases: [],
        required: true,
        repeatable: false,
        value: {
          kind: "string",
          minLength: 1,
          maxLength: 32,
          choices: null,
          pattern: null,
        },
        summary: "Message byte count.",
      },
    ],
    constraints: [],
    deadlineSupported: false,
    additionalArguments: false,
    additionalOptions: false,
  },
  capabilities: {},
  stations: [
    station(allCauses, {
      ...refusalWords,
      causeCode: "DOMAIN_READER_REFUSED",
      guidance: { next: { kind: "instruction", text: "Inspect the cause." } },
      independentObservable: "cr.refuse:DOMAIN_READER_REFUSED",
    }),
    station(allCauses, {
      ...refusalWords,
      causeCode: "SCHEMA_READER_REFUSED",
      guidance: { next: { kind: "instruction", text: "Inspect the cause." } },
      independentObservable: "cr.refuse:SCHEMA_READER_REFUSED",
    }),
    station(allCauses, {
      ...refusalWords,
      causeCode: "TRANSIENT_READER_REFUSED",
      guidance: { next: { kind: "retry" } },
      retryDelayPolicy: {
        kind: "bounded",
        minimumMilliseconds: 10,
        maximumMilliseconds: 100,
      },
      independentObservable: "cr.refuse:TRANSIENT_READER_REFUSED",
    }),
    station(allCauses, {
      ...refusalWords,
      causeCode: "USAGE_READER_REFUSED",
      guidance: { next: { kind: "instruction", text: "Inspect the cause." } },
      independentObservable: "cr.refuse:USAGE_READER_REFUSED",
    }),
  ],
  run: (input, context) => {
    const kind = refusalKindOf(input["--station"]);
    const bytes = sizeOf(input["--bytes"]);
    return context.result(
      { commandIdentity: "cr.refuse", causeCode: stationByKind[kind] },
      {
        message: `Refused: ${"r".repeat(bytes)}`,
        data: null,
        effects: unchangedEffects,
        ...(kind === "transient" ? { retryDelayMilliseconds: 50 } : {}),
      },
    );
  },
});

export const closedReaderContract = contractFor({
  cli: "cr",
  commands: [big, refuse],
  causes: extraCauses,
});

if (import.meta.main) {
  await runProcess(closedReaderContract)(process.argv.slice(2));
}
