import { writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { diagnosticsAddon } from "../../../../kernel/src/addons/diagnostics/index.ts";
import {
  callerProgramDisclosure,
  programDetails,
  programsAddon,
} from "../../../../kernel/src/addons/programs/index.ts";
import { stateAddon } from "../../../../kernel/src/addons/state/index.ts";
import {
  type CauseTable,
  changing,
  command,
  commonCauses,
  contractFor,
  type ProgramRequest,
  type ProgramResult,
  runProcess,
  station,
} from "../../../../kernel/src/kernel/index.ts";
import {
  emptyInput,
  refusedHandoff,
  unchanged,
} from "../../kernel-repair/shapes.ts";
import { errorSnapshot } from "./error-snapshot.ts";

const bounds = {
  timeoutMilliseconds: 5_000,
  outputLimitBytes: 16_384,
  shutdownMilliseconds: 500,
} as const;

const causes = {
  ...commonCauses,
  DOMAIN_UG_HELD: refusedHandoff,
  DOMAIN_UG_UNRESOLVED: refusedHandoff,
  DOMAIN_UG_UNCONFIRMED: {
    outcome: "failed",
    transactionState: "unknown",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "handoff",
  },
} as const satisfies CauseTable;

const state = stateAddon({
  root: join(dirname(process.cwd()), "state"),
  report: "ug.pending",
});

const probeInput = {
  ...emptyInput,
  options: [
    {
      name: "--id-flag",
      aliases: [],
      summary: "Flag passed to /usr/bin/id.",
      required: true,
      repeatable: false,
      value: {
        kind: "string" as const,
        minLength: 1,
        maxLength: 8,
        choices: ["-u", "-g", "-G"] as const,
        pattern: null,
      },
    },
    {
      name: "--uid-mode",
      aliases: [],
      summary: "UID field mode.",
      required: false,
      repeatable: false,
      value: {
        kind: "string" as const,
        minLength: 1,
        maxLength: 16,
        choices: ["omitted", "undefined", "number", "raw"] as const,
        pattern: null,
      },
    },
    {
      name: "--uid-value",
      aliases: [],
      summary: "UID value string.",
      required: false,
      repeatable: false,
      value: {
        kind: "string" as const,
        minLength: 1,
        maxLength: 128,
        choices: null,
        pattern: null,
      },
    },
    {
      name: "--gid-mode",
      aliases: [],
      summary: "GID field mode.",
      required: false,
      repeatable: false,
      value: {
        kind: "string" as const,
        minLength: 1,
        maxLength: 16,
        choices: ["omitted", "undefined", "number", "raw"] as const,
        pattern: null,
      },
    },
    {
      name: "--gid-value",
      aliases: [],
      summary: "GID value string.",
      required: false,
      repeatable: false,
      value: {
        kind: "string" as const,
        minLength: 1,
        maxLength: 128,
        choices: null,
        pattern: null,
      },
    },
    {
      name: "--snapshot-file",
      aliases: [],
      summary: "Path to write failure snapshot JSON.",
      required: false,
      repeatable: false,
      value: {
        kind: "string" as const,
        minLength: 1,
        maxLength: 4096,
        choices: null,
        pattern: null,
      },
    },
  ],
} as const;

function stringField(
  input: Readonly<Record<string, unknown>>,
  name: string,
): string | undefined {
  const value = input[name];
  return typeof value === "string" ? value : undefined;
}

function buildProbe(
  input: Readonly<Record<string, unknown>>,
): Record<string, unknown> {
  const flag = stringField(input, "--id-flag") ?? "-u";
  const uidMode = stringField(input, "--uid-mode") ?? "omitted";
  const uidValue = stringField(input, "--uid-value");
  const gidMode = stringField(input, "--gid-mode") ?? "omitted";
  const gidValue = stringField(input, "--gid-value");

  const base: Record<string, unknown> = {
    executable: cli.boundary.path("/usr/bin/id"),
    args: [flag],
    ...bounds,
  };

  if (uidMode === "undefined") base.uid = undefined;
  else if (uidMode === "number" && uidValue !== undefined)
    base.uid = Number(uidValue);
  else if (uidMode === "raw" && uidValue !== undefined) base.uid = uidValue;

  if (gidMode === "undefined") base.gid = undefined;
  else if (gidMode === "number" && gidValue !== undefined)
    base.gid = Number(gidValue);
  else if (gidMode === "raw" && gidValue !== undefined) base.gid = gidValue;

  return base;
}

function payload(result: unknown) {
  if (typeof result !== "object" || result === null)
    throw new Error("Unexpected program result shape.");
  const stdout: unknown = Reflect.get(result, "stdout");
  const stderr: unknown = Reflect.get(result, "stderr");
  const exitCode: unknown = Reflect.get(result, "exitCode");
  if (
    typeof stdout !== "string" ||
    typeof stderr !== "string" ||
    !(typeof exitCode === "number" || exitCode === null)
  )
    throw new Error("Unexpected program result shape.");
  const rawInfo: unknown = Reflect.apply(programDetails, undefined, [result]);
  return {
    refused: false,
    stdout,
    stderr,
    exitCode,
    rawDetails: JSON.stringify(rawInfo ?? null),
  };
}

async function runStart(
  starter: (request: ProgramRequest) => Promise<ProgramResult>,
  receiver: unknown,
  request: Record<string, unknown>,
) {
  const pending: unknown = Reflect.apply(starter, receiver, [request]);
  try {
    const result: unknown = await Promise.resolve(pending);
    return payload(result);
  } catch (error) {
    return errorSnapshot(error);
  }
}

const pending = command({
  identity: "ug.pending",
  route: ["pending"],
  summary: "List unfinished program runs.",
  input: emptyInput,
  capabilities: {},
  stations: [
    station(causes, {
      commandIdentity: "ug.pending",
      causeCode: "SUCCESS_UNCHANGED",
      trigger: "Listed unfinished runs.",
      guidance: {
        next: {
          kind: "instruction",
          text: "Inspect unfinished runs before retrying.",
        },
      },
      repairAction: null,
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "ug.pending:ok",
    }),
  ],
  run: (_input, context) =>
    Promise.resolve(
      context.result(
        { commandIdentity: "ug.pending", causeCode: "SUCCESS_UNCHANGED" },
        { message: "No unfinished runs.", data: {}, effects: unchanged },
      ),
    ),
});

const inspectCommand = command({
  identity: "ug.inspect",
  route: ["inspect"],
  summary: "Start one probe through inspect.",
  input: probeInput,
  capabilities: { programs: true, diagnostics: true },
  run: async (input, context) => {
    context.diagnostics.record(
      "probe",
      { message: "Inspect probe.", annotations: { route: "inspect" } },
      "info",
    );
    const data = await runStart(
      context.programs.inspect,
      context.programs,
      buildProbe(input),
    );
    return context.result(
      { commandIdentity: "ug.inspect", causeCode: "SUCCESS_UNCHANGED" },
      {
        message: "Inspect probe finished.",
        data,
        effects: unchanged,
      },
    );
  },
});

const suppliedCommand = command({
  identity: "ug.supplied",
  route: ["supplied"],
  summary: `Start one probe through supplied. ${callerProgramDisclosure}`,
  input: probeInput,
  capabilities: { programs: true, diagnostics: true },
  run: async (input, context) => {
    context.diagnostics.record(
      "probe",
      { message: "Supplied probe.", annotations: { route: "supplied" } },
      "info",
    );
    const data = await runStart(
      context.programs.supplied,
      context.programs,
      buildProbe(input),
    );
    return context.result(
      { commandIdentity: "ug.supplied", causeCode: "SUCCESS_UNCHANGED" },
      {
        message: "Supplied probe finished.",
        data,
        effects: unchanged,
      },
    );
  },
});

const domainCommand = changing({
  identity: "ug.domain",
  route: ["domain"],
  summary: "Start one probe through domain.",
  effectClass: "external",
  effects: ["program.run"],
  ifNoResult: state.descriptor.ifNoResult,
  heldLockCause: "DOMAIN_UG_HELD",
  unresolvedCaseCause: "DOMAIN_UG_UNRESOLVED",
  input: probeInput,
  capabilities: { programs: true, diagnostics: true },
  stations: [
    station(causes, {
      commandIdentity: "ug.domain",
      causeCode: "SUCCESS_COMPLETED",
      trigger: "Probe started and completed.",
      guidance: { next: { kind: "done" } },
      repairAction: null,
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "ug.domain:ok",
    }),
    station(causes, {
      commandIdentity: "ug.domain",
      causeCode: "DOMAIN_UG_HELD",
      trigger: "Coordination lock is held.",
      guidance: {
        handoff: {
          owner: "operator",
          reason: "Another run holds the coordination lock.",
          inspect: [{ kind: "command", command: "ug.pending", args: [] }],
        },
      },
      repairAction: "Run pending to inspect active runs.",
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "ug.domain:held",
    }),
    station(causes, {
      commandIdentity: "ug.domain",
      causeCode: "DOMAIN_UG_UNRESOLVED",
      trigger: "An earlier run is unresolved.",
      guidance: {
        handoff: {
          owner: "operator",
          reason: "An earlier run is unresolved.",
          inspect: [{ kind: "command", command: "ug.pending", args: [] }],
        },
      },
      repairAction: "Run pending to inspect unresolved runs.",
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "ug.domain:unresolved",
    }),
    station(causes, {
      commandIdentity: "ug.domain",
      causeCode: "DOMAIN_UG_UNCONFIRMED",
      trigger: "The program did not start or confirm.",
      guidance: {
        handoff: {
          owner: "operator",
          reason: "The program did not start or confirm completion.",
          inspect: [{ kind: "command", command: "ug.pending", args: [] }],
        },
      },
      repairAction: "Run pending to inspect the unconfirmed run.",
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "ug.domain:unconfirmed",
    }),
  ],
  run: async (input, context) => {
    context.diagnostics.record(
      "probe",
      { message: "Domain probe.", annotations: { route: "domain" } },
      "info",
    );
    let observed:
      | (ReturnType<typeof payload> & { readonly admitted: boolean })
      | (ReturnType<typeof errorSnapshot> & { readonly admitted: boolean })
      | undefined;
    let admitted = false;
    const outcome = await state.transaction(
      context.state,
      {
        command: "ug.domain",
        scope: { resources: [{ resource: "probe", key: "one" }] },
        facts: { probe: "one" },
      },
      async (transaction) => {
        const request = buildProbe(input);
        try {
          const result: unknown = await transaction.record(
            "program.run",
            (recorded) => {
              const effect = {
                ...recorded,
                admitStart: <T>(
                  runId: string,
                  effectName: "program.run",
                  start: () => Promise<T>,
                ) =>
                  recorded.admitStart(runId, effectName, () => {
                    admitted = true;
                    return start();
                  }),
              };
              const handle = context.programs.domain(effect);
              const pending: unknown = Reflect.apply(handle.start, handle, [
                request,
              ]);
              return Promise.resolve(pending);
            },
            () => Promise.resolve(true),
          );
          observed = { ...payload(result), admitted };
        } catch (error) {
          observed = { ...errorSnapshot(error), admitted };
          throw error;
        }
      },
    );
    if (outcome.kind !== "ran" || observed === undefined) {
      return context.result(
        { commandIdentity: "ug.domain", causeCode: "DOMAIN_UG_HELD" },
        { message: "Probe did not run.", data: null, effects: unchanged },
      );
    }
    if (outcome.proof.transactionState !== "completed") {
      const snapshotFile = stringField(input, "--snapshot-file");
      if (snapshotFile !== undefined)
        writeFileSync(snapshotFile, JSON.stringify(observed), "utf8");
      return context.result(
        { commandIdentity: "ug.domain", causeCode: "DOMAIN_UG_UNCONFIRMED" },
        {
          message: "Domain probe did not complete.",
          data: null,
          transaction: outcome.proof,
        },
      );
    }
    return context.result(
      { commandIdentity: "ug.domain", causeCode: "SUCCESS_COMPLETED" },
      {
        message: "Domain probe finished.",
        data: observed,
        transaction: outcome.proof,
      },
    );
  },
});

const cli = contractFor({
  cli: "ug",
  commands: [pending, inspectCommand, suppliedCommand, domainCommand],
  causes,
  state: state.descriptor,
  installedAddons: ["programs", "state", "diagnostics"],
});

const argv = process.argv.slice(2);
await runProcess(cli, {
  addons: {
    programs: programsAddon(),
    diagnostics: diagnosticsAddon({
      cli: "ug",
      environment: process.env,
      argv,
    }),
  },
  emergencyRecord: state.emergencyRecord,
})(argv);
