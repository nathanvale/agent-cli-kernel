import { dirname, join } from "node:path";
import {
  changing,
  command,
  commonCauses,
  contractFor,
  runProcess,
  station,
  type CauseTable,
  type ProgramRequest,
  type ProgramResult,
} from "../../../../kernel/src/kernel/index.ts";
import {
  callerProgramDisclosure,
  programsAddon,
} from "../../../../kernel/src/addons/programs/index.ts";
import { stateAddon } from "../../../../kernel/src/addons/state/index.ts";
import {
  emptyInput,
  refusedHandoff,
  unchanged,
} from "../../kernel-repair/shapes.ts";

const bounds = {
  timeoutMilliseconds: 5_000,
  outputLimitBytes: 16_384,
  shutdownMilliseconds: 500,
} as const;

const causes = {
  ...commonCauses,
  DOMAIN_PE_HELD: refusedHandoff,
  DOMAIN_PE_UNRESOLVED: refusedHandoff,
} as const satisfies CauseTable;

const state = stateAddon({
  root: join(dirname(process.cwd()), "state"),
  report: "pe.pending",
});

const probeInput = {
  ...emptyInput,
  options: [
    {
      name: "--probe",
      aliases: [],
      summary: "Probe binary to start.",
      required: true,
      repeatable: false,
      value: {
        kind: "string" as const,
        minLength: 1,
        maxLength: 8,
        choices: ["env", "pwd"] as const,
        pattern: null,
      },
    },
    {
      name: "--env-mode",
      aliases: [],
      summary: "Environment field mode.",
      required: false,
      repeatable: false,
      value: {
        kind: "string" as const,
        minLength: 1,
        maxLength: 16,
        choices: [
          "omitted",
          "undefined",
          "exact",
          "null-proto",
          "empty",
        ] as const,
        pattern: null,
      },
    },
    {
      name: "--folder-mode",
      aliases: [],
      summary: "Working folder field mode.",
      required: false,
      repeatable: false,
      value: {
        kind: "string" as const,
        minLength: 1,
        maxLength: 16,
        choices: ["omitted", "undefined", "path"] as const,
        pattern: null,
      },
    },
    {
      name: "--folder-path",
      aliases: [],
      summary: "Working folder path.",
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

function nullProtoExact(): Readonly<Record<string, string>> {
  const entries: Record<string, string> = {};
  Object.setPrototypeOf(entries, null);
  entries.A = "1";
  entries.B = "";
  entries.C = "x=y";
  return entries;
}

function buildRequest(
  input: Readonly<Record<string, unknown>>,
): ProgramRequest {
  const probe = stringField(input, "--probe");
  const envMode = stringField(input, "--env-mode") ?? "omitted";
  const folderMode = stringField(input, "--folder-mode") ?? "omitted";
  const folderPath = stringField(input, "--folder-path");
  const base: ProgramRequest = {
    executable:
      probe === "env"
        ? cli.boundary.path("/usr/bin/env")
        : cli.boundary.path("/bin/pwd"),
    args: probe === "env" ? [] : ["-P"],
    ...bounds,
  };
  const withEnv: ProgramRequest =
    envMode === "omitted"
      ? base
      : envMode === "undefined"
        ? { ...base, environment: undefined }
        : envMode === "exact"
          ? { ...base, environment: { A: "1", B: "", C: "x=y" } }
          : envMode === "null-proto"
            ? { ...base, environment: nullProtoExact() }
            : { ...base, environment: {} };
  if (folderMode === "omitted") return withEnv;
  if (folderMode === "undefined")
    return { ...withEnv, workingFolder: undefined };
  if (folderPath === undefined) throw new Error("Missing --folder-path.");
  return { ...withEnv, workingFolder: cli.boundary.path(folderPath) };
}

function payload(result: ProgramResult) {
  return {
    stdout: result.stdout,
    stderr: result.stderr,
    exitCode: result.exitCode,
    cliCwd: process.cwd(),
  };
}

const pending = command({
  identity: "pe.pending",
  route: ["pending"],
  summary: "List unfinished program runs.",
  input: emptyInput,
  capabilities: {},
  stations: [
    station(causes, {
      commandIdentity: "pe.pending",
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
      independentObservable: "pe.pending:ok",
    }),
  ],
  run: (_input, context) =>
    Promise.resolve(
      context.result(
        { commandIdentity: "pe.pending", causeCode: "SUCCESS_UNCHANGED" },
        { message: "No unfinished runs.", data: {}, effects: unchanged },
      ),
    ),
});

const inspectCommand = command({
  identity: "pe.inspect",
  route: ["inspect"],
  summary: "Start one probe through inspect.",
  input: probeInput,
  capabilities: { programs: true },
  run: async (input, context) => {
    const result = await context.programs.inspect(buildRequest(input));
    return context.result(
      { commandIdentity: "pe.inspect", causeCode: "SUCCESS_UNCHANGED" },
      {
        message: "Inspect probe finished.",
        data: payload(result),
        effects: unchanged,
      },
    );
  },
});

const suppliedCommand = command({
  identity: "pe.supplied",
  route: ["supplied"],
  summary: `Start one probe through supplied. ${callerProgramDisclosure}`,
  input: probeInput,
  capabilities: { programs: true },
  run: async (input, context) => {
    const result = await context.programs.supplied(buildRequest(input));
    return context.result(
      { commandIdentity: "pe.supplied", causeCode: "SUCCESS_UNCHANGED" },
      {
        message: "Supplied probe finished.",
        data: payload(result),
        effects: unchanged,
      },
    );
  },
});

const domainCommand = changing({
  identity: "pe.domain",
  route: ["domain"],
  summary: "Start one probe through domain.",
  effectClass: "external",
  effects: ["program.run"],
  ifNoResult: state.descriptor.ifNoResult,
  heldLockCause: "DOMAIN_PE_HELD",
  unresolvedCaseCause: "DOMAIN_PE_UNRESOLVED",
  input: probeInput,
  capabilities: { programs: true },
  stations: [
    station(causes, {
      commandIdentity: "pe.domain",
      causeCode: "SUCCESS_COMPLETED",
      trigger: "Probe started and completed.",
      guidance: { next: { kind: "done" } },
      repairAction: null,
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "pe.domain:ok",
    }),
    station(causes, {
      commandIdentity: "pe.domain",
      causeCode: "DOMAIN_PE_HELD",
      trigger: "Coordination lock is held.",
      guidance: {
        handoff: {
          owner: "operator",
          reason: "Another run holds the coordination lock.",
          inspect: [{ kind: "command", command: "pe.pending", args: [] }],
        },
      },
      repairAction: "Run pending to inspect active runs.",
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "pe.domain:held",
    }),
    station(causes, {
      commandIdentity: "pe.domain",
      causeCode: "DOMAIN_PE_UNRESOLVED",
      trigger: "An earlier run is unresolved.",
      guidance: {
        handoff: {
          owner: "operator",
          reason: "An earlier run is unresolved.",
          inspect: [{ kind: "command", command: "pe.pending", args: [] }],
        },
      },
      repairAction: "Run pending to inspect unresolved runs.",
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "pe.domain:unresolved",
    }),
  ],
  run: async (input, context) => {
    let observed: ProgramResult | undefined;
    const outcome = await state.transaction(
      context.state,
      {
        command: "pe.domain",
        scope: { resources: [{ resource: "probe", key: "one" }] },
        facts: { probe: "one" },
      },
      async (transaction) => {
        observed = await transaction.record(
          "program.run",
          (recorded) =>
            context.programs.domain(recorded).start(buildRequest(input)),
          () => Promise.resolve(true),
        );
      },
    );
    if (outcome.kind !== "ran" || observed === undefined) {
      return context.result(
        { commandIdentity: "pe.domain", causeCode: "DOMAIN_PE_HELD" },
        { message: "Probe did not run.", data: null, effects: unchanged },
      );
    }
    return context.result(
      { commandIdentity: "pe.domain", causeCode: "SUCCESS_COMPLETED" },
      {
        message: "Domain probe finished.",
        data: payload(observed),
        transaction: outcome.proof,
      },
    );
  },
});

const cli = contractFor({
  cli: "pe",
  commands: [pending, inspectCommand, suppliedCommand, domainCommand],
  causes,
  state: state.descriptor,
  installedAddons: ["programs", "state"],
});

await runProcess(cli, {
  addons: { programs: programsAddon() },
  emergencyRecord: state.emergencyRecord,
})(process.argv.slice(2));
