import {
  command,
  commonCauses,
  contractFor,
  station,
} from "../../../kernel/src/kernel/index.ts";
import type {
  ApprovalCapability,
  CauseTable,
  JsonValue,
  ProgramsCapability,
  RunAddon,
} from "../../../kernel/src/kernel/index.ts";
import type { RunSetup } from "../../../kernel/src/kernel/process-types.ts";
import {
  authority,
  path,
  resource,
} from "../../../kernel/src/kernel/validation/brands.ts";
import { readsUnchanged } from "../kernel-repair/handlers.ts";
import {
  emptyInput,
  inertState,
  stationWords,
  unchanged,
} from "../kernel-repair/shapes.ts";

const causes = {
  DOMAIN_TALLY_DECLINED: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
  },
  DOMAIN_TALLY_BROKEN: {
    outcome: "failed",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
  },
} as const satisfies CauseTable;
const allCauses = { ...commonCauses, ...causes };

const relayScript = "printf 'relay\\001bytes\\n'";
export const relayBytes = "relay\u0001bytes\n";

export type Behaviour =
  | { readonly kind: "success"; readonly data?: JsonValue }
  | { readonly kind: "refused"; readonly message: string }
  | { readonly kind: "failed"; readonly message: string }
  | { readonly kind: "throw" };

const tokenFile = {
  name: "--token-file",
  aliases: [],
  summary: "File whose contents are secret.",
  required: false,
  repeatable: false,
  value: {
    kind: "string",
    minLength: 1,
    maxLength: 4096,
    choices: null,
    pattern: null,
  },
} as const;

function stationsFor<const Identity extends string>(identity: Identity) {
  const next = {
    next: { kind: "instruction", text: "Read the result." },
  } as const;
  return [
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "SUCCESS_UNCHANGED",
      trigger: "Built.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      independentObservable: `${identity}:built`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_TALLY_DECLINED",
      trigger: "Declined.",
      repairAction: "Nothing to repair.",
      guidance: next,
      independentObservable: `${identity}:declined`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_TALLY_BROKEN",
      trigger: "Broke.",
      repairAction: "Inspect the site.",
      guidance: next,
      independentObservable: `${identity}:broken`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_AUTHORITY_REQUIRED",
      trigger: "The desk has not approved this site.",
      repairAction: "Ask the desk for a grant.",
      guidance: {
        handoff: {
          owner: "operator",
          reason: "The desk must approve this site.",
          inspect: [{ kind: "instruction", text: "Desk: review the site." }],
        },
      },
      independentObservable: `${identity}:denied`,
    }),
  ] as const;
}

export function tallyContract(behaviour: Behaviour) {
  const build = command({
    identity: "tally.site.build",
    route: ["site", "build"],
    summary: "Build the site.",
    input: { ...emptyInput, options: [tokenFile] },
    capabilities: {},
    stations: stationsFor("tally.site.build"),
    run: (_input, context) => {
      switch (behaviour.kind) {
        case "success":
          return context.result(
            {
              commandIdentity: "tally.site.build",
              causeCode: "SUCCESS_UNCHANGED",
            },
            {
              message: "Built.",
              data: behaviour.data ?? null,
              effects: unchanged,
            },
          );
        case "refused":
          return context.result(
            {
              commandIdentity: "tally.site.build",
              causeCode: "DOMAIN_TALLY_DECLINED",
            },
            { message: behaviour.message, data: null, effects: unchanged },
          );
        case "failed":
          return context.result(
            {
              commandIdentity: "tally.site.build",
              causeCode: "DOMAIN_TALLY_BROKEN",
            },
            { message: behaviour.message, data: null, effects: unchanged },
          );
        case "throw":
          throw new Error("The build handler failed.");
        default: {
          const unhandled: never = behaviour;
          return unhandled;
        }
      }
    },
  });
  const relay = command({
    identity: "tally.relay",
    route: ["relay"],
    summary: "Relay the CLI's own streams through one program.",
    stdio: "raw-passthrough",
    input: emptyInput,
    capabilities: { programs: true },
    stations: stationsFor("tally.relay"),
    run: async (_input, context) => {
      await context.programs.inspect({
        executable: path("/bin/sh"),
        args: ["-c", relayScript],
        stdio: "inherit",
        timeoutMilliseconds: 10_000,
        outputLimitBytes: 1,
        shutdownMilliseconds: 300,
      });
      return context.result(
        { commandIdentity: "tally.relay", causeCode: "DOMAIN_TALLY_DECLINED" },
        { message: "Relay declined.", data: null, effects: unchanged },
      );
    },
  });
  const guarded = command({
    identity: "tally.guarded",
    route: ["guarded"],
    summary: "Build the site the desk approves.",
    input: emptyInput,
    capabilities: { approval: true },
    approval: () => ({
      authority: authority("tally.desk"),
      resource: resource("tally.site"),
      resourceRevision: "1",
      effects: [],
    }),
    stations: stationsFor("tally.guarded"),
    run: (_input, context) =>
      context.result(
        { commandIdentity: "tally.guarded", causeCode: "SUCCESS_UNCHANGED" },
        { message: "Built.", data: null, effects: unchanged },
      ),
  });
  const pending = command({
    identity: "tally.pending",
    route: ["pending"],
    summary: "Report unfinished work.",
    input: emptyInput,
    capabilities: {},
    stations: [
      station(allCauses, {
        ...stationWords,
        commandIdentity: "tally.pending",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Read.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "tally.pending:read",
      }),
    ],
    run: readsUnchanged("tally.pending"),
  });
  return contractFor({
    cli: "tally",
    commands: [build, relay, guarded, pending],
    causes,
    state: inertState("tally"),
    installedAddons: ["state", "programs", "approval"],
  });
}

export type StatusWork = (context: {
  readonly signal: AbortSignal;
}) => Promise<void> | void;

export function holdingContract(work: StatusWork) {
  const hold = command({
    identity: "rc.hold",
    route: ["hold"],
    summary: "Hold until the work is done or the run is stopped.",
    input: { ...emptyInput, options: [tokenFile] },
    capabilities: {},
    stations: [
      station(commonCauses, {
        ...stationWords,
        commandIdentity: "rc.hold",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Released.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "rc.hold:released",
      }),
    ],
    run: async (_input, context) => {
      await work(context);
      return context.result(
        { commandIdentity: "rc.hold", causeCode: "SUCCESS_UNCHANGED" },
        { message: "Released.", data: null, effects: unchanged },
      );
    },
  });
  return contractFor({ cli: "rc", commands: [hold], installedAddons: [] });
}

const fakePrograms: RunAddon<ProgramsCapability> = {
  attach(run) {
    const start = () => {
      run.inheritStdio?.()?.({ kind: "exited", code: 0 });
      return Promise.resolve({
        kind: "ran" as const,
        stdout: "",
        stderr: "",
        exitCode: 0,
        terminationConfirmed: true,
        outputTruncated: false,
      });
    };
    return {
      capability: {
        inspect: start,
        supplied: start,
        domain: (effect) => ({ effect: effect.effect, start }),
      },
      settle: () => Promise.resolve(true),
      killNow: () => undefined,
    };
  },
};

export const decliningApproval: RunAddon<ApprovalCapability> = {
  attach: () => ({
    capability: Object.freeze({ check: () => Promise.resolve(false) }),
    settle: () => Promise.resolve(true),
    killNow: () => undefined,
  }),
};

export function tallySetup(
  publicRedaction?: RunSetup["publicRedaction"],
): RunSetup {
  return {
    addons: { programs: fakePrograms, approval: decliningApproval },
    ...(publicRedaction === undefined ? {} : { publicRedaction }),
  };
}
