import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import {
  changing,
  command,
  contractFor,
  runInProcess,
  station,
} from "../../../kernel/src/kernel/index.ts";
import type { MenuCapability } from "../../../kernel/src/kernel/index.ts";
import { menuAddon } from "../../../kernel/src/addons/menu/index.ts";
import { stateAddon } from "../../../kernel/src/addons/state/index.ts";
import { testFolder } from "../../support/test-folder.ts";
import {
  emptyInput,
  stationWords,
  unchanged,
} from "../kernel-repair/shapes.ts";
import { deferred } from "../lifecycle/recording-host.ts";
import {
  processWatchdog,
  settledWithin,
  spawnBounded,
  spawnPtyBounded,
} from "../kernel-repair/swarm-process.ts";
import {
  allCauses,
  baseStations,
  menuCauses,
  trackingTerminal,
} from "./menu-helpers.ts";

const menuInTransactionMessage =
  "No menu opens while a state transaction holds its coordination lock. Repair: ask before state.transaction opens, as changing.md says.";
const transactionCli = join(import.meta.dir, "fixtures/transaction-cli.ts");
const processRunBoundMilliseconds = 20_000;
const holderReadyBoundMilliseconds = 2_000;
const holderCompletionBoundMilliseconds = 2_000;

const folders: string[] = [];

afterAll(() => {
  for (const folder of folders)
    rmSync(folder, { recursive: true, force: true });
});

function ownedState() {
  const folder = testFolder("menu-transaction-");
  folders.push(folder);
  return stateAddon({
    root: join(folder, "state"),
    report: "doorway.pending",
  });
}

function changingStations<const Identity extends string>(identity: Identity) {
  return [
    ...baseStations(identity),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "SUCCESS_COMPLETED",
      trigger: "The change completed.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      independentObservable: `${identity}:completed`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_DOORWAY_FAILED",
      trigger: "The change failed.",
      repairAction: "Inspect the error and run again.",
      guidance: {
        next: { kind: "instruction", text: "Fix the handler and try again." },
      },
      independentObservable: `${identity}:failed`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_DOORWAY_LOCK_HELD",
      trigger: "Another run holds the coordination lock.",
      repairAction: "Wait for the other run to finish.",
      guidance: {
        handoff: {
          owner: "human",
          reason: "Wait for the other run to finish.",
          inspect: [{ kind: "instruction", text: "Check doorway pending." }],
        },
      },
      independentObservable: `${identity}:held`,
    }),
    station(allCauses, {
      ...stationWords,
      commandIdentity: identity,
      causeCode: "DOMAIN_DOORWAY_UNRESOLVED",
      trigger: "An unfinished case blocks this scope.",
      repairAction: "Inspect doorway pending.",
      guidance: {
        handoff: {
          owner: "human",
          reason: "Inspect doorway pending before retrying.",
          inspect: [{ kind: "instruction", text: "Run doorway pending." }],
        },
      },
      independentObservable: `${identity}:unresolved`,
    }),
  ] as const;
}

function pendingCommand(state: ReturnType<typeof ownedState>) {
  return command({
    identity: "doorway.pending",
    route: ["pending"],
    summary: "Report unfinished cases.",
    input: emptyInput,
    capabilities: {},
    stations: [
      station(allCauses, {
        ...stationWords,
        commandIdentity: "doorway.pending",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Unfinished cases reported.",
        repairAction: null,
        guidance: {
          next: {
            kind: "instruction",
            text: "Inspect any unfinished case before retrying.",
          },
        },
        independentObservable: "doorway.pending:reported",
      }),
      station(allCauses, {
        ...stationWords,
        commandIdentity: "doorway.pending",
        causeCode: "DOMAIN_DOORWAY_FAILED",
        trigger: "The state report could not be read.",
        repairAction: "Inspect the state store before retrying.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Repair or initialize the state store and try again.",
          },
        },
        independentObservable: "doorway.pending:failed",
      }),
    ],
    run: (_input, context) => {
      const report = state.report();
      if (!report.ok)
        return context.result(
          {
            commandIdentity: "doorway.pending",
            causeCode: "DOMAIN_DOORWAY_FAILED",
          },
          {
            message: `State report failed: ${report.reason}.`,
            data: null,
            effects: unchanged,
          },
        );
      const unfinished = report.unfinished.map((entry) => entry.operationId);
      return context.result(
        {
          commandIdentity: "doorway.pending",
          causeCode: "SUCCESS_UNCHANGED",
        },
        {
          message: `Unfinished: ${String(unfinished.length)}.`,
          data: { unfinished },
          effects: unchanged,
        },
      );
    },
  });
}

describe("menu refusal while a state transaction is open", () => {
  test("refuses context.menu.show called synchronously inside state.transaction without drawing, recording an effect, or leaving an unfinished case", async () => {
    const state = ownedState();
    const terminal = trackingTerminal(["\r"]);
    let caught = "";
    let effectRan = false;

    const apply = changing({
      identity: "doorway.apply",
      route: ["apply"],
      summary: "Attempt a menu inside a transaction.",
      input: emptyInput,
      capabilities: { menu: true },
      notInteractiveCause: "DOMAIN_DOORWAY_NEEDS_TERMINAL",
      effectClass: "repository-local",
      effects: ["doorway.write"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_DOORWAY_LOCK_HELD",
      unresolvedCaseCause: "DOMAIN_DOORWAY_UNRESOLVED",
      stations: changingStations("doorway.apply"),
      run: async (_input, context) => {
        const outcome = await state.transaction(
          context.state,
          {
            command: "doorway.apply",
            scope: { resources: [{ resource: "doorway", key: "sync" }] },
          },
          async (transaction) => {
            const pendingMenu = context.menu.show({
              lines: ["Choose inside transaction:"],
              rows: [{ label: "alpha", value: "a" }],
            });
            try {
              await pendingMenu;
            } catch (error) {
              caught = error instanceof Error ? error.message : String(error);
              return;
            }
            await transaction.record(
              "doorway.write",
              () => {
                effectRan = true;
                return Promise.resolve();
              },
              () => Promise.resolve(true),
            );
          },
        );
        if (outcome.kind !== "ran")
          return context.result(
            {
              commandIdentity: "doorway.apply",
              causeCode: "DOMAIN_DOORWAY_LOCK_HELD",
            },
            { message: "Held.", data: null, effects: unchanged },
          );
        if (caught !== "")
          return context.result(
            {
              commandIdentity: "doorway.apply",
              causeCode: "DOMAIN_DOORWAY_FAILED",
            },
            { message: caught, data: null, transaction: outcome.proof },
          );
        return context.result(
          {
            commandIdentity: "doorway.apply",
            causeCode: "SUCCESS_COMPLETED",
          },
          { message: "Applied.", data: null, transaction: outcome.proof },
        );
      },
    });

    const contract = contractFor({
      cli: "doorway",
      commands: [apply, pendingCommand(state)],
      causes: menuCauses,
      installedAddons: ["state", "menu"],
      state: state.descriptor,
    });
    const run = runInProcess(contract, {
      addons: { menu: menuAddon() },
      emergencyRecord: state.emergencyRecord,
      terminal: terminal.adapter,
    });

    const ran = await run(["apply"]);
    expect(caught).toBe(menuInTransactionMessage);
    expect(effectRan).toBe(false);
    expect(terminal.events).toEqual([]);
    expect(terminal.drawn).toEqual([]);
    expect(ran).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: {
        result: {
          commandIdentity: "doorway.apply",
          causeCode: "DOMAIN_DOORWAY_FAILED",
          transactionState: "unchanged",
        },
      },
    });

    const reported = await run(["pending"]);
    expect(reported).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          commandIdentity: "doorway.pending",
          causeCode: "SUCCESS_UNCHANGED",
          data: { unfinished: [] },
        },
      },
    });
  });

  test("fails the pending report instead of returning empty unfinished cases when state.report is not ok", async () => {
    const state = ownedState();
    const contract = contractFor({
      cli: "doorway",
      commands: [pendingCommand(state)],
      causes: menuCauses,
      installedAddons: ["state", "menu"],
      state: state.descriptor,
    });
    const reported = await runInProcess(contract, {
      addons: { menu: menuAddon() },
      emergencyRecord: state.emergencyRecord,
    })(["pending"]);

    expect(reported).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: {
        message: "State report failed: missing.",
        result: {
          commandIdentity: "doorway.pending",
          causeCode: "DOMAIN_DOORWAY_FAILED",
          data: null,
        },
      },
    });
  });

  test("allows a menu before state.transaction opens and completes the transaction with the picked row", async () => {
    const state = ownedState();
    const terminal = trackingTerminal(["\x1b[B", "\r"]);
    let appliedValue = "";

    const apply = changing({
      identity: "doorway.apply",
      route: ["apply"],
      summary: "Ask before opening a transaction.",
      input: emptyInput,
      capabilities: { menu: true },
      notInteractiveCause: "DOMAIN_DOORWAY_NEEDS_TERMINAL",
      effectClass: "repository-local",
      effects: ["doorway.write"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_DOORWAY_LOCK_HELD",
      unresolvedCaseCause: "DOMAIN_DOORWAY_UNRESOLVED",
      stations: changingStations("doorway.apply"),
      run: async (_input, context) => {
        const picked = await context.menu.show({
          lines: ["Choose before transaction:"],
          rows: [
            { label: "alpha", value: "val-alpha" },
            { label: "beta", value: "val-beta" },
          ],
        });
        if (picked.kind === "cancelled")
          return context.result(
            {
              commandIdentity: "doorway.apply",
              causeCode: "DOMAIN_DOORWAY_NOTHING_CHOSEN",
            },
            { message: "Cancelled.", data: null, effects: unchanged },
          );
        const outcome = await state.transaction(
          context.state,
          {
            command: "doorway.apply",
            scope: { resources: [{ resource: "doorway", key: "before" }] },
          },
          async (transaction) => {
            await transaction.record(
              "doorway.write",
              () => {
                appliedValue = picked.value;
                return Promise.resolve();
              },
              () => Promise.resolve(true),
            );
          },
        );
        if (outcome.kind !== "ran")
          return context.result(
            {
              commandIdentity: "doorway.apply",
              causeCode: "DOMAIN_DOORWAY_LOCK_HELD",
            },
            { message: "Held.", data: null, effects: unchanged },
          );
        return context.result(
          {
            commandIdentity: "doorway.apply",
            causeCode: "SUCCESS_COMPLETED",
          },
          {
            message: `Applied ${picked.value}.`,
            data: { value: picked.value },
            transaction: outcome.proof,
          },
        );
      },
    });

    const contract = contractFor({
      cli: "doorway",
      commands: [apply, pendingCommand(state)],
      causes: menuCauses,
      installedAddons: ["state", "menu"],
      state: state.descriptor,
    });
    const ran = await runInProcess(contract, {
      addons: { menu: menuAddon() },
      emergencyRecord: state.emergencyRecord,
      terminal: terminal.adapter,
    })(["apply"]);

    expect(appliedValue).toBe("val-beta");
    expect(terminal.events[0]).toBe("enter");
    expect(terminal.events.at(-1)).toBe("leave");
    expect(ran).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          commandIdentity: "doorway.apply",
          causeCode: "SUCCESS_COMPLETED",
          data: { value: "val-beta" },
        },
      },
    });
  });

  test("AC-06 misuse (M4_MENU_IN_TX): a changing command that opens a menu inside state.transaction does not complete with SUCCESS_COMPLETED", async () => {
    const state = ownedState();
    const terminal = trackingTerminal(["\r"]);
    let wrote = false;

    const misuse = changing({
      identity: "doorway.misuse",
      route: ["misuse"],
      summary: "Misuse: open a menu inside a transaction.",
      input: emptyInput,
      capabilities: { menu: true },
      notInteractiveCause: "DOMAIN_DOORWAY_NEEDS_TERMINAL",
      effectClass: "repository-local",
      effects: ["doorway.write"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_DOORWAY_LOCK_HELD",
      unresolvedCaseCause: "DOMAIN_DOORWAY_UNRESOLVED",
      stations: changingStations("doorway.misuse"),
      run: async (_input, context) => {
        const outcome = await state.transaction(
          context.state,
          {
            command: "doorway.misuse",
            scope: { resources: [{ resource: "doorway", key: "m4" }] },
          },
          async (transaction) => {
            const picked = await context.menu.show({
              lines: ["Confirm write?"],
              rows: [{ label: "yes", value: "yes" }],
            });
            if (picked.kind !== "picked") return;
            await transaction.record(
              "doorway.write",
              () => {
                wrote = true;
                return Promise.resolve();
              },
              () => Promise.resolve(true),
            );
          },
        );
        if (outcome.kind !== "ran")
          return context.result(
            {
              commandIdentity: "doorway.misuse",
              causeCode: "DOMAIN_DOORWAY_LOCK_HELD",
            },
            { message: "Held.", data: null, effects: unchanged },
          );
        return context.result(
          {
            commandIdentity: "doorway.misuse",
            causeCode: "SUCCESS_COMPLETED",
          },
          {
            message: "Wrote inside transaction.",
            data: null,
            transaction: outcome.proof,
          },
        );
      },
    });

    const contract = contractFor({
      cli: "doorway",
      commands: [misuse, pendingCommand(state)],
      causes: menuCauses,
      installedAddons: ["state", "menu"],
      state: state.descriptor,
    });
    const run = runInProcess(contract, {
      addons: { menu: menuAddon() },
      emergencyRecord: state.emergencyRecord,
      terminal: terminal.adapter,
    });

    const ran = await run(["misuse"]);
    expect(wrote).toBe(false);
    expect(terminal.events).toEqual([]);
    expect(terminal.drawn).toEqual([]);
    expect(ran).toMatchObject({
      kind: "envelope",
      exitCode: 1,
      envelope: {
        result: {
          commandIdentity: "doorway.misuse",
          causeCode: "INTERNAL_RESULT_UNCHANGED",
          transactionState: "unchanged",
        },
      },
    });
    const reported = await run(["pending"]);
    expect(reported).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          data: { unfinished: [] },
        },
      },
    });
  });

  test("enforces menu refusal across transaction phases, menu shapes, finish paths, and concurrent runs", async () => {
    const phases = [
      { phase: "before-transaction", expectAllowed: true },
      { phase: "inside-sync", expectAllowed: false },
      { phase: "inside-after-await", expectAllowed: false },
      { phase: "after-resolved-transaction", expectAllowed: true },
      { phase: "after-rejected-transaction", expectAllowed: true },
    ] as const;

    const menuShapes = [
      {
        label: "single-row-no-lines",
        request: { rows: [{ label: "only", value: "only" }] },
      },
      {
        label: "multi-row-with-lines",
        request: {
          lines: ["Header 1", "Header 2"],
          rows: [
            { label: "first", value: "first" },
            { label: "second", value: "second" },
          ],
        },
      },
    ] as const;

    for (const { phase, expectAllowed } of phases) {
      for (const shape of menuShapes) {
        const state = ownedState();
        const foreignState =
          phase === "after-rejected-transaction" ? ownedState() : undefined;
        const terminal = trackingTerminal(["\r"]);
        let menuError = "";
        let pickedValue = "";
        let transactionRejection = "";

        const runMenu = async (menu: MenuCapability) => {
          try {
            const result = await menu.show(shape.request);
            if (result.kind === "picked") pickedValue = result.value;
          } catch (error) {
            menuError = error instanceof Error ? error.message : String(error);
          }
        };

        const cmd = changing({
          identity: "doorway.phase",
          route: ["phase"],
          summary: `Check ${phase} with ${shape.label}.`,
          input: emptyInput,
          capabilities: { menu: true },
          notInteractiveCause: "DOMAIN_DOORWAY_NEEDS_TERMINAL",
          effectClass: "repository-local",
          effects: ["doorway.write"],
          ifNoResult: state.descriptor.ifNoResult,
          heldLockCause: "DOMAIN_DOORWAY_LOCK_HELD",
          unresolvedCaseCause: "DOMAIN_DOORWAY_UNRESOLVED",
          stations: changingStations("doorway.phase"),
          run: async (_input, context) => {
            if (phase === "before-transaction") await runMenu(context.menu);
            let proof:
              | Extract<
                  Awaited<ReturnType<typeof state.transaction>>,
                  { readonly kind: "ran" }
                >["proof"]
              | undefined;
            const activeState = foreignState ?? state;
            try {
              const outcome = await activeState.transaction(
                context.state,
                {
                  command: "doorway.phase",
                  scope: { resources: [{ resource: "doorway", key: phase }] },
                },
                async () => {
                  if (phase === "inside-sync") await runMenu(context.menu);
                  if (phase === "inside-after-await") {
                    await Promise.resolve();
                    await runMenu(context.menu);
                  }
                },
              );
              if (outcome.kind === "ran") proof = outcome.proof;
            } catch (error) {
              transactionRejection =
                error instanceof Error ? error.message : String(error);
              proof = undefined;
            }
            if (
              phase === "after-resolved-transaction" ||
              phase === "after-rejected-transaction"
            )
              await runMenu(context.menu);
            if (proof === undefined)
              return context.result(
                {
                  commandIdentity: "doorway.phase",
                  causeCode: "DOMAIN_DOORWAY_NOTHING_CHOSEN",
                },
                { message: "Rejected.", data: null, effects: unchanged },
              );
            return context.result(
              {
                commandIdentity: "doorway.phase",
                causeCode: "SUCCESS_UNCHANGED",
              },
              { message: "Done.", data: null, transaction: proof },
            );
          },
        });

        const contract = contractFor({
          cli: "doorway",
          commands: [cmd, pendingCommand(state)],
          causes: menuCauses,
          installedAddons: ["state", "menu"],
          state: state.descriptor,
        });
        await runInProcess(contract, {
          addons: { menu: menuAddon() },
          emergencyRecord: state.emergencyRecord,
          terminal: terminal.adapter,
        })(["phase"]);

        expect(transactionRejection).toBe(
          phase === "after-rejected-transaction"
            ? "Open state transactions through the state add-on's transaction() or close()."
            : "",
        );

        if (expectAllowed) {
          expect(menuError).toBe("");
          expect(pickedValue).toBe(shape.request.rows[0].value);
          expect(terminal.events[0]).toBe("enter");
          expect(terminal.events.at(-1)).toBe("leave");
        } else {
          expect(menuError).toBe(menuInTransactionMessage);
          expect(pickedValue).toBe("");
          expect(terminal.events).toEqual([]);
          expect(terminal.drawn).toEqual([]);
        }
      }
    }

    const state = ownedState();
    const entered = deferred();
    const release = deferred();
    let holderError = "";
    const holderTerminal = trackingTerminal(["\r"]);
    const bystanderTerminal = trackingTerminal(["\r"]);

    const hold = changing({
      identity: "doorway.hold",
      route: ["hold"],
      summary: "Hold a transaction open while another run opens a menu.",
      input: emptyInput,
      capabilities: { menu: true },
      notInteractiveCause: "DOMAIN_DOORWAY_NEEDS_TERMINAL",
      effectClass: "repository-local",
      effects: ["doorway.write"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_DOORWAY_LOCK_HELD",
      unresolvedCaseCause: "DOMAIN_DOORWAY_UNRESOLVED",
      stations: changingStations("doorway.hold"),
      run: async (_input, context) => {
        const outcome = await state.transaction(
          context.state,
          {
            command: "doorway.hold",
            scope: { resources: [{ resource: "doorway", key: "holder" }] },
          },
          async () => {
            entered.resolve();
            await release.promise;
            try {
              await context.menu.show({
                rows: [{ label: "blocked", value: "blocked" }],
              });
            } catch (error) {
              holderError =
                error instanceof Error ? error.message : String(error);
            }
          },
        );
        if (outcome.kind !== "ran")
          return context.result(
            {
              commandIdentity: "doorway.hold",
              causeCode: "DOMAIN_DOORWAY_LOCK_HELD",
            },
            { message: "Held.", data: null, effects: unchanged },
          );
        return context.result(
          {
            commandIdentity: "doorway.hold",
            causeCode: "SUCCESS_UNCHANGED",
          },
          { message: "Done.", data: null, transaction: outcome.proof },
        );
      },
    });

    const bystander = command({
      identity: "doorway.bystander",
      route: ["bystander"],
      summary: "Open a menu in a separate run.",
      input: emptyInput,
      capabilities: { menu: true },
      notInteractiveCause: "DOMAIN_DOORWAY_NEEDS_TERMINAL",
      stations: baseStations("doorway.bystander"),
      run: async (_input, context) => {
        const picked = await context.menu.show({
          rows: [{ label: "allowed", value: "allowed" }],
        });
        return context.result(
          {
            commandIdentity: "doorway.bystander",
            causeCode: "SUCCESS_UNCHANGED",
          },
          {
            message: "Picked.",
            data: picked.kind === "picked" ? { value: picked.value } : null,
            effects: unchanged,
          },
        );
      },
    });

    const contract = contractFor({
      cli: "doorway",
      commands: [hold, bystander, pendingCommand(state)],
      causes: menuCauses,
      installedAddons: ["state", "menu"],
      state: state.descriptor,
    });

    const holderRun = runInProcess(contract, {
      addons: { menu: menuAddon() },
      emergencyRecord: state.emergencyRecord,
      terminal: holderTerminal.adapter,
    })(["hold"]);
    let bystanderRan:
      | Awaited<ReturnType<ReturnType<typeof runInProcess>>>
      | undefined;
    let holderSettled:
      | Awaited<ReturnType<ReturnType<typeof runInProcess>>>
      | "expired"
      | undefined;
    try {
      const ready = await settledWithin(
        entered.promise,
        holderReadyBoundMilliseconds,
      );
      if (ready === "expired")
        throw new Error(
          `Concurrent holder did not enter its transaction within ${String(holderReadyBoundMilliseconds)} ms.`,
        );

      bystanderRan = await runInProcess(contract, {
        addons: { menu: menuAddon() },
        emergencyRecord: state.emergencyRecord,
        terminal: bystanderTerminal.adapter,
      })(["bystander"]);
    } finally {
      release.resolve();
      holderSettled = await settledWithin(
        holderRun,
        holderCompletionBoundMilliseconds,
      );
    }

    if (holderSettled === "expired")
      throw new Error(
        `Concurrent holder did not settle within ${String(holderCompletionBoundMilliseconds)} ms.`,
      );

    expect(bystanderRan).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          commandIdentity: "doorway.bystander",
          causeCode: "SUCCESS_UNCHANGED",
          data: { value: "allowed" },
        },
      },
    });
    expect(bystanderTerminal.events[0]).toBe("enter");
    expect(holderError).toBe(menuInTransactionMessage);
    expect(holderTerminal.events).toEqual([]);
  }, 10_000);

  test(
    "refuses context.menu.show inside state.transaction in a real child process without drawing, recording an effect, or leaving an unfinished case",
    async () => {
      const work = testFolder("menu-transaction-process-");
      const stateRoot = join(work, "state");
      const effectFile = join(work, "effect-recorded.txt");
      const env = {
        ...process.env,
        MENU_TRANSACTION_STATE_ROOT: stateRoot,
        MENU_TRANSACTION_EFFECT_FILE: effectFile,
      };
      let menuPromptSeen = false;
      try {
        const ran = await spawnPtyBounded(
          [process.execPath, transactionCli, "apply"],
          {
            cwd: work,
            env,
            boundMilliseconds: processRunBoundMilliseconds,
            onOutput(output, terminal) {
              if (
                !menuPromptSeen &&
                output.includes("Choose inside transaction:")
              ) {
                menuPromptSeen = true;
                terminal.write("\r");
              }
            },
          },
        );

        expect(ran.exitCode).toBe(3);
        expect(menuPromptSeen).toBe(false);
        expect(ran.output).not.toContain("Choose inside transaction:");
        expect(ran.output).not.toContain("\x1b[?25l");
        expect(ran.output).toContain(
          "doorway: No menu opens while a state transaction holds its coordination lock. Repair: ask before state.transaction opens, as changing.md says. [DOMAIN_DOORWAY_FAILED]",
        );
        expect(existsSync(effectFile)).toBe(false);

        const reported = await spawnBounded(
          [process.execPath, transactionCli, "pending", "--json"],
          {
            cwd: work,
            env,
            boundMilliseconds: processRunBoundMilliseconds,
            processGroup: true,
          },
        );
        expect(reported.exit).toBe(0);
        expect(reported.stderr).toBe("");
        const envelope: unknown = JSON.parse(reported.stdout);
        expect(envelope).toMatchObject({
          result: {
            commandIdentity: "doorway.pending",
            causeCode: "SUCCESS_UNCHANGED",
            data: { unfinished: [] },
          },
        });

        const directReport = stateAddon({
          root: stateRoot,
          report: "doorway.pending",
        }).report();
        expect(directReport.ok).toBe(true);
        if (directReport.ok) expect(directReport.unfinished).toEqual([]);
      } finally {
        rmSync(work, { recursive: true, force: true });
      }
    },
    processWatchdog(2),
  );
});
