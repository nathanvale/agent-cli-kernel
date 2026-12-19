import { appendFileSync } from "node:fs";
import {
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
  stationWords,
  unchanged,
} from "../../kernel-repair/shapes.ts";

const causes = {
  ...commonCauses,
  DOMAIN_RP_DECLINED: { ...refusedHandoff, guidance: "next" },
  DOMAIN_RP_HELD: refusedHandoff,
  DOMAIN_RP_UNRESOLVED: refusedHandoff,
  DOMAIN_RP_UNCONFIRMED: {
    outcome: "failed",
    transactionState: "unknown",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "handoff",
  },
} as const satisfies CauseTable;

const ledgerPath = process.env.FX_LEDGER ?? "";
function ledger(line: string): void {
  if (ledgerPath !== "") appendFileSync(ledgerPath, `${line}\n`);
}

const state = stateAddon({
  root: process.env.RP_STATE_ROOT ?? "",
  report: "rp.pending",
});

function text(maxLength: number, choices: readonly string[] | null = null) {
  return {
    kind: "string" as const,
    minLength: 1,
    maxLength,
    choices,
    pattern: null,
  };
}
function option(name: string, summary: string, value: ReturnType<typeof text>) {
  return {
    name,
    aliases: [],
    summary,
    required: false,
    repeatable: false,
    value,
  };
}

const runInput = {
  ...emptyInput,
  options: [
    option("--script", "Shell script the program runs.", text(4096)),
    option(
      "--mode",
      "What the handler does around the program.",
      text(16, [
        "run",
        "decline",
        "twice",
        "linger",
        "late",
        "then-decline",
        "input",
      ]),
    ),
    option("--timeout-ms", "Program timeout in milliseconds.", text(8)),
    option("--key", "Coordination key for the journal route.", text(64)),
  ],
} as const;

function word(
  input: Readonly<Record<string, unknown>>,
  name: string,
  fallback: string,
): string {
  const value = input[name];
  return typeof value === "string" ? value : fallback;
}

function request(
  input: Readonly<Record<string, unknown>>,
  stdio: "buffered" | "inherit",
): ProgramRequest {
  return {
    executable: cli.boundary.path("/bin/sh"),
    args: ["-c", word(input, "--script", "exec /bin/cat")],
    stdio,
    timeoutMilliseconds: Number(word(input, "--timeout-ms", "15000")),
    outputLimitBytes: 4096,
    shutdownMilliseconds: 300,
  };
}

function ledgerResult(result: ProgramResult): void {
  switch (result.kind) {
    case "not-started":
      ledger(
        `program-not-started ${JSON.stringify({
          program: result.program,
          code: result.code,
          message: result.message,
        })}`,
      );
      return;
    case "ran": {
      const details = programDetails(result);
      ledger(
        `program-result ${JSON.stringify({
          exitCode: result.exitCode,
          stdout: result.stdout,
          stderr: result.stderr,
          outputTruncated: result.outputTruncated,
          terminationConfirmed: result.terminationConfirmed,
          signal: details?.signal ?? null,
          timedOut: details?.timedOut ?? null,
          attempts: details?.attempts.map((attempt) => attempt.signal) ?? [],
        })}`,
      );
      return;
    }
    default: {
      const unhandled: never = result;
      throw new Error(`Unhandled result: ${String(unhandled)}`);
    }
  }
}

async function ledgerRefusal(start: () => Promise<ProgramResult>) {
  try {
    ledgerResult(await start());
  } catch (error) {
    ledger(`program-refused ${error instanceof Error ? error.message : ""}`);
  }
}

const lateMilliseconds = 200;
const declined = {
  commandIdentity: "rp.relay",
  causeCode: "DOMAIN_RP_DECLINED",
} as const;
const next = {
  next: { kind: "instruction", text: "Read the result." },
} as const;

const relay = command({
  identity: "rp.relay",
  route: ["relay"],
  summary: "Relay the CLI's own streams through one program.",
  stdio: "raw-passthrough",
  input: runInput,
  capabilities: { programs: true },
  stations: [
    station(causes, {
      ...stationWords,
      commandIdentity: "rp.relay",
      causeCode: "SUCCESS_UNCHANGED",
      trigger: "The program ran.",
      repairAction: null,
      guidance: next,
      independentObservable: "rp.relay:ran",
    }),
    station(causes, {
      ...stationWords,
      commandIdentity: "rp.relay",
      causeCode: "DOMAIN_RP_DECLINED",
      trigger: "The handler declined.",
      repairAction: "Nothing to repair.",
      guidance: next,
      independentObservable: "rp.relay:declined",
    }),
  ],
  run: async (input, context) => {
    const mode = word(input, "--mode", "run");
    const inherit = () => context.programs.inspect(request(input, "inherit"));
    if (mode === "decline")
      return context.result(declined, {
        message: "Declined before any program.",
        data: null,
        effects: unchanged,
      });
    if (mode === "input")
      await ledgerRefusal(() =>
        context.programs.inspect({
          ...request(input, "inherit"),
          input: new Uint8Array([1]),
        }),
      );
    else ledgerResult(await inherit());
    if (mode === "twice") await ledgerRefusal(inherit);
    if (mode === "linger") setInterval(() => undefined, 60_000);
    if (mode === "late")
      setTimeout(() => ledger("late-work"), lateMilliseconds);
    if (mode === "then-decline" || mode === "input")
      return context.result(declined, {
        message: "Declined after the program.",
        data: null,
        effects: unchanged,
      });
    return context.result(
      { commandIdentity: "rp.relay", causeCode: "SUCCESS_UNCHANGED" },
      { message: "Relayed.", data: null, effects: unchanged },
    );
  },
});

const envelope = command({
  identity: "rp.envelope",
  route: ["envelope"],
  summary: "Try inherited stdio from a command that is not raw passthrough.",
  input: runInput,
  capabilities: { programs: true },
  run: async (input, context) => {
    await ledgerRefusal(() =>
      context.programs.inspect(request(input, "inherit")),
    );
    const buffered = await context.programs.inspect(request(input, "buffered"));
    if (buffered.kind !== "ran")
      throw new Error(`Program did not start: ${buffered.code}`);
    return context.result(
      { commandIdentity: "rp.envelope", causeCode: "SUCCESS_UNCHANGED" },
      {
        message: "Ran buffered.",
        data: { stdout: buffered.stdout },
        effects: unchanged,
      },
    );
  },
});

const pending = command({
  identity: "rp.pending",
  route: ["pending"],
  summary: "List unfinished runs.",
  input: emptyInput,
  capabilities: {},
  stations: [
    station(causes, {
      ...stationWords,
      commandIdentity: "rp.pending",
      causeCode: "SUCCESS_UNCHANGED",
      trigger: "Listed unfinished runs.",
      repairAction: null,
      guidance: next,
      independentObservable: "rp.pending:read",
    }),
  ],
  run: (_input, context) =>
    context.result(
      { commandIdentity: "rp.pending", causeCode: "SUCCESS_UNCHANGED" },
      { message: "No unfinished runs.", data: {}, effects: unchanged },
    ),
});

const inspectPending = {
  handoff: {
    owner: "operator",
    reason: "Coordination refused or unconfirmed.",
    inspect: [{ kind: "command", command: "rp.pending", args: [] }],
  },
} as const;
const journalWords = {
  ...stationWords,
  commandIdentity: "rp.journal",
  trigger: "Coordination refused or unconfirmed.",
  repairAction: "Run pending to inspect unfinished runs.",
  guidance: inspectPending,
} as const;

const journal = changing({
  identity: "rp.journal",
  route: ["journal"],
  summary: "Relay the CLI's own streams through one journaled program.",
  stdio: "raw-passthrough",
  effectClass: "external",
  effects: ["ssh.run"],
  ifNoResult: state.descriptor.ifNoResult,
  heldLockCause: "DOMAIN_RP_HELD",
  unresolvedCaseCause: "DOMAIN_RP_UNRESOLVED",
  input: runInput,
  capabilities: { programs: true },
  stations: [
    station(causes, {
      ...stationWords,
      commandIdentity: "rp.journal",
      causeCode: "SUCCESS_COMPLETED",
      trigger: "The program ran inside its transaction.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      independentObservable: "rp.journal:ran",
    }),
    station(causes, {
      ...journalWords,
      causeCode: "DOMAIN_RP_HELD",
      independentObservable: "rp.journal:held",
    }),
    station(causes, {
      ...journalWords,
      causeCode: "DOMAIN_RP_UNRESOLVED",
      independentObservable: "rp.journal:unresolved",
    }),
    station(causes, {
      ...journalWords,
      causeCode: "DOMAIN_RP_UNCONFIRMED",
      independentObservable: "rp.journal:unconfirmed",
    }),
  ],
  run: async (input, context) => {
    const key = word(input, "--key", crypto.randomUUID());
    const outcome = await state.transaction(
      context.state,
      {
        command: "rp.journal",
        scope: { resources: [{ resource: "ssh-run", key }] },
        facts: { key },
      },
      async (transaction) => {
        ledgerResult(
          await transaction.record(
            "ssh.run",
            (recorded) =>
              context.programs
                .domain(recorded)
                .start(request(input, "inherit")),
            () => Promise.resolve(true),
          ),
        );
      },
    );
    ledger(`transaction ${outcome.kind}`);
    if (outcome.kind !== "ran")
      return context.result(
        { commandIdentity: "rp.journal", causeCode: "DOMAIN_RP_HELD" },
        {
          message: "Another run holds this key.",
          data: null,
          effects: unchanged,
        },
      );
    if (outcome.proof.transactionState !== "completed")
      return context.result(
        { commandIdentity: "rp.journal", causeCode: "DOMAIN_RP_UNCONFIRMED" },
        {
          message: "The journaled program was not confirmed.",
          data: null,
          transaction: outcome.proof,
        },
      );
    return context.result(
      { commandIdentity: "rp.journal", causeCode: "SUCCESS_COMPLETED" },
      { message: "Relayed.", data: null, transaction: outcome.proof },
    );
  },
});

const cli = contractFor({
  cli: "rp",
  commands: [relay, envelope, pending, journal],
  causes,
  state: state.descriptor,
  installedAddons: ["programs", "state"],
});

await runProcess(cli, {
  addons: { programs: programsAddon() },
  emergencyRecord: state.emergencyRecord,
})(process.argv.slice(2));
const returnedAt = performance.now();
ledger("returned");
process.on("beforeExit", () => {
  ledger("drained");
});
process.on("exit", () => {
  ledger(`left ${String(Math.round(performance.now() - returnedAt))}`);
});
