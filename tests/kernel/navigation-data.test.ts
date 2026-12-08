import { expect, test } from "bun:test";
import {
  changing,
  command,
  commonCauses,
  contractFor,
  station,
} from "../../kernel/src/kernel/index.ts";
import type { CauseTable } from "../../kernel/src/kernel/index.ts";
import { stateAddon } from "../../kernel/src/addons/state/index.ts";
import { ownedFolders } from "../support/fixture-files.ts";
import { readsUnchanged } from "./kernel-repair/handlers.ts";
import {
  emptyInput,
  refusedHandoff,
  stationWords,
  unchanged,
} from "./kernel-repair/shapes.ts";

const folder = ownedFolders();

const cli = contractFor({ cli: "specimen", commands: [] });

function envelope(commandIdentity: string, data: unknown) {
  return {
    contractVersion: "3.0.0",
    message: "Navigation.",
    availablePaths: ["specimen.help"],
    result: {
      runId: "navigation-run",
      commandIdentity,
      outcome: "success",
      effectClass: "inspect",
      transactionState: "unchanged",
      causeCode: "SUCCESS_UNCHANGED",
      failureClass: null,
      exitCode: 0,
      data,
      retryable: false,
      repairAction: null,
      effects: {
        completed: [],
        remaining: [],
        uncertain: [],
        inventoryComplete: true,
      },
      next: { kind: "done" },
    },
  };
}

const read = command({
  identity: "specimen.read",
  route: ["read"],
  summary: "Read a note.",
  input: emptyInput,
  capabilities: {},
  run: readsUnchanged("specimen.read"),
});
const helpCli = contractFor({ cli: "specimen", commands: [read] });

test("help data is complete and agrees with executable declarations", async () => {
  const valid = helpCli.help();
  expect(Object.keys(valid).sort()).toEqual([
    "commands",
    "options",
    "summary",
    "usage",
  ]);
  expect(valid.commands).toEqual([
    {
      commandIdentity: "specimen.read",
      route: ["read"],
      summary: "Read a note.",
      effectClass: "inspect",
    },
  ]);
  expect(valid.options.map((option) => option.name).sort()).toEqual([
    "--discover",
    "--discover-all",
    "--discover-command",
    "--help",
    "--json",
    "--version",
  ]);
  expect((await helpCli.validate(envelope("specimen.help", valid))).ok).toBe(
    true,
  );
  const invalid = [
    null,
    { ...valid, commands: [] },
    { ...valid, usage: undefined },
    { ...valid, extra: true },
    { ...valid, options: [] },
    { ...valid, commands: [{ commandIdentity: "invented" }] },
  ];
  expect(invalid).toHaveLength(6);
  for (const data of invalid)
    expect((await helpCli.validate(envelope("specimen.help", data))).ok).toBe(
      false,
    );
});

test("discovery rejects missing built-ins and altered public contract fields", async () => {
  const valid = cli.discover();
  expect(valid.commands.map((entry) => entry.commandIdentity)).toEqual([
    "specimen.command-discovery",
    "specimen.discovery",
    "specimen.dispatch",
    "specimen.full-discovery",
    "specimen.help",
    "specimen.version",
  ]);
  expect(valid.exitMeanings).toEqual({
    "0": "success",
    "1": "internal",
    "2": "usage",
    "3": "domain",
    "4": "schema",
    "75": "transient",
  });
  expect((await cli.validate(envelope("specimen.discovery", valid))).ok).toBe(
    true,
  );
  const invalid = [
    null,
    { ...valid, contractVersion: "3.1.0" },
    { ...valid, commands: valid.commands.slice(1) },
    { ...valid, commands: [...valid.commands, ...valid.commands] },
    { ...valid, exitMeanings: { ...valid.exitMeanings, "75": "success" } },
    { ...valid, signalExits: { "130": "SIGINT" } },
    { ...valid, extra: true },
  ];
  expect(invalid).toHaveLength(7);
  for (const data of invalid)
    expect((await cli.validate(envelope("specimen.discovery", data))).ok).toBe(
      false,
    );
});

test("command discovery rejects invented schemas and station guidance", async () => {
  const valid = cli.discoverCommand("specimen.help");
  expect(valid).toBeDefined();
  if (!valid) throw new Error("Expected declared built-in.");
  expect(valid.command).toEqual({
    commandIdentity: "specimen.help",
    route: ["--help"],
    summary: "Show help.",
    effectClass: "inspect",
  });
  expect(valid.stations.map((entry) => entry.causeCode).sort()).toEqual([
    "INTERNAL_PREPARATION",
    "INTERNAL_RESULT_UNCHANGED",
    "SUCCESS_UNCHANGED",
  ]);
  expect(
    (await cli.validate(envelope("specimen.command-discovery", valid))).ok,
  ).toBe(true);
  const invalid = [
    null,
    { ...valid, semantics: "observed-outcomes" },
    { ...valid, command: { ...valid.command, commandIdentity: "invented" } },
    { ...valid, input: { ...valid.input, additionalOptions: true } },
    { ...valid, stations: [] },
    {
      ...valid,
      stations: valid.stations.map((entry) => ({
        ...entry,
        repairAction: "Invented repair.",
      })),
    },
    { ...valid, extra: true },
  ];
  expect(invalid).toHaveLength(7);
  for (const data of invalid)
    expect(
      (await cli.validate(envelope("specimen.command-discovery", data))).ok,
    ).toBe(false);
});

test("navigation validation does not invent an order for object keys or catalogues", async () => {
  const discovery = cli.discover();
  expect(
    (
      await cli.validate(
        envelope("specimen.discovery", {
          signalExits: discovery.signalExits,
          effectExclusions: [...discovery.effectExclusions].reverse(),
          exitMeanings: discovery.exitMeanings,
          commands: [...discovery.commands].reverse(),
          contractVersion: discovery.contractVersion,
        }),
      )
    ).ok,
  ).toBe(true);
  const command = cli.discoverCommand("specimen.help");
  if (!command) throw new Error("Expected declared built-in.");
  expect(
    (
      await cli.validate(
        envelope("specimen.command-discovery", {
          ...command,
          stations: [...command.stations].reverse(),
        }),
      )
    ).ok,
  ).toBe(true);
});

test("help group is validated on command() and changing(), exposed only in help data, and strictly validated by validData", async () => {
  const maxGroup = "G".repeat(64);
  const groupedRead = command({
    identity: "specimen.grouped",
    route: ["grouped"],
    summary: "Read grouped item.",
    group: maxGroup,
    input: emptyInput,
    capabilities: {},
    run: readsUnchanged("specimen.grouped"),
  });
  const ungroupedRead = command({
    identity: "specimen.plain",
    route: ["plain"],
    summary: "Read plain item.",
    input: emptyInput,
    capabilities: {},
    stations: [
      station(commonCauses, {
        ...stationWords,
        commandIdentity: "specimen.plain",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Read.",
        repairAction: null,
        guidance: {
          next: { kind: "instruction", text: "Inspect listed cases." },
        },
        independentObservable: "specimen.plain:read",
      }),
    ],
    run: readsUnchanged("specimen.plain"),
  });
  const stateCauses = {
    DOMAIN_SPECIMEN_LOCK_HELD: refusedHandoff,
    DOMAIN_SPECIMEN_UNRESOLVED: refusedHandoff,
  } as const satisfies CauseTable;
  const allCauses = { ...commonCauses, ...stateCauses };
  const root = folder("nav-group-state-");
  const descriptor = stateAddon({
    root,
    report: "specimen.plain",
  }).descriptor;
  const handoff = {
    handoff: {
      owner: "operator",
      reason: "Coordination refused.",
      inspect: [{ kind: "command", command: "specimen.plain", args: [] }],
    },
  } as const;
  const groupedChange = changing({
    identity: "specimen.mutate",
    route: ["mutate"],
    summary: "Mutate an item.",
    group: "Mutations",
    input: emptyInput,
    capabilities: {},
    effectClass: "repository-local",
    effects: ["specimen.write"],
    ifNoResult: descriptor.ifNoResult,
    heldLockCause: "DOMAIN_SPECIMEN_LOCK_HELD",
    unresolvedCaseCause: "DOMAIN_SPECIMEN_UNRESOLVED",
    stations: [
      station(allCauses, {
        ...stationWords,
        commandIdentity: "specimen.mutate",
        causeCode: "DOMAIN_SPECIMEN_LOCK_HELD",
        trigger: "Lock held.",
        repairAction: "Inspect plain.",
        guidance: handoff,
        independentObservable: "specimen.mutate:lock",
      }),
      station(allCauses, {
        ...stationWords,
        commandIdentity: "specimen.mutate",
        causeCode: "DOMAIN_SPECIMEN_UNRESOLVED",
        trigger: "Unresolved.",
        repairAction: "Inspect plain.",
        guidance: handoff,
        independentObservable: "specimen.mutate:unresolved",
      }),
    ],
    run: async (_input, context) =>
      Promise.resolve(
        context.result(
          {
            commandIdentity: "specimen.mutate",
            causeCode: "DOMAIN_SPECIMEN_LOCK_HELD",
          },
          { message: "Locked.", data: null, effects: unchanged },
        ),
      ),
  });
  const groupedCli = contractFor({
    cli: "specimen",
    commands: [groupedRead, ungroupedRead, groupedChange],
    causes: stateCauses,
    state: descriptor,
    installedAddons: ["state"],
  });

  const help = groupedCli.help();
  expect<unknown>(help.commands).toEqual([
    {
      commandIdentity: "specimen.grouped",
      route: ["grouped"],
      summary: "Read grouped item.",
      effectClass: "inspect",
      group: maxGroup,
    },
    {
      commandIdentity: "specimen.mutate",
      route: ["mutate"],
      summary: "Mutate an item.",
      effectClass: "repository-local",
      group: "Mutations",
    },
    {
      commandIdentity: "specimen.plain",
      route: ["plain"],
      summary: "Read plain item.",
      effectClass: "inspect",
    },
  ]);
  const plainEntry = help.commands.find(
    (entry) => entry.commandIdentity === "specimen.plain",
  );
  expect(plainEntry && Object.hasOwn(plainEntry, "group")).toBe(false);

  expect((await groupedCli.validate(envelope("specimen.help", help))).ok).toBe(
    true,
  );
  const badHelp = [
    {
      ...help,
      commands: help.commands.map((entry) =>
        entry.commandIdentity === "specimen.grouped"
          ? {
              commandIdentity: entry.commandIdentity,
              route: entry.route,
              summary: entry.summary,
              effectClass: entry.effectClass,
            }
          : entry,
      ),
    },
    {
      ...help,
      commands: help.commands.map((entry) =>
        entry.commandIdentity === "specimen.plain"
          ? { ...entry, group: "Invented" }
          : entry,
      ),
    },
    {
      ...help,
      commands: help.commands.map((entry) =>
        entry.commandIdentity === "specimen.grouped"
          ? { ...entry, extra: "leak" }
          : entry,
      ),
    },
  ];
  for (const data of badHelp)
    expect(
      (await groupedCli.validate(envelope("specimen.help", data))).ok,
    ).toBe(false);

  for (const entry of groupedCli.discover().commands)
    expect(Object.keys(entry).sort()).toEqual([
      "commandIdentity",
      "effectClass",
      "route",
      "summary",
    ]);
  for (const entry of groupedCli.discoverAll().commands)
    expect(Object.keys(entry.command).sort()).toEqual([
      "commandIdentity",
      "effectClass",
      "route",
      "summary",
    ]);
  const one = groupedCli.discoverCommand("specimen.grouped");
  expect(one && Object.keys(one.command).sort()).toEqual([
    "commandIdentity",
    "effectClass",
    "route",
    "summary",
  ]);

  const invalidGroups: readonly (readonly [unknown, string])[] = [
    [123, "group must be a string, or be left undefined."],
    ["", "group must be trimmed and non-empty."],
    ["   ", "group must be trimmed and non-empty."],
    [" Leading", "group must be trimmed and non-empty."],
    ["Trailing ", "group must be trimmed and non-empty."],
    ["G".repeat(65), "group must be at most 64 characters."],
    ["Bad\u0007Group", "group cannot contain control or format characters."],
    ["Bad\u200BGroup", "group cannot contain control or format characters."],
    ["Bad\u2028Group", "group cannot contain control or format characters."],
    ["Bad\u2029Group", "group cannot contain control or format characters."],
  ];
  for (const [badGroup, message] of invalidGroups) {
    expect(() => {
      Reflect.apply(command, undefined, [
        {
          identity: "specimen.bad",
          route: ["bad"],
          summary: "Bad group.",
          group: badGroup,
          input: emptyInput,
          capabilities: {},
          run: readsUnchanged("specimen.bad"),
        },
      ]);
    }).toThrow(message);
    expect(() => {
      Reflect.apply(changing, undefined, [
        {
          identity: "specimen.badchange",
          route: ["badchange"],
          summary: "Bad group.",
          group: badGroup,
          input: emptyInput,
          capabilities: {},
          effectClass: "repository-local",
          effects: ["specimen.write"],
          ifNoResult: descriptor.ifNoResult,
          heldLockCause: "DOMAIN_SPECIMEN_LOCK_HELD",
          unresolvedCaseCause: "DOMAIN_SPECIMEN_UNRESOLVED",
          stations: [],
          run: async () =>
            Promise.reject(new Error("Should not run invalid declaration.")),
        },
      ]);
    }).toThrow(message);
    expect(() => {
      Reflect.apply(contractFor, undefined, [
        {
          cli: "specimen",
          commands: [{ ...ungroupedRead, group: badGroup }],
        },
      ]);
    }).toThrow(message);
  }
});
