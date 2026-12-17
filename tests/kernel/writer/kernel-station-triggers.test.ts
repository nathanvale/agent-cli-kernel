import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  changing,
  command,
  commonCauses,
  contractFor,
  station,
} from "../../../kernel/src/kernel/index.ts";
import type { CauseTable } from "../../../kernel/src/kernel/index.ts";
import { runProcessOn } from "../../../kernel/src/kernel/lifecycle.ts";
import type { KernelInjectedCause } from "../../../kernel/src/kernel/navigation.ts";
import {
  authority,
  resource,
} from "../../../kernel/src/kernel/validation/brands.ts";
import { record } from "../../../kernel/src/kernel/validation/primitives.ts";
import { readsUnchanged } from "../kernel-repair/handlers.ts";
import {
  emptyInput,
  inertState,
  refusedHandoff,
  stationWords,
  unchanged,
} from "../kernel-repair/shapes.ts";
import { recordingHost } from "../lifecycle/recording-host.ts";
import { probeBatch } from "../locks/lock-probes.ts";

const expectedTriggers: Record<
  Exclude<KernelInjectedCause, "SUCCESS_UNCHANGED">,
  string
> = {
  USAGE_INVALID_INVOCATION: "The invocation is not valid for this command.",
  USAGE_UNKNOWN_COMMAND:
    "The invocation does not match any command this CLI declares.",
  SCHEMA_INVALID_INPUT:
    "The command found the input invalid after the invocation passed its declared checks.",
  INTERNAL_PREPARATION:
    "The CLI could not prepare this command before running it.",
  INTERNAL_RESULT_UNCHANGED:
    "The command failed to produce a valid result, and nothing changed.",
  INTERNAL_RESULT_COMPLETED:
    "The command failed to produce a valid result, and all declared changes completed.",
  INTERNAL_RESULT_PARTIAL:
    "The command failed to produce a valid result, and some declared changes completed.",
  INTERNAL_RESULT_UNKNOWN:
    "The command failed to produce a valid result, and whether changes happened is not confirmed.",
  DOMAIN_DEADLINE_BEFORE_START:
    "The deadline passed before the command started running.",
  DOMAIN_DEADLINE_UNCHANGED:
    "The deadline passed after the command started, and nothing changed.",
  DOMAIN_DEADLINE_COMPLETED:
    "The deadline passed before a result, and all declared changes completed.",
  DOMAIN_DEADLINE_PARTIAL:
    "The deadline passed before a result, and some declared changes completed.",
  DOMAIN_DEADLINE_UNKNOWN:
    "The deadline passed after the command started, and whether changes happened is not confirmed.",
  DOMAIN_AUTHORITY_REQUIRED:
    "The command requires an approval grant that was not confirmed.",
};

const placeholderPattern = /^Kernel [A-Z0-9_]+\.$/;

const causes = {
  ...commonCauses,
  DOMAIN_HELD: refusedHandoff,
  DOMAIN_UNRESOLVED: refusedHandoff,
  DOMAIN_PARTIAL: {
    ...refusedHandoff,
    outcome: "failed",
    transactionState: "partially-completed",
  },
  DOMAIN_UNCONFIRMED: {
    ...refusedHandoff,
    outcome: "failed",
    transactionState: "unknown",
  },
} as const satisfies CauseTable;

const textOptionInput = {
  ...emptyInput,
  options: [
    {
      name: "--name",
      aliases: [],
      summary: "Item name.",
      required: false,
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
} as const;

function stationsOf(data: unknown): readonly Record<string, unknown>[] {
  const list: readonly unknown[] =
    record(data) && Array.isArray(data.stations) ? data.stations : [];
  return list.filter((item) => record(item));
}

const inertApprovalAddon = {
  attach() {
    return {
      capability: {
        check: () => Promise.resolve(false),
      },
      settle: () => Promise.resolve(true),
      killNow: () => undefined,
    };
  },
};

async function runPlain(contract: object, argv: readonly string[]) {
  const recorder = recordingHost();
  const code = await runProcessOn(
    contract,
    { addons: { approval: inertApprovalAddon } },
    () => recorder.host,
  )(argv);
  const stdout = recorder.writes
    .filter((item) => item.stream === "stdout")
    .map((item) => item.text)
    .join("");
  const stderr = recorder.writes
    .filter((item) => item.stream === "stderr")
    .map((item) => item.text)
    .join("");
  return { code, stdout, stderr };
}

function makePending(cli: string) {
  const identity = `${cli}.pending`;
  const ok = station(commonCauses, {
    ...stationWords,
    commandIdentity: identity,
    causeCode: "SUCCESS_UNCHANGED",
    trigger: "Unfinished work was read.",
    repairAction: null,
    guidance: {
      next: {
        kind: "instruction",
        text: "Inspect each unfinished item before another run.",
      },
    },
    independentObservable: `${identity}:read`,
  });
  return command({
    identity,
    route: ["pending"],
    summary: "List unfinished work.",
    input: emptyInput,
    capabilities: {},
    stations: [ok],
    run: (_input, context) =>
      context.result(ok, { message: "None.", data: null, effects: unchanged }),
  });
}

function buildShapeContract() {
  const state = inertState("shapes");

  const pending = makePending("shapes");

  const inspectCommand = command({
    identity: "shapes.inspect",
    route: ["inspect"],
    summary: "Inspect an item.",
    input: textOptionInput,
    capabilities: {},
    run: readsUnchanged("shapes.inspect"),
  });

  const multiEffect = changing({
    identity: "shapes.apply",
    route: ["apply"],
    summary: "Apply two effects.",
    input: { ...textOptionInput, deadlineSupported: true },
    capabilities: { approval: true },
    effectClass: "repository-local",
    effects: ["step.first", "step.second"],
    ifNoResult: state.ifNoResult,
    heldLockCause: "DOMAIN_HELD",
    unresolvedCaseCause: "DOMAIN_UNRESOLVED",
    approval: () => ({
      authority: authority("shapes.owner"),
      resource: resource("shapes.item"),
      resourceRevision: "1",
      effects: ["step.first", "step.second"],
    }),
    stations: [
      station(causes, {
        ...stationWords,
        commandIdentity: "shapes.apply",
        causeCode: "SUCCESS_COMPLETED",
        trigger: "Consumer declared completion trigger.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "shapes.apply:done",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "shapes.apply",
        causeCode: "DOMAIN_HELD",
        trigger: "Another apply is running.",
        repairAction: "Wait for the other run.",
        guidance: {
          handoff: {
            owner: "operator",
            reason: "Another apply is running.",
            inspect: [state.ifNoResult.step],
          },
        },
        independentObservable: "shapes.apply:held",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "shapes.apply",
        causeCode: "DOMAIN_UNRESOLVED",
        trigger: "An earlier apply never finished.",
        repairAction: "Run pending.",
        guidance: {
          handoff: {
            owner: "operator",
            reason: "An earlier apply never finished.",
            inspect: [state.ifNoResult.step],
          },
        },
        independentObservable: "shapes.apply:unresolved",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "shapes.apply",
        causeCode: "DOMAIN_PARTIAL",
        trigger: "Only the first effect completed.",
        repairAction: "Run pending.",
        guidance: {
          handoff: {
            owner: "operator",
            reason: "Only the first effect completed.",
            inspect: [state.ifNoResult.step],
          },
        },
        independentObservable: "shapes.apply:partial",
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: "shapes.apply",
        causeCode: "DOMAIN_UNCONFIRMED",
        trigger: "Effects could not be confirmed.",
        repairAction: "Run pending.",
        guidance: {
          handoff: {
            owner: "operator",
            reason: "Effects could not be confirmed.",
            inspect: [state.ifNoResult.step],
          },
        },
        independentObservable: "shapes.apply:unconfirmed",
      }),
    ],
    run: (_input, context) =>
      Promise.resolve(
        context.result(
          { commandIdentity: "shapes.apply", causeCode: "DOMAIN_HELD" },
          { message: "Held.", data: null, effects: unchanged },
        ),
      ),
  });

  const deadlineInspect = command({
    identity: "shapes.watch",
    route: ["watch"],
    summary: "Watch with a deadline.",
    input: { ...emptyInput, deadlineSupported: true },
    capabilities: {},
    run: readsUnchanged("shapes.watch"),
  });

  const approvedSuccess = station(commonCauses, {
    ...stationWords,
    commandIdentity: "shapes.guarded",
    causeCode: "SUCCESS_UNCHANGED",
    trigger: "Approved run succeeded.",
    repairAction: null,
    guidance: { next: { kind: "done" } },
    independentObservable: "shapes.guarded:ok",
  });

  const approvedInspect = command({
    identity: "shapes.guarded",
    route: ["guarded"],
    summary: "Run with approval.",
    input: emptyInput,
    capabilities: { approval: true },
    approval: () => ({
      authority: authority("shapes.owner"),
      resource: resource("shapes.item"),
      resourceRevision: "1",
      effects: [],
    }),
    stations: [approvedSuccess],
    run: (_input, context) =>
      context.result(approvedSuccess, {
        message: "Approved.",
        data: null,
        effects: unchanged,
      }),
  });

  return contractFor({
    cli: "shapes",
    commands: [
      pending,
      inspectCommand,
      multiEffect,
      deadlineInspect,
      approvedInspect,
    ],
    causes,
    state,
    installedAddons: ["state", "approval"],
  });
}

describe("kernel station triggers", () => {
  test("pins all 14 non-success kernel station triggers across all command shapes and preserves SUCCESS_UNCHANGED and consumer triggers", () => {
    const contract = buildShapeContract();
    const observed = new Map<string, string>();
    const identities = [
      "shapes.inspect",
      "shapes.apply",
      "shapes.watch",
      "shapes.guarded",
      "shapes.dispatch",
      "shapes.command-discovery",
    ] as const;

    for (const identity of identities) {
      for (const entry of stationsOf(contract.discoverCommand(identity))) {
        const causeCode = String(entry.causeCode);
        const trigger = String(entry.trigger);
        if (Object.hasOwn(expectedTriggers, causeCode)) {
          const previous = observed.get(causeCode);
          if (previous !== undefined) expect(trigger).toBe(previous);
          observed.set(causeCode, trigger);
        }
      }
    }

    expect([...observed.keys()].sort()).toEqual(
      Object.keys(expectedTriggers).sort(),
    );
    for (const [causeCode, expected] of Object.entries(expectedTriggers)) {
      expect(observed.get(causeCode)).toBe(expected);
      expect(expected).not.toMatch(placeholderPattern);
      expect(expected).not.toContain(causeCode);
    }

    const inspectSuccess = stationsOf(
      contract.discoverCommand("shapes.inspect"),
    ).find((entry) => entry.causeCode === "SUCCESS_UNCHANGED");
    expect(inspectSuccess?.trigger).toBe("Inspect an item.");

    const consumerSuccess = stationsOf(
      contract.discoverCommand("shapes.apply"),
    ).find((entry) => entry.causeCode === "SUCCESS_COMPLETED");
    expect(consumerSuccess?.trigger).toBe(
      "Consumer declared completion trigger.",
    );
  });

  test("command --help and --discover-command print plain triggers with no Kernel placeholder or cause code repetition", async () => {
    const contract = buildShapeContract();
    const invocations: readonly (readonly string[])[] = [
      ["inspect", "--help"],
      ["apply", "--help"],
      ["watch", "--help"],
      ["guarded", "--help"],
      ["--discover-command", "shapes.inspect"],
      ["--discover-command", "shapes.apply"],
      ["--discover-command", "shapes.watch"],
      ["--discover-command", "shapes.guarded"],
      ["--discover-command", "shapes.dispatch"],
      ["--discover-command", "shapes.command-discovery"],
    ];

    for (const argv of invocations) {
      const ran = await runPlain(contract, argv);
      expect(ran.code).toBe(0);
      expect(ran.stderr).toBe("");
      const lines = ran.stdout.split("\n");
      const headingIndex = lines.indexOf("Possible results:");
      expect(headingIndex).toBeGreaterThan(-1);
      const stationLines = lines
        .slice(headingIndex + 1)
        .filter((line) => line.startsWith("  "));
      expect(stationLines.length).toBeGreaterThan(0);
      for (const line of stationLines) {
        const match =
          /^ {2}(?:success|refused|failed) ([A-Z0-9_]+) {2}(.+)$/.exec(line);
        expect(match).not.toBeNull();
        const causeCode = match?.[1] ?? "";
        const trigger = match?.[2] ?? "";
        expect(trigger).not.toMatch(placeholderPattern);
        expect(trigger).not.toContain(causeCode);
      }
    }
  });

  test("declared check refusal exits 2 with USAGE_INVALID_INVOCATION and help states SCHEMA_INVALID_INPUT happens after declared checks", async () => {
    let entered = false;
    const boundedCommand = command({
      identity: "bounds.inspect",
      route: ["inspect"],
      summary: "Inspect a bounded name.",
      input: {
        ...emptyInput,
        options: [
          {
            name: "--name",
            aliases: [],
            summary: "Bounded item name.",
            required: false,
            repeatable: false,
            value: {
              kind: "string",
              minLength: 2,
              maxLength: 4,
              choices: null,
              pattern: null,
            },
          },
        ],
      },
      capabilities: {},
      run: (input, context) => {
        entered = true;
        return readsUnchanged("bounds.inspect")(input, context);
      },
    });
    const contract = contractFor({
      cli: "bounds",
      commands: [boundedCommand],
      causes: commonCauses,
    });

    const refused = await runPlain(contract, [
      "inspect",
      "--name",
      "x",
      "--json",
    ]);
    expect(refused.code).toBe(2);
    expect(refused.stderr).toBe("");
    expect(entered).toBe(false);
    const envelope: unknown = JSON.parse(refused.stdout);
    expect(envelope).toMatchObject({
      result: {
        commandIdentity: "bounds.inspect",
        causeCode: "USAGE_INVALID_INVOCATION",
        exitCode: 2,
      },
    });

    const accepted = await runPlain(contract, [
      "inspect",
      "--name",
      "ab",
      "--json",
    ]);
    expect(accepted.code).toBe(0);
    expect(entered).toBe(true);

    const help = await runPlain(contract, ["inspect", "--help"]);
    expect(help.code).toBe(0);
    expect(help.stderr).toBe("");
    const schemaLine = help.stdout
      .split("\n")
      .find((line) => line.includes("SCHEMA_INVALID_INPUT"));
    expect(schemaLine).toBe(
      "  refused SCHEMA_INVALID_INPUT  The command found the input invalid after the invocation passed its declared checks.",
    );
  });

  test("preserves existing station fields on every kernel station", () => {
    const contract = buildShapeContract();
    for (const identity of [
      "shapes.inspect",
      "shapes.apply",
      "shapes.dispatch",
    ] as const) {
      for (const entry of stationsOf(contract.discoverCommand(identity))) {
        const causeCode = String(entry.causeCode);
        if (!Object.hasOwn(expectedTriggers, causeCode)) continue;
        const row = Object.entries(commonCauses).find(
          ([code]) => code === causeCode,
        )?.[1];
        expect(row).toBeDefined();
        expect({
          outcome: entry.outcome,
          transactionState: entry.transactionState,
          exitCode: entry.exitCode,
        }).toEqual({
          outcome: row?.outcome,
          transactionState: row?.transactionState,
          exitCode: row?.exitCode,
        });
        expect(typeof entry.repairAction).toBe("string");
        expect(entry.guidance).toBeDefined();
      }
    }
  });

  test("property class: every generated command shape yields non-empty, single-line, code-free kernel triggers", () => {
    const state = inertState("prop");
    const pending = makePending("prop");

    const generated = [];
    let index = 0;
    for (const hasInput of [false, true]) {
      for (const deadlineSupported of [false, true]) {
        for (const needsApproval of [false, true]) {
          for (const effectMode of ["inspect", "single", "multi"] as const) {
            index += 1;
            const id = `prop.cmd${String(index)}`;
            const route = [`cmd${String(index)}`];
            const input = {
              ...(hasInput ? textOptionInput : emptyInput),
              deadlineSupported,
            };
            if (effectMode === "inspect") {
              if (needsApproval) {
                const okStation = station(commonCauses, {
                  ...stationWords,
                  commandIdentity: id,
                  causeCode: "SUCCESS_UNCHANGED",
                  trigger: `Approved inspect ${String(index)}.`,
                  repairAction: null,
                  guidance: { next: { kind: "done" } },
                  independentObservable: `${id}:ok`,
                });
                generated.push(
                  command({
                    identity: id,
                    route,
                    summary: `Inspect ${String(index)}.`,
                    input,
                    capabilities: { approval: true },
                    approval: () => ({
                      authority: authority("prop.owner"),
                      resource: resource("prop.item"),
                      resourceRevision: "1",
                      effects: [],
                    }),
                    stations: [okStation],
                    run: (_input, context) =>
                      context.result(okStation, {
                        message: "Approved.",
                        data: null,
                        effects: unchanged,
                      }),
                  }),
                );
              } else {
                generated.push(
                  command({
                    identity: id,
                    route,
                    summary: `Inspect ${String(index)}.`,
                    input,
                    capabilities: {},
                    run: readsUnchanged(id),
                  }),
                );
              }
              continue;
            }

            const effects: readonly [string, ...string[]] =
              effectMode === "single"
                ? ["only.effect"]
                : ["first.effect", "second.effect"];
            const declaredStations = [
              station(causes, {
                ...stationWords,
                commandIdentity: id,
                causeCode: "SUCCESS_COMPLETED",
                trigger: "Completed.",
                repairAction: null,
                guidance: { next: { kind: "done" } },
                independentObservable: `${id}:done`,
              }),
              station(causes, {
                ...stationWords,
                commandIdentity: id,
                causeCode: "DOMAIN_HELD",
                trigger: "Held.",
                repairAction: "Wait.",
                guidance: {
                  handoff: {
                    owner: "operator",
                    reason: "Held.",
                    inspect: [state.ifNoResult.step],
                  },
                },
                independentObservable: `${id}:held`,
              }),
              station(causes, {
                ...stationWords,
                commandIdentity: id,
                causeCode: "DOMAIN_UNRESOLVED",
                trigger: "Unresolved.",
                repairAction: "Run pending.",
                guidance: {
                  handoff: {
                    owner: "operator",
                    reason: "Unresolved.",
                    inspect: [state.ifNoResult.step],
                  },
                },
                independentObservable: `${id}:unresolved`,
              }),
              station(causes, {
                ...stationWords,
                commandIdentity: id,
                causeCode: "DOMAIN_UNCONFIRMED",
                trigger: "Unconfirmed.",
                repairAction: "Run pending.",
                guidance: {
                  handoff: {
                    owner: "operator",
                    reason: "Unconfirmed.",
                    inspect: [state.ifNoResult.step],
                  },
                },
                independentObservable: `${id}:unconfirmed`,
              }),
              ...(effectMode === "multi"
                ? [
                    station(causes, {
                      ...stationWords,
                      commandIdentity: id,
                      causeCode: "DOMAIN_PARTIAL",
                      trigger: "Partial.",
                      repairAction: "Run pending.",
                      guidance: {
                        handoff: {
                          owner: "operator",
                          reason: "Partial.",
                          inspect: [state.ifNoResult.step],
                        },
                      },
                      independentObservable: `${id}:partial`,
                    }),
                  ]
                : []),
            ];

            const changingBase = {
              identity: id,
              route,
              summary: `Change ${String(index)}.`,
              input,
              effectClass: "repository-local" as const,
              effects,
              ifNoResult: state.ifNoResult,
              heldLockCause: "DOMAIN_HELD" as const,
              unresolvedCaseCause: "DOMAIN_UNRESOLVED" as const,
              stations: declaredStations,
            };

            generated.push(
              needsApproval
                ? changing({
                    ...changingBase,
                    capabilities: { approval: true },
                    approval: () => ({
                      authority: authority("prop.owner"),
                      resource: resource("prop.item"),
                      resourceRevision: "1",
                      effects,
                    }),
                    run: (_input, context) =>
                      Promise.resolve(
                        context.result(
                          { commandIdentity: id, causeCode: "DOMAIN_HELD" },
                          { message: "Held.", data: null, effects: unchanged },
                        ),
                      ),
                  })
                : changing({
                    ...changingBase,
                    capabilities: {},
                    run: (_input, context) =>
                      Promise.resolve(
                        context.result(
                          { commandIdentity: id, causeCode: "DOMAIN_HELD" },
                          { message: "Held.", data: null, effects: unchanged },
                        ),
                      ),
                  }),
            );
          }
        }
      }
    }

    expect(generated).toHaveLength(24);
    const contract = contractFor({
      cli: "prop",
      commands: [pending, ...generated],
      causes,
      state,
      installedAddons: ["state", "approval"],
    });

    const allIdentities = contract
      .discover()
      .commands.map((entry) => entry.commandIdentity);
    expect(allIdentities.length).toBeGreaterThanOrEqual(30);

    for (const identity of allIdentities) {
      const discovered = stationsOf(contract.discoverCommand(identity));
      expect(discovered.length).toBeGreaterThan(0);
      for (const entry of discovered) {
        const causeCode = String(entry.causeCode);
        if (causeCode === "SUCCESS_UNCHANGED") continue;
        if (!Object.hasOwn(expectedTriggers, causeCode)) continue;
        const trigger = String(entry.trigger);
        expect(trigger.trim().length).toBeGreaterThan(0);
        expect(trigger).not.toContain("\n");
        expect(trigger).not.toMatch(placeholderPattern);
        expect(trigger).not.toContain(causeCode);
      }
    }
  });

  const navigationEntry = join(
    import.meta.dir,
    "../../../kernel/src/kernel/navigation.ts",
  );
  const triggerProbe = probeBatch("kernel-station-triggers-");
  const missingKeyProbe = triggerProbe(`
import type { KernelInjectedCause } from ${JSON.stringify(navigationEntry)};
type TriggerMap = Record<
  Exclude<KernelInjectedCause, "SUCCESS_UNCHANGED">,
  string
>;
// @ts-expect-error -- omitting DOMAIN_AUTHORITY_REQUIRED must fail exhaustiveness
export const incomplete: TriggerMap = {
  USAGE_INVALID_INVOCATION: "a",
  USAGE_UNKNOWN_COMMAND: "b",
  SCHEMA_INVALID_INPUT: "c",
  INTERNAL_PREPARATION: "d",
  INTERNAL_RESULT_UNCHANGED: "e",
  INTERNAL_RESULT_COMPLETED: "f",
  INTERNAL_RESULT_PARTIAL: "g",
  INTERNAL_RESULT_UNKNOWN: "h",
  DOMAIN_DEADLINE_BEFORE_START: "i",
  DOMAIN_DEADLINE_UNCHANGED: "j",
  DOMAIN_DEADLINE_COMPLETED: "k",
  DOMAIN_DEADLINE_PARTIAL: "l",
  DOMAIN_DEADLINE_UNKNOWN: "m",
};
`);
  const unguardedMissingKeyProbe = triggerProbe(`
import type { KernelInjectedCause } from ${JSON.stringify(navigationEntry)};
type TriggerMap = Record<
  Exclude<KernelInjectedCause, "SUCCESS_UNCHANGED">,
  string
>;
export const incomplete: TriggerMap = {
  USAGE_INVALID_INVOCATION: "a",
  USAGE_UNKNOWN_COMMAND: "b",
  SCHEMA_INVALID_INPUT: "c",
  INTERNAL_PREPARATION: "d",
  INTERNAL_RESULT_UNCHANGED: "e",
  INTERNAL_RESULT_COMPLETED: "f",
  INTERNAL_RESULT_PARTIAL: "g",
  INTERNAL_RESULT_UNKNOWN: "h",
  DOMAIN_DEADLINE_BEFORE_START: "i",
  DOMAIN_DEADLINE_UNCHANGED: "j",
  DOMAIN_DEADLINE_COMPLETED: "k",
  DOMAIN_DEADLINE_PARTIAL: "l",
  DOMAIN_DEADLINE_UNKNOWN: "m",
};
`);

  test(
    "omitting one key from an exhaustive kernel trigger record fails typecheck",
    async () => {
      for (const compiler of ["native", "lint-view"] as const) {
        expect(await missingKeyProbe.compile(compiler)).toMatchObject({
          exit: 0,
          stdout: "",
          stderr: "",
        });
        const failed = await unguardedMissingKeyProbe.compile(compiler);
        expect(failed.exit).not.toBe(0);
        expect(failed.stdout + failed.stderr).toContain(
          "DOMAIN_AUTHORITY_REQUIRED",
        );
      }
    },
    triggerProbe.timeout(),
  );
});
