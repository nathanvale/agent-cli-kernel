import { existsSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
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
import { diagnosticsAddon } from "../../../../kernel/src/addons/diagnostics/index.ts";
import {
  callerProgramDisclosure,
  programDetails,
  programsAddon,
} from "../../../../kernel/src/addons/programs/index.ts";
import { stateAddon } from "../../../../kernel/src/addons/state/index.ts";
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
  DOMAIN_PE_HELD: refusedHandoff,
  DOMAIN_PE_UNRESOLVED: refusedHandoff,
  DOMAIN_PE_UNCONFIRMED: {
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
        choices: ["env", "pwd", "true", "sleep"] as const,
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
          "bad-key",
          "getter",
          "over-entry",
          "secret",
          "mutate-after",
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
        choices: [
          "omitted",
          "undefined",
          "path",
          "relative",
          "nul",
          "vanish",
        ] as const,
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
    {
      name: "--secret-key",
      aliases: [],
      summary: "Environment key for leak checks.",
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
      name: "--secret-value",
      aliases: [],
      summary: "Environment value for leak checks.",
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

function nullProtoExact(): Readonly<Record<string, string>> {
  const entries: Record<string, string> = {};
  Object.setPrototypeOf(entries, null);
  entries.A = "1";
  entries.B = "";
  entries.C = "x=y";
  return entries;
}

type BuiltProbe = {
  readonly request: Record<string, unknown>;
  readonly mutateAfter: Record<string, string> | undefined;
};

function buildProbe(input: Readonly<Record<string, unknown>>): BuiltProbe {
  const probe = stringField(input, "--probe");
  const envMode = stringField(input, "--env-mode") ?? "omitted";
  const folderMode = stringField(input, "--folder-mode") ?? "omitted";
  const folderPath = stringField(input, "--folder-path");
  const secretKey = stringField(input, "--secret-key") ?? "PE_SECRET_KEY";
  const secretValue = stringField(input, "--secret-value") ?? "PE_SECRET_VALUE";

  const executable =
    probe === "env"
      ? cli.boundary.path("/usr/bin/env")
      : probe === "pwd"
        ? cli.boundary.path("/bin/pwd")
        : probe === "true"
          ? cli.boundary.path("/usr/bin/true")
          : cli.boundary.path("/bin/sleep");
  const args = probe === "pwd" ? ["-P"] : probe === "sleep" ? ["5"] : [];
  const base: Record<string, unknown> = {
    executable,
    args,
    ...bounds,
    ...(probe === "sleep" ? { timeoutMilliseconds: 50 } : {}),
  };

  let mutateAfter: Record<string, string> | undefined;
  if (envMode === "undefined") base.environment = undefined;
  else if (envMode === "exact") base.environment = { A: "1", B: "", C: "x=y" };
  else if (envMode === "null-proto") base.environment = nullProtoExact();
  else if (envMode === "empty") base.environment = {};
  else if (envMode === "bad-key")
    base.environment = {
      [secretKey]: secretValue,
      [`${secretKey}=`]: secretValue,
    };
  else if (envMode === "getter")
    base.environment = {
      get A() {
        return "1";
      },
    };
  else if (envMode === "over-entry")
    base.environment = { A: "v".repeat(131_070) };
  else if (envMode === "secret")
    base.environment = { [secretKey]: secretValue };
  else if (envMode === "mutate-after") {
    mutateAfter = { A: "1" };
    base.environment = mutateAfter;
  }

  if (folderMode === "undefined") base.workingFolder = undefined;
  else if (folderMode === "relative") base.workingFolder = "relative/folder";
  else if (folderMode === "nul") base.workingFolder = "/tmp/\0bad";
  else if (folderMode === "path" || folderMode === "vanish") {
    if (folderPath === undefined) throw new Error("Missing --folder-path.");
    base.workingFolder = cli.boundary.path(folderPath);
  }

  return { request: base, mutateAfter };
}

function payload(result: unknown) {
  if (typeof result !== "object" || result === null)
    throw new Error("Unexpected program result shape.");
  if (Reflect.get(result, "kind") === "not-started") {
    const message: unknown = Reflect.get(result, "message");
    return errorSnapshot(
      new Error(typeof message === "string" ? message : "Program not started."),
    );
  }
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
  const info =
    typeof rawInfo === "object" && rawInfo !== null ? rawInfo : undefined;
  const pid: unknown = info ? Reflect.get(info, "pid") : undefined;
  const timedOut: unknown = info ? Reflect.get(info, "timedOut") : undefined;
  const signal: unknown = info ? Reflect.get(info, "signal") : undefined;
  const stdoutTruncated: unknown = info
    ? Reflect.get(info, "stdoutTruncated")
    : undefined;
  const stderrTruncated: unknown = info
    ? Reflect.get(info, "stderrTruncated")
    : undefined;
  const groupEmpty: unknown = info
    ? Reflect.get(info, "groupEmpty")
    : undefined;
  return {
    refused: false,
    stdout,
    stderr,
    exitCode,
    cliCwd: process.cwd(),
    details:
      info === undefined
        ? null
        : {
            pid: typeof pid === "number" ? pid : null,
            timedOut: typeof timedOut === "boolean" ? timedOut : null,
            signal:
              typeof signal === "string" || typeof signal === "number"
                ? signal
                : null,
            stdoutTruncated:
              typeof stdoutTruncated === "boolean" ? stdoutTruncated : null,
            stderrTruncated:
              typeof stderrTruncated === "boolean" ? stderrTruncated : null,
            groupEmpty: typeof groupEmpty === "boolean" ? groupEmpty : null,
          },
    rawDetails: JSON.stringify(rawInfo ?? null),
  };
}

async function runStart(
  starter: (request: ProgramRequest) => Promise<ProgramResult>,
  receiver: unknown,
  built: BuiltProbe,
) {
  const pending: unknown = Reflect.apply(starter, receiver, [built.request]);
  if (built.mutateAfter !== undefined) built.mutateAfter.A = "mutated";
  try {
    const result: unknown = await Promise.resolve(pending);
    return payload(result);
  } catch (error) {
    return errorSnapshot(error);
  }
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
      { commandIdentity: "pe.inspect", causeCode: "SUCCESS_UNCHANGED" },
      {
        message: "Inspect probe finished.",
        data,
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
      { commandIdentity: "pe.supplied", causeCode: "SUCCESS_UNCHANGED" },
      {
        message: "Supplied probe finished.",
        data,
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
  capabilities: { programs: true, diagnostics: true },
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
    station(causes, {
      commandIdentity: "pe.domain",
      causeCode: "DOMAIN_PE_UNCONFIRMED",
      trigger: "The program did not start or confirm.",
      guidance: {
        handoff: {
          owner: "operator",
          reason: "The program did not start or confirm completion.",
          inspect: [{ kind: "command", command: "pe.pending", args: [] }],
        },
      },
      repairAction: "Run pending to inspect the unconfirmed run.",
      retryDelayPolicy: { kind: "none" },
      reachability: "required",
      unreachableRationale: null,
      independentObservable: "pe.domain:unconfirmed",
    }),
  ],
  run: async (input, context) => {
    context.diagnostics.record(
      "probe",
      { message: "Domain probe.", annotations: { route: "domain" } },
      "info",
    );
    let observed:
      | (ReturnType<typeof payload> & {
          readonly admitted: boolean;
          readonly folderExistedAtSpawn: boolean | null;
        })
      | (ReturnType<typeof errorSnapshot> & {
          readonly admitted: boolean;
          readonly folderExistedAtSpawn: boolean | null;
        })
      | undefined;
    let admitted = false;
    let folderExistedAtSpawn: boolean | null = null;
    const outcome = await state.transaction(
      context.state,
      {
        command: "pe.domain",
        scope: { resources: [{ resource: "probe", key: "one" }] },
        facts: { probe: "one" },
      },
      async (transaction) => {
        const folderMode = stringField(input, "--folder-mode");
        const folderPath = stringField(input, "--folder-path");
        const built = buildProbe(input);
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
                  recorded.admitStart(runId, effectName, async () => {
                    admitted = true;
                    if (folderMode === "vanish" && folderPath !== undefined) {
                      await rm(folderPath, { recursive: true, force: true });
                      folderExistedAtSpawn = existsSync(folderPath);
                    }
                    return start();
                  }),
              };
              const handle = context.programs.domain(effect);
              const pending: unknown = Reflect.apply(handle.start, handle, [
                built.request,
              ]);
              if (built.mutateAfter !== undefined)
                built.mutateAfter.A = "mutated";
              return Promise.resolve(pending);
            },
            (result) =>
              Promise.resolve(
                typeof result === "object" &&
                  result !== null &&
                  Reflect.get(result, "kind") === "ran",
              ),
          );
          observed = { ...payload(result), admitted, folderExistedAtSpawn };
        } catch (error) {
          observed = {
            ...errorSnapshot(error),
            admitted,
            folderExistedAtSpawn,
          };
          throw error;
        }
      },
    );
    if (outcome.kind !== "ran" || observed === undefined) {
      return context.result(
        { commandIdentity: "pe.domain", causeCode: "DOMAIN_PE_HELD" },
        { message: "Probe did not run.", data: null, effects: unchanged },
      );
    }
    if (outcome.proof.transactionState !== "completed") {
      const snapshotFile = stringField(input, "--snapshot-file");
      if (snapshotFile !== undefined)
        writeFileSync(snapshotFile, JSON.stringify(observed), "utf8");
      return context.result(
        { commandIdentity: "pe.domain", causeCode: "DOMAIN_PE_UNCONFIRMED" },
        {
          message: "Domain probe did not complete.",
          data: null,
          transaction: outcome.proof,
        },
      );
    }
    return context.result(
      { commandIdentity: "pe.domain", causeCode: "SUCCESS_COMPLETED" },
      {
        message: "Domain probe finished.",
        data: observed,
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
  installedAddons: ["programs", "state", "diagnostics"],
});

const argv = process.argv.slice(2);
await runProcess(cli, {
  addons: {
    programs: programsAddon(),
    diagnostics: diagnosticsAddon({
      cli: "pe",
      environment: process.env,
      argv,
    }),
  },
  emergencyRecord: state.emergencyRecord,
})(argv);
