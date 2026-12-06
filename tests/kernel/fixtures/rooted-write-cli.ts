import {
  type CauseTable,
  changing,
  command,
  commonCauses,
  contractFor,
  runProcess,
  station,
} from "../../../kernel/src/kernel/index.ts";
import { stateAddon } from "../../../kernel/src/addons/state/index.ts";
import {
  readRootedFile,
  writeRootedFile,
} from "../../../kernel/src/shared/rooted-file-entry.ts";

function requireEnv(name: string): string {
  const value = process.env[name];
  if (value === undefined || value.length === 0)
    throw new Error(`Missing required environment variable ${name}.`);
  return value;
}

function decodeHex(hex: string): Uint8Array {
  if (hex.length % 2 !== 0 || !/^[0-9a-fA-F]*$/.test(hex))
    throw new Error(`Invalid hex payload: ${hex}`);
  const bytes = new Uint8Array(hex.length / 2);
  for (let index = 0; index < bytes.length; index += 1) {
    bytes[index] = Number.parseInt(hex.slice(index * 2, index * 2 + 2), 16);
  }
  return bytes;
}

function bytesEqual(left: Uint8Array, right: Uint8Array): boolean {
  return (
    left.byteLength === right.byteLength &&
    left.every((byte, index) => byte === right[index])
  );
}

const handoffRow = {
  outcome: "refused",
  transactionState: "unchanged",
  failureClass: "domain",
  exitCode: 3,
  retryable: false,
  guidance: "handoff",
} as const;

const causes = {
  ...commonCauses,
  DOMAIN_NOTES_WRITE_HELD: handoffRow,
  DOMAIN_NOTES_WRITE_UNRESOLVED: handoffRow,
  DOMAIN_NOTES_WRITE_UNAVAILABLE: handoffRow,
  DOMAIN_NOTES_WRITE_UNCONFIRMED: {
    ...handoffRow,
    outcome: "failed",
    transactionState: "unknown",
  },
} as const satisfies CauseTable;

const emptyInput = {
  arguments: [],
  options: [],
  constraints: [],
  deadlineSupported: false,
  additionalArguments: false,
  additionalOptions: false,
} as const;

const stationWords = {
  retryDelayPolicy: { kind: "none" },
  reachability: "required",
  unreachableRationale: null,
} as const;

const nothingChanged = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

const handoffGuidance = {
  handoff: {
    owner: "human",
    reason: "Inspect pending writes before retrying.",
    inspect: [{ kind: "command", command: "notes.pending", args: [] }],
  },
} as const;

const stringValue = {
  kind: "string",
  minLength: 0,
  maxLength: 4096,
  choices: null,
  pattern: null,
} as const;

const stateRoot = requireEnv("ROOTED_WRITE_STATE_ROOT");
const filesRoot = requireEnv("ROOTED_WRITE_FILES_ROOT");
const state = stateAddon({ root: stateRoot, report: "notes.pending" });

const pending = command({
  identity: "notes.pending",
  route: ["pending"],
  summary: "List unfinished file writes.",
  input: emptyInput,
  capabilities: {},
  stations: [
    station(causes, {
      ...stationWords,
      commandIdentity: "notes.pending",
      causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
      trigger: "Listed unfinished file writes.",
      repairAction: null,
      guidance: {
        next: {
          kind: "instruction",
          text: "Check each unfinished file write before retrying.",
        },
      },
      independentObservable: "notes.pending:listed",
    }),
  ],
  run: (_input, context) => {
    const report = state.report();
    const unfinished = report.ok
      ? report.unfinished.map((entry) => ({
          operationId: entry.operationId,
          commandIdentity: entry.commandIdentity,
          effects: entry.effects,
        }))
      : [];
    return context.result(
      { commandIdentity: "notes.pending", causeCode: "SUCCESS_UNCHANGED" },
      {
        message: `${String(unfinished.length)} unfinished.`,
        data: { unfinished },
        effects: nothingChanged,
      },
    );
  },
});

function writeCommand(options: {
  readonly identity: string;
  readonly route: readonly [string];
  readonly summary: string;
  readonly performWrite: boolean;
}) {
  return changing({
    identity: options.identity,
    route: options.route,
    summary: options.summary,
    input: {
      ...emptyInput,
      arguments: [
        {
          name: "path",
          summary: "Target file path inside the files root.",
          required: true,
          value: stringValue,
        },
        {
          name: "hex",
          summary: "Hex-encoded bytes to write.",
          required: true,
          value: stringValue,
        },
      ],
    },
    capabilities: {},
    effectClass: "repository-local",
    effects: ["file.write"],
    ifNoResult: state.descriptor.ifNoResult,
    heldLockCause: "DOMAIN_NOTES_WRITE_HELD",
    unresolvedCaseCause: "DOMAIN_NOTES_WRITE_UNRESOLVED",
    stations: [
      station(causes, {
        ...stationWords,
        commandIdentity: options.identity,
        causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses,
        trigger: "File write confirmed by read-back.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: `${options.identity}:confirmed`,
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: options.identity,
        causeCode: "DOMAIN_NOTES_WRITE_HELD",
        trigger: "Another write to this path holds the coordination lock.",
        repairAction: "Wait for the other write to finish, then retry.",
        guidance: handoffGuidance,
        independentObservable: `${options.identity}:held`,
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: options.identity,
        causeCode: "DOMAIN_NOTES_WRITE_UNRESOLVED",
        trigger: "An earlier write to this path is unresolved.",
        repairAction: "Run pending to inspect unfinished writes.",
        guidance: handoffGuidance,
        independentObservable: `${options.identity}:unresolved`,
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: options.identity,
        causeCode: "DOMAIN_NOTES_WRITE_UNAVAILABLE",
        trigger: "State store unavailable.",
        repairAction: "Check the state folder and retry.",
        guidance: handoffGuidance,
        independentObservable: `${options.identity}:unavailable`,
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: options.identity,
        causeCode: "DOMAIN_NOTES_WRITE_UNCONFIRMED",
        trigger: "File write was not confirmed by read-back.",
        repairAction: "Run pending and inspect the target file.",
        guidance: handoffGuidance,
        independentObservable: `${options.identity}:unconfirmed`,
      }),
    ],
    run: async (input, context) => {
      const targetPath = String(input.path);
      const bytes = decodeHex(String(input.hex));
      const outcome = await state.transaction(
        context.state,
        {
          command: options.identity,
          scope: { resources: [{ resource: "file", key: targetPath }] },
          facts: { path: targetPath },
        },
        async (transaction) => {
          await transaction.record(
            "file.write",
            () => {
              if (!options.performWrite) return Promise.resolve();
              const written = writeRootedFile(filesRoot, targetPath, bytes);
              if (written.kind !== "written")
                return Promise.reject(
                  new Error(
                    written.kind === "missing"
                      ? "Target root or parent folder is missing."
                      : written.message,
                  ),
                );
              return Promise.resolve();
            },
            () => {
              const read = readRootedFile(
                filesRoot,
                targetPath,
                bytes.byteLength,
              );
              return Promise.resolve(
                read.kind === "read" && bytesEqual(read.bytes, bytes),
              );
            },
          );
        },
      );
      if (outcome.kind !== "ran") {
        const causeCode =
          outcome.kind === "held-lock"
            ? "DOMAIN_NOTES_WRITE_HELD"
            : outcome.kind === "unresolved-case"
              ? "DOMAIN_NOTES_WRITE_UNRESOLVED"
              : "DOMAIN_NOTES_WRITE_UNAVAILABLE";
        return context.result(
          { commandIdentity: options.identity, causeCode },
          {
            message: `Refused: ${outcome.kind}.`,
            data: null,
            effects: nothingChanged,
          },
        );
      }
      if (outcome.proof.transactionState === "completed")
        return context.result(
          { commandIdentity: options.identity, causeCode: "SUCCESS_COMPLETED" },
          {
            message: `Wrote ${targetPath}.`,
            data: { path: targetPath, size: bytes.byteLength },
            transaction: outcome.proof,
          },
        );
      return context.result(
        {
          commandIdentity: options.identity,
          causeCode:
            outcome.proof.transactionState === "unchanged"
              ? "DOMAIN_NOTES_WRITE_UNAVAILABLE"
              : "DOMAIN_NOTES_WRITE_UNCONFIRMED",
        },
        {
          message: `Write unconfirmed for ${targetPath}.`,
          data: null,
          transaction: outcome.proof,
        },
      );
    },
  });
}

const write = writeCommand({
  identity: "notes.write",
  route: ["write"],
  summary: "Write one file inside the files root.",
  performWrite: true,
});

const writeNoop = writeCommand({
  identity: "notes.write-noop",
  route: ["write-noop"],
  summary: "Run a transaction whose operation writes nothing.",
  performWrite: false,
});

const contract = contractFor({
  cli: "notes",
  commands: [write, writeNoop, pending],
  causes,
  state: state.descriptor,
  installedAddons: ["state"],
});

await runProcess(contract, { emergencyRecord: state.emergencyRecord })(
  process.argv.slice(2),
);
