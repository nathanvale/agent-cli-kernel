import {
  chmodSync,
  mkdirSync,
  statfsSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "bun:test";
import {
  callerProgramDisclosure,
  programDetails,
  programsAddon,
} from "../../../kernel/src/addons/programs/index.ts";
import { startFailureResult } from "../../../kernel/src/addons/programs/start-result.ts";
import { resolveCoordination } from "../../../kernel/src/addons/state/coordination.ts";
import { stateAddonWithTestSeams } from "../../../kernel/src/addons/state/fixture.ts";
import type {
  CapabilityQualificationRow,
  FactOverrides,
} from "../../../kernel/src/addons/state/fixture.ts";
import {
  appendSettlingEvent,
  readCase,
  storePaths,
} from "../../../kernel/src/addons/state/store.ts";
import type {
  CloseResult,
  TransactionResult,
} from "../../../kernel/src/addons/state/index.ts";
import {
  boundary,
  changing,
  command,
  commonCauses,
  contractFor,
  runInProcess,
  station,
  unchangedEffects,
} from "../../../kernel/src/kernel/index.ts";
import type {
  CauseTable,
  ProgramRequest,
  ProgramResult,
} from "../../../kernel/src/kernel/index.ts";
import { ownedFolders } from "../../support/fixture-files.ts";
import { spawnBounded } from "../../support/process.ts";
import { emptyInput } from "../kernel-repair/shapes.ts";
import { openTestStore } from "../state/harness.ts";

const folders = ownedFolders();
const attachedNow: { readonly killNow: () => void }[] = [];

afterEach(() => {
  for (const attached of attachedNow.splice(0)) attached.killNow();
});

const expectedCodesByPlatform: Readonly<
  Record<
    "linux" | "darwin",
    {
      readonly missing: string;
      readonly folder: string;
      readonly noExecuteBit: string;
      readonly noShebang: string;
    }
  >
> = {
  linux: {
    missing: "ENOENT",
    folder: "EACCES",
    noExecuteBit: "EACCES",
    noShebang: "ENOEXEC",
  },
  darwin: {
    missing: "ENOENT",
    folder: "EACCES",
    noExecuteBit: "EACCES",
    noShebang: "ENOEXEC",
  },
};

function currentPlatform(): "linux" | "darwin" {
  if (process.platform === "linux" || process.platform === "darwin")
    return process.platform;
  throw new Error(`Unsupported test platform: ${process.platform}`);
}

type FailureCase = {
  readonly label: "missing" | "folder" | "noExecuteBit" | "noShebang";
  readonly path: string;
  readonly expectedCode: string;
};

function createStartFailureFixtures(): readonly FailureCase[] {
  const dir = folders("ack-not-started-");
  const codes = expectedCodesByPlatform[currentPlatform()];
  const missing = join(dir, "missing-tool");
  const folder = join(dir, "a-folder");
  mkdirSync(folder);
  const noExecuteBit = join(dir, "no-execute-bit");
  writeFileSync(noExecuteBit, "#!/bin/sh\necho ok\n", { mode: 0o644 });
  chmodSync(noExecuteBit, 0o644);
  const noShebang = join(dir, "no-shebang");
  writeFileSync(noShebang, "echo ok\n", { mode: 0o755 });
  chmodSync(noShebang, 0o755);
  return [
    { label: "missing", path: missing, expectedCode: codes.missing },
    { label: "folder", path: folder, expectedCode: codes.folder },
    {
      label: "noExecuteBit",
      path: noExecuteBit,
      expectedCode: codes.noExecuteBit,
    },
    { label: "noShebang", path: noShebang, expectedCode: codes.noShebang },
  ];
}

function requestFor(executable: string): ProgramRequest {
  return {
    executable: boundary.path(executable),
    args: [],
    timeoutMilliseconds: 5_000,
    outputLimitBytes: 4_096,
    shutdownMilliseconds: 1_000,
  };
}

function attachPrograms(signal?: AbortSignal) {
  const attached = programsAddon().attach({
    runId: `run-${crypto.randomUUID()}`,
    commandIdentity: "fx.check",
    summary: `Check program start. ${callerProgramDisclosure}`,
    signal: signal ?? new AbortController().signal,
    now: () => performance.now(),
  });
  attachedNow.push(attached);
  return attached.capability;
}

describe("pinned-Bun start-failure error codes", () => {
  test("Bun 1.4.5 reports expected posix_spawn error codes for missing file, folder, non-executable file, and script without shebang", async () => {
    const cases = createStartFailureFixtures();
    for (const entry of cases) {
      let caught: unknown;
      try {
        await spawnBounded([entry.path], { processGroup: true });
      } catch (error) {
        caught = error;
      }
      expect(caught).toBeDefined();
      const code: unknown =
        typeof caught === "object" &&
        caught !== null &&
        Object.hasOwn(caught, "code")
          ? Reflect.get(caught, "code")
          : undefined;
      expect({ label: entry.label, code }).toEqual({
        label: entry.label,
        code: entry.expectedCode,
      });
    }
  });
});

describe("programs add-on not-started results", () => {
  test("inspect and supplied resolve kind not-started with program and code for all four start-failure shapes", async () => {
    const cases = createStartFailureFixtures();
    const programs = attachPrograms();
    for (const entry of cases) {
      for (const route of ["inspect", "supplied"] as const) {
        const result: ProgramResult = await programs[route](
          requestFor(entry.path),
        );
        expect(result).toMatchObject({
          kind: "not-started",
          program: entry.path,
          code: entry.expectedCode,
        });
        expect(programDetails(result)).toBeUndefined();
      }
    }
  });

  test("a request refused by admissible and a start refused because the run is stopping still reject", async () => {
    const programs = attachPrograms();
    const invalidRequest: unknown = {
      executable: "relative/tool",
      args: [],
      timeoutMilliseconds: 5_000,
      outputLimitBytes: 4_096,
      shutdownMilliseconds: 1_000,
    };
    const invalidOutcome = await Promise.resolve(
      Reflect.apply(programs.inspect, programs, [invalidRequest]),
    ).then(
      () => "resolved",
      (error: unknown) =>
        error instanceof Error ? error.message : String(error),
    );
    expect(invalidOutcome).toContain("absolute executable path");

    const controller = new AbortController();
    controller.abort();
    const stoppingPrograms = attachPrograms(controller.signal);
    const dir = folders("ack-stopping-");
    const stoppingOutcome = await stoppingPrograms
      .inspect(requestFor(join(dir, "missing-tool")))
      .then(
        () => "resolved",
        (error: unknown) =>
          error instanceof Error ? error.message : String(error),
      );
    expect(stoppingOutcome).toBe("The run is stopping; no new program starts.");
  });

  test("a handler turns not-started into its own domain refusal with a repair (exit 3, not 1) for all four start-failure shapes", async () => {
    const cases = createStartFailureFixtures();
    const causes = {
      ...commonCauses,
      DOMAIN_TOOL_NOT_STARTED: {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "next",
        carriesData: true,
      },
    } as const satisfies CauseTable;

    for (const entry of cases) {
      const checkCmd = command({
        identity: "fx.check",
        route: ["check"],
        summary: "Check external tool.",
        input: emptyInput,
        capabilities: { programs: true },
        stations: [
          station(causes, {
            commandIdentity: "fx.check",
            causeCode: "SUCCESS_UNCHANGED",
            trigger: "Tool ran.",
            repairAction: null,
            guidance: { next: { kind: "instruction", text: "Done." } },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.check:ran",
          }),
          station(causes, {
            commandIdentity: "fx.check",
            causeCode: "DOMAIN_TOOL_NOT_STARTED",
            trigger: "Tool could not start.",
            repairAction: `Install or fix executable permissions for ${entry.path}.`,
            guidance: {
              next: {
                kind: "instruction",
                text: `Fix ${entry.path} and retry.`,
              },
            },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.check:not-started",
          }),
        ],
        run: async (_input, context) => {
          const ran = await context.programs.inspect(requestFor(entry.path));
          switch (ran.kind) {
            case "not-started":
              return context.result(
                {
                  commandIdentity: "fx.check",
                  causeCode: "DOMAIN_TOOL_NOT_STARTED",
                },
                {
                  message: `Program ${ran.program} could not start (${ran.code}).`,
                  data: { program: ran.program, code: ran.code },
                  effects: unchangedEffects,
                },
              );
            case "ran":
              return context.result(
                { commandIdentity: "fx.check", causeCode: "SUCCESS_UNCHANGED" },
                { message: "Ran.", data: null, effects: unchangedEffects },
              );
            default: {
              const unhandled: never = ran;
              return unhandled;
            }
          }
        },
      });
      const contract = contractFor({
        cli: "fx",
        commands: [checkCmd],
        causes,
        installedAddons: ["programs"],
      });
      const outcome = await runInProcess(contract, {
        addons: { programs: programsAddon() },
      })(["check"]);
      expect(outcome.kind).toBe("envelope");
      if (outcome.kind !== "envelope") return;
      expect(outcome.exitCode).toBe(3);
      expect(outcome.envelope).toMatchObject({
        result: {
          causeCode: "DOMAIN_TOOL_NOT_STARTED",
          exitCode: 3,
          repairAction: `Install or fix executable permissions for ${entry.path}.`,
          data: { program: entry.path, code: entry.expectedCode },
        },
      });
    }
  });
});

describe("property-style test of start-failure class", () => {
  test("for generated real start-failure paths and runnable scripts, every result is ran or not-started, never a rejection, and programDetails is defined only for ran", async () => {
    const dir = folders("ack-prop-");
    const okZero = join(dir, "ok-0.sh");
    writeFileSync(okZero, "#!/bin/sh\nexit 0\n", { mode: 0o755 });
    chmodSync(okZero, 0o755);
    const okNonZero = join(dir, "ok-7.sh");
    writeFileSync(okNonZero, "#!/bin/sh\nexit 7\n", { mode: 0o755 });
    chmodSync(okNonZero, 0o755);
    const plainFile = join(dir, "plain.txt");
    writeFileSync(plainFile, "hello\n", { mode: 0o644 });
    chmodSync(plainFile, 0o644);
    const folder = join(dir, "folder");
    mkdirSync(folder);
    const noShebang = join(dir, "no-shebang");
    writeFileSync(noShebang, "echo hi\n", { mode: 0o755 });
    chmodSync(noShebang, 0o755);
    const loopA = join(dir, "loop-a");
    const loopB = join(dir, "loop-b");
    symlinkSync(loopB, loopA);
    symlinkSync(loopA, loopB);
    const overlong = join(dir, "a".repeat(300));

    const candidates: readonly {
      readonly path: string;
      readonly expectedKind: "ran" | "not-started";
    }[] = [
      { path: okZero, expectedKind: "ran" },
      { path: okNonZero, expectedKind: "ran" },
      { path: join(dir, "missing-1"), expectedKind: "not-started" },
      { path: join(dir, "missing-dir", "tool"), expectedKind: "not-started" },
      { path: folder, expectedKind: "not-started" },
      { path: plainFile, expectedKind: "not-started" },
      { path: join(plainFile, "child"), expectedKind: "not-started" },
      { path: noShebang, expectedKind: "not-started" },
      { path: loopA, expectedKind: "not-started" },
      { path: overlong, expectedKind: "not-started" },
    ];

    const programs = attachPrograms();
    for (const candidate of candidates) {
      const result = await programs.inspect(requestFor(candidate.path));
      expect(result.kind).toBe(candidate.expectedKind);
      switch (result.kind) {
        case "ran":
          expect(programDetails(result)).toBeDefined();
          break;
        case "not-started":
          expect(result.program).toBe(candidate.path);
          expect(result.code.length).toBeGreaterThan(0);
          expect(result.message.length).toBeGreaterThan(0);
          expect(programDetails(result)).toBeUndefined();
          break;
        default: {
          const unhandled: never = result;
          throw new Error(`Unhandled result: ${String(unhandled)}`);
        }
      }
    }
  });

  test("for generated POSIX error codes, startFailureResult returns not-started with undefined programDetails, and rejects errors lacking a code even if name or message says ENOENT", () => {
    const generatedCodes = [
      "ENOENT",
      "EACCES",
      "ENOEXEC",
      "ENOTDIR",
      "ELOOP",
      "ENAMETOOLONG",
      "EPERM",
      "ENOMEM",
      "EMFILE",
      "EAGAIN",
      "EFAULT",
      "ETXTBSY",
      ...Array.from({ length: 40 }, (_, index) => `EGEN_${String(index)}`),
    ];

    class CodedSpawnError extends Error {
      readonly code: string;
      constructor(message: string, code: string) {
        super(message);
        this.code = code;
      }
    }

    for (const code of generatedCodes) {
      const program = `/generated/tool-${code.toLowerCase()}`;
      const error = new CodedSpawnError(`spawn failed: ${code}`, code);
      const result = startFailureResult(program, error);
      expect(result).toBeDefined();
      if (result === undefined) continue;
      expect(result.kind).toBe("not-started");
      if (result.kind !== "not-started") continue;
      expect(result.program).toBe(program);
      expect(result.code).toBe(code);
      expect(result.message).toBe(`spawn failed: ${code}`);
      expect(programDetails(result)).toBeUndefined();
    }

    const uncoded = new Error("ENOENT: fake message with no code property");
    uncoded.name = "ENOENT";
    expect(startFailureResult("/generated/uncoded", uncoded)).toBeUndefined();
    expect(startFailureResult("/generated/string", "ENOENT")).toBeUndefined();
    expect(startFailureResult("/generated/null", null)).toBeUndefined();
  });
});

function hostQualification(bootIdentity: string): {
  readonly candidateRow: CapabilityQualificationRow;
  readonly factOverrides: FactOverrides;
} {
  const hostOs: "linux" | "darwin" =
    process.platform === "darwin" ? "darwin" : "linux";
  const route = resolveCoordination();
  const base = {
    id: hostOs === "linux" ? "linux-test-row" : "darwin-test-row",
    majorRelease: "7",
    observedRelease: "7.0.0-test",
    primitive: route.available ? route.route : "unavailable",
    bootIdentitySource:
      hostOs === "linux"
        ? "/proc/sys/kernel/random/boot_id"
        : "sysctl kern.bootsessionuuid",
    processIdentity: "boot identity only",
    namespace: "test",
    delegatedWriters: "other boot",
    failureCases: [
      "A state root moved to another machine: no machine identity is recorded (journal version 2 closure design, decision P).",
    ] as const,
    evidence: {
      record: "none",
      review: { session: "none", date: "none", record: "none" },
    },
  };
  if (hostOs === "darwin") {
    return {
      candidateRow: { ...base, os: "darwin", filesystem: { name: "apfs" } },
      factOverrides: {
        os: "darwin",
        release: "7.0.0-test",
        filesystem: { name: "apfs", type: statfsSync("/").type },
        bootIdentity,
      },
    };
  }
  return {
    candidateRow: {
      ...base,
      os: "linux",
      filesystem: { name: "ext4", type: 0xef53 },
    },
    factOverrides: {
      os: "linux",
      release: "7.0.0-test",
      filesystem: { name: "ext4", type: 0xef53 },
      bootIdentity,
    },
  };
}

describe("recorded effect with a program that cannot start", () => {
  test("first run leaves case unknown naming program and code, second run refuses unresolved-case with close repair, and after closing a run proceeds", async () => {
    const dir = folders("ack-recorded-not-started-");
    const stateRoot = join(dir, "state");
    const targetFile = join(dir, "target.txt");
    const missingTool = join(dir, "nonexistent-tool");
    const workingTool = join(dir, "working-tool.sh");
    writeFileSync(workingTool, `#!/bin/sh\necho applied > "${targetFile}"\n`, {
      mode: 0o755,
    });
    chmodSync(workingTool, 0o755);

    const causes = {
      ...commonCauses,
      DOMAIN_FX_UNCONFIRMED: {
        outcome: "failed",
        transactionState: "unknown",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "handoff",
      },
      DOMAIN_FX_UNRESOLVED: {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "handoff",
        carriesData: true,
      },
      DOMAIN_FX_HELD: {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "handoff",
      },
      DOMAIN_FX_UNAVAILABLE: {
        outcome: "failed",
        transactionState: "unchanged",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "handoff",
      },
    } as const satisfies CauseTable;

    function buildHarness(bootIdentity: string, toolPath: string) {
      let lastTransaction: TransactionResult<"tool.run"> | undefined;
      let lastClose: CloseResult<"case.close"> | undefined;
      const qualification = hostQualification(bootIdentity);
      const state = stateAddonWithTestSeams(
        {
          root: stateRoot,
          report: "fx.pending",
          observers: {
            "tool.run": () => Promise.resolve("excluded"),
          },
        },
        {
          fixtureLabel: "not-started-test",
          candidateRow: qualification.candidateRow,
          factOverrides: qualification.factOverrides,
        },
      );
      const pending = command({
        identity: "fx.pending",
        route: ["pending"],
        summary: "List unfinished cases.",
        input: emptyInput,
        capabilities: {},
        stations: [
          station(causes, {
            commandIdentity: "fx.pending",
            causeCode: "SUCCESS_UNCHANGED",
            trigger: "Listed.",
            repairAction: null,
            guidance: { next: { kind: "instruction", text: "Done." } },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.pending:listed",
          }),
        ],
        run: (_input, context) =>
          context.result(
            { commandIdentity: "fx.pending", causeCode: "SUCCESS_UNCHANGED" },
            { message: "Listed.", data: null, effects: unchangedEffects },
          ),
      });
      const handoff = {
        owner: "operator",
        reason: "Inspect unfinished cases.",
        inspect: [
          { kind: "command", command: "fx.pending", args: [] },
        ] as const,
      } as const;
      const applyCmd = changing({
        identity: "fx.apply",
        route: ["apply"],
        summary: "Run a tool inside a recorded effect.",
        input: emptyInput,
        capabilities: { programs: true },
        effectClass: "repository-local",
        effects: ["tool.run"] as const,
        ifNoResult: state.descriptor.ifNoResult,
        heldLockCause: "DOMAIN_FX_HELD",
        unresolvedCaseCause: "DOMAIN_FX_UNRESOLVED",
        stations: [
          station(causes, {
            commandIdentity: "fx.apply",
            causeCode: "SUCCESS_COMPLETED",
            trigger: "Tool ran.",
            repairAction: null,
            guidance: { next: { kind: "instruction", text: "Done." } },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.apply:ran",
          }),
          station(causes, {
            commandIdentity: "fx.apply",
            causeCode: "DOMAIN_FX_UNCONFIRMED",
            trigger: "Effect unconfirmed.",
            repairAction: "Inspect the unresolved case and close it.",
            guidance: { handoff },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.apply:unconfirmed",
          }),
          station(causes, {
            commandIdentity: "fx.apply",
            causeCode: "DOMAIN_FX_UNRESOLVED",
            trigger: "Unresolved case blocks scope.",
            repairAction: "Close the unresolved case with state.close.",
            guidance: { handoff },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.apply:unresolved",
          }),
          station(causes, {
            commandIdentity: "fx.apply",
            causeCode: "DOMAIN_FX_HELD",
            trigger: "Lock held.",
            repairAction: "Wait for the active run.",
            guidance: { handoff },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.apply:held",
          }),
          station(causes, {
            commandIdentity: "fx.apply",
            causeCode: "DOMAIN_FX_UNAVAILABLE",
            trigger: "State unavailable.",
            repairAction: "Check state root.",
            guidance: { handoff },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.apply:unavailable",
          }),
        ],
        run: async (_input, context) => {
          const outcome = await state.transaction(
            context.state,
            {
              command: "fx.apply",
              scope: { resources: [{ resource: "target", path: targetFile }] },
            },
            async (transaction) => {
              await transaction.record(
                "tool.run",
                (recorded) =>
                  context.programs.domain(recorded).start(requestFor(toolPath)),
                (result) => {
                  switch (result.kind) {
                    case "not-started":
                      return Promise.resolve(false);
                    case "ran": {
                      const details = programDetails(result);
                      return Promise.resolve(
                        result.exitCode === 0 &&
                          result.terminationConfirmed &&
                          details !== undefined &&
                          !details.timedOut,
                      );
                    }
                    default: {
                      const unhandled: never = result;
                      return unhandled;
                    }
                  }
                },
              );
            },
          );
          lastTransaction = outcome;
          if (outcome.kind === "unresolved-case") {
            return context.result(
              {
                commandIdentity: "fx.apply",
                causeCode: "DOMAIN_FX_UNRESOLVED",
              },
              {
                message: `Blocked by unresolved case ${outcome.operationId}.`,
                data: {
                  operationId: outcome.operationId,
                  repairAction: outcome.repairAction ?? null,
                },
                effects: unchangedEffects,
              },
            );
          }
          if (outcome.kind !== "ran") {
            return context.result(
              {
                commandIdentity: "fx.apply",
                causeCode:
                  outcome.kind === "held-lock"
                    ? "DOMAIN_FX_HELD"
                    : "DOMAIN_FX_UNAVAILABLE",
              },
              {
                message: `Refused: ${outcome.kind}.`,
                data: null,
                effects: unchangedEffects,
              },
            );
          }
          if (outcome.proof.transactionState === "completed") {
            return context.result(
              { commandIdentity: "fx.apply", causeCode: "SUCCESS_COMPLETED" },
              {
                message: "Applied.",
                data: { operationId: outcome.operationId },
                transaction: outcome.proof,
              },
            );
          }
          return context.result(
            { commandIdentity: "fx.apply", causeCode: "DOMAIN_FX_UNCONFIRMED" },
            {
              message: "Effect unconfirmed.",
              data: null,
              transaction: outcome.proof,
            },
          );
        },
      });
      const closeCmd = changing({
        identity: "fx.close",
        route: ["close"],
        summary: "Close an unresolved case.",
        input: emptyInput,
        capabilities: {},
        effectClass: "repository-local",
        effects: ["case.close"] as const,
        ifNoResult: state.descriptor.ifNoResult,
        heldLockCause: "DOMAIN_FX_HELD",
        unresolvedCaseCause: "DOMAIN_FX_UNRESOLVED",
        stations: [
          station(causes, {
            commandIdentity: "fx.close",
            causeCode: "SUCCESS_COMPLETED",
            trigger: "Closed.",
            repairAction: null,
            guidance: { next: { kind: "instruction", text: "Done." } },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.close:closed",
          }),
          station(causes, {
            commandIdentity: "fx.close",
            causeCode: "DOMAIN_FX_UNAVAILABLE",
            trigger: "Close refused.",
            repairAction: "Inspect history.",
            guidance: { handoff },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.close:refused",
          }),
          station(causes, {
            commandIdentity: "fx.close",
            causeCode: "DOMAIN_FX_HELD",
            trigger: "Lock held.",
            repairAction: "Wait.",
            guidance: { handoff },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.close:held",
          }),
          station(causes, {
            commandIdentity: "fx.close",
            causeCode: "DOMAIN_FX_UNRESOLVED",
            trigger: "Unresolved.",
            repairAction: "Inspect.",
            guidance: { handoff },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.close:unresolved",
          }),
        ],
        run: async (_input, context) => {
          const listed = state.report();
          if (!listed.ok || listed.unfinished.length !== 1)
            throw new Error("Expected one unfinished case.");
          const target = listed.unfinished[0];
          if (!target) throw new Error("Missing unfinished case.");
          const history = await state.history(target.operationId);
          if (!history.ok) throw new Error("Expected case history.");
          const closed = await state.close(context.state, {
            command: "fx.close",
            effect: "case.close",
            operationId: target.operationId,
            closureId: "closure-1",
            disposition: "not-applied",
            revision: history.history.journal.revision,
            reason: "program never started and observer excluded effect",
          });
          lastClose = closed;
          return context.result(
            {
              commandIdentity: "fx.close",
              causeCode:
                closed.kind === "closed"
                  ? "SUCCESS_COMPLETED"
                  : "DOMAIN_FX_UNAVAILABLE",
            },
            {
              message: closed.kind === "closed" ? "Closed." : "Not closed.",
              data: null,
              transaction: closed.proof,
            },
          );
        },
      });
      const contract = contractFor({
        cli: "fx",
        commands: [pending, applyCmd, closeCmd],
        causes,
        state: state.descriptor,
        installedAddons: ["state", "programs"],
      });
      const run = async (argv: readonly string[]) => {
        const result = await runInProcess(contract, {
          addons: { programs: programsAddon() },
          emergencyRecord: state.emergencyRecord,
        })(argv);
        if (result.kind !== "envelope")
          throw new Error(`Expected envelope, got ${result.kind}`);
        return {
          code: result.exitCode,
          envelope: result.envelope,
          transaction: lastTransaction,
          close: lastClose,
        };
      };
      return { state, run };
    }

    const firstHarness = buildHarness("boot-1", missingTool);
    const first = await firstHarness.run(["apply"]);
    expect(first.code).toBe(3);
    expect(first.envelope).toMatchObject({
      result: {
        causeCode: "DOMAIN_FX_UNCONFIRMED",
        transactionState: "unknown",
      },
    });

    const reported = firstHarness.state.report();
    expect(reported.ok).toBe(true);
    if (!reported.ok) return;
    expect(reported.unfinished).toHaveLength(1);
    const unfinished = reported.unfinished[0];
    expect(unfinished).toMatchObject({
      commandIdentity: "fx.apply",
      notStarted: [
        {
          effect: "tool.run",
          program: missingTool,
          code: "ENOENT",
        },
      ],
    });
    if (!unfinished) return;

    const history = await firstHarness.state.history(unfinished.operationId);
    expect(history.ok).toBe(true);
    if (history.ok) {
      expect(history.history.journal.events).toContainEqual({
        kind: "delegate-not-started",
        effect: "tool.run",
        program: missingTool,
        code: "ENOENT",
      });
    }

    const second = await firstHarness.run(["apply"]);
    expect(second.code).toBe(3);
    expect(second.transaction).toMatchObject({
      kind: "unresolved-case",
      operationId: unfinished.operationId,
      notStarted: [
        {
          effect: "tool.run",
          program: missingTool,
          code: "ENOENT",
        },
      ],
    });
    expect(second.transaction?.kind).toBe("unresolved-case");
    if (second.transaction?.kind === "unresolved-case") {
      expect(second.transaction.repairAction).toContain("state.close");
      expect(second.transaction.repairAction).toContain("delegate-recorded");
      expect(second.transaction.repairAction).toContain("machine restarts");
      expect(second.transaction.repairAction).toContain(missingTool);
      expect(second.transaction.repairAction).toContain("ENOENT");
    }

    const sameBootClose = await firstHarness.run(["close"]);
    expect(sameBootClose.code).toBe(3);
    expect(sameBootClose.close).toMatchObject({
      kind: "unavailable",
      reason: "delegate-recorded",
    });

    const closeHarness = buildHarness("boot-2", workingTool);
    const closed = await closeHarness.run(["close"]);
    expect(closed.code).toBe(0);
    expect(closed.close).toMatchObject({ kind: "closed" });

    const third = await closeHarness.run(["apply"]);
    expect(third.code).toBe(0);
    expect(third.envelope).toMatchObject({
      result: {
        causeCode: "SUCCESS_COMPLETED",
        transactionState: "completed",
      },
    });
  });

  test("store refuses malformed delegate-not-started events with missing or empty program or code as corrupt", async () => {
    const cases: readonly {
      readonly label: string;
      readonly payload: Readonly<Record<string, unknown>>;
      readonly expected: "valid" | "corrupt";
    }[] = [
      {
        label: "valid-control",
        payload: {
          effect: "tool.run",
          program: "/bin/missing",
          code: "ENOENT",
        },
        expected: "valid",
      },
      {
        label: "missing-program",
        payload: { effect: "tool.run", code: "ENOENT" },
        expected: "corrupt",
      },
      {
        label: "empty-program",
        payload: { effect: "tool.run", program: "", code: "ENOENT" },
        expected: "corrupt",
      },
      {
        label: "missing-code",
        payload: { effect: "tool.run", program: "/bin/missing" },
        expected: "corrupt",
      },
      {
        label: "empty-code",
        payload: { effect: "tool.run", program: "/bin/missing", code: "" },
        expected: "corrupt",
      },
    ];

    for (const entry of cases) {
      const dir = folders(`ack-malformed-dns-${entry.label}-`);
      const stateRoot = join(dir, "state");
      const targetFile = join(dir, "target.txt");
      const qualification = hostQualification("boot-1");
      const state = stateAddonWithTestSeams(
        {
          root: stateRoot,
          report: "fx.pending",
          observers: { "tool.run": () => Promise.resolve("excluded") },
        },
        {
          fixtureLabel: "malformed-not-started-test",
          candidateRow: qualification.candidateRow,
          factOverrides: qualification.factOverrides,
        },
      );
      const causes = {
        ...commonCauses,
        DOMAIN_FX_UNCONFIRMED: {
          outcome: "failed",
          transactionState: "unknown",
          failureClass: "domain",
          exitCode: 3,
          retryable: false,
          guidance: "handoff",
        },
        DOMAIN_FX_UNRESOLVED: {
          outcome: "refused",
          transactionState: "unchanged",
          failureClass: "domain",
          exitCode: 3,
          retryable: false,
          guidance: "handoff",
        },
        DOMAIN_FX_HELD: {
          outcome: "refused",
          transactionState: "unchanged",
          failureClass: "domain",
          exitCode: 3,
          retryable: false,
          guidance: "handoff",
        },
        DOMAIN_FX_UNAVAILABLE: {
          outcome: "failed",
          transactionState: "unchanged",
          failureClass: "domain",
          exitCode: 3,
          retryable: false,
          guidance: "handoff",
        },
      } as const satisfies CauseTable;
      const handoff = {
        owner: "operator",
        reason: "Inspect.",
        inspect: [
          { kind: "command", command: "fx.pending", args: [] },
        ] as const,
      } as const;
      const pending = command({
        identity: "fx.pending",
        route: ["pending"],
        summary: "List unfinished cases.",
        input: emptyInput,
        capabilities: {},
        stations: [
          station(causes, {
            commandIdentity: "fx.pending",
            causeCode: "SUCCESS_UNCHANGED",
            trigger: "Listed.",
            repairAction: null,
            guidance: { next: { kind: "instruction", text: "Done." } },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.pending:listed",
          }),
        ],
        run: (_input, context) =>
          context.result(
            { commandIdentity: "fx.pending", causeCode: "SUCCESS_UNCHANGED" },
            { message: "Listed.", data: null, effects: unchangedEffects },
          ),
      });
      const applyCmd = changing({
        identity: "fx.apply",
        route: ["apply"],
        summary: "Leave a case open.",
        input: emptyInput,
        capabilities: {},
        effectClass: "repository-local",
        effects: ["tool.run"] as const,
        ifNoResult: state.descriptor.ifNoResult,
        heldLockCause: "DOMAIN_FX_HELD",
        unresolvedCaseCause: "DOMAIN_FX_UNRESOLVED",
        stations: [
          station(causes, {
            commandIdentity: "fx.apply",
            causeCode: "SUCCESS_COMPLETED",
            trigger: "Done.",
            repairAction: null,
            guidance: { next: { kind: "instruction", text: "Done." } },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.apply:done",
          }),
          station(causes, {
            commandIdentity: "fx.apply",
            causeCode: "DOMAIN_FX_UNCONFIRMED",
            trigger: "Unconfirmed.",
            repairAction: "Inspect.",
            guidance: { handoff },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.apply:unconfirmed",
          }),
          station(causes, {
            commandIdentity: "fx.apply",
            causeCode: "DOMAIN_FX_UNRESOLVED",
            trigger: "Unresolved.",
            repairAction: "Inspect.",
            guidance: { handoff },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.apply:unresolved",
          }),
          station(causes, {
            commandIdentity: "fx.apply",
            causeCode: "DOMAIN_FX_HELD",
            trigger: "Held.",
            repairAction: "Wait.",
            guidance: { handoff },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.apply:held",
          }),
          station(causes, {
            commandIdentity: "fx.apply",
            causeCode: "DOMAIN_FX_UNAVAILABLE",
            trigger: "Unavailable.",
            repairAction: "Check.",
            guidance: { handoff },
            reachability: "required",
            unreachableRationale: null,
            retryDelayPolicy: { kind: "none" },
            independentObservable: "fx.apply:unavailable",
          }),
        ],
        run: async (_input, context) => {
          const outcome = await state.transaction(
            context.state,
            {
              command: "fx.apply",
              scope: { resources: [{ resource: "target", path: targetFile }] },
            },
            async (transaction) => {
              await transaction.record(
                "tool.run",
                () => Promise.resolve(undefined),
                () => Promise.resolve(false),
              );
            },
          );
          if (outcome.kind !== "ran") throw new Error("Expected ran.");
          return context.result(
            { commandIdentity: "fx.apply", causeCode: "DOMAIN_FX_UNCONFIRMED" },
            {
              message: "Unconfirmed.",
              data: null,
              transaction: outcome.proof,
            },
          );
        },
      });
      const contract = contractFor({
        cli: "fx",
        commands: [pending, applyCmd],
        causes,
        state: state.descriptor,
        installedAddons: ["state"],
      });
      const firstRun = await runInProcess(contract, {
        emergencyRecord: state.emergencyRecord,
      })(["apply"]);
      expect(firstRun.kind).toBe("envelope");
      const listed = state.report();
      expect(listed.ok).toBe(true);
      if (!listed.ok) throw new Error("Expected report.");
      const operationId = listed.unfinished[0]?.operationId;
      if (operationId === undefined) throw new Error("Expected operationId.");

      const store = openTestStore(stateRoot);
      appendSettlingEvent(
        store,
        storePaths.operationFile(operationId, "events"),
        "delegate-not-started",
        entry.payload,
      );

      const read = readCase(store, operationId);
      const history = await state.history(operationId);
      if (entry.expected === "valid") {
        expect(typeof read).toBe("object");
        expect(history.ok).toBe(true);
      } else {
        expect(read).toBe("corrupt");
        expect(history).toEqual({ ok: false, reason: "corrupt" });
      }
    }
  });
});
