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

test("contractFor help validates summary and agentStart strictly, exposes them only in help data, and leaves CommandSummary unchanged", async () => {
  const maxSummary = "S".repeat(240);
  const maxNote = "N".repeat(240);
  const maxCommands = [
    { command: "C".repeat(120), summary: "A".repeat(160) },
    { command: "specimen --discover --json", summary: "List every command." },
    { command: "specimen read --json", summary: "Read one specimen." },
    { command: "specimen --version", summary: "Show the installed version." },
    {
      command: "specimen --discover-all --json",
      summary: "Inspect full discovery.",
    },
    {
      command: "specimen --discover-command specimen.read --json",
      summary: "Inspect read input schema.",
    },
    { command: "specimen --help --json", summary: "Inspect help data." },
    { command: "specimen read", summary: "Read in plain text." },
  ] as const;
  const helpSpecCli = contractFor({
    cli: "specimen",
    help: {
      summary: maxSummary,
      agentStart: {
        note: maxNote,
        commands: maxCommands,
      },
    },
    commands: [read],
  });

  const valid = helpSpecCli.help();
  expect(Object.keys(valid).sort()).toEqual([
    "agentStart",
    "commands",
    "options",
    "summary",
    "usage",
  ]);
  expect(valid.summary).toBe(maxSummary);
  expect<unknown>(valid.agentStart).toEqual({
    note: maxNote,
    commands: maxCommands,
  });
  expect(
    (await helpSpecCli.validate(envelope("specimen.help", valid))).ok,
  ).toBe(true);

  const invalidHelpData = [
    { ...valid, summary: "Commands for specimen." },
    {
      usage: valid.usage,
      summary: valid.summary,
      commands: valid.commands,
      options: valid.options,
    },
    {
      ...valid,
      agentStart: {
        commands: maxCommands,
      },
    },
    {
      ...valid,
      agentStart: {
        note: maxNote,
        commands: [...maxCommands].reverse(),
      },
    },
    {
      ...valid,
      agentStart: {
        note: maxNote,
        commands: maxCommands.slice(0, 7),
      },
    },
    {
      ...valid,
      agentStart: {
        note: maxNote,
        commands: [
          ...maxCommands,
          { command: "specimen extra", summary: "Extra entry." },
        ],
      },
    },
  ];
  expect(invalidHelpData).toHaveLength(6);
  for (const data of invalidHelpData)
    expect(
      (await helpSpecCli.validate(envelope("specimen.help", data))).ok,
    ).toBe(false);

  const summaryOnlyCli = contractFor({
    cli: "specimen",
    help: { summary: "Custom summary only." },
    commands: [read],
  });
  const summaryOnlyHelp = summaryOnlyCli.help();
  expect(summaryOnlyHelp.summary).toBe("Custom summary only.");
  expect(Object.hasOwn(summaryOnlyHelp, "agentStart")).toBe(false);
  expect(
    (
      await summaryOnlyCli.validate(
        envelope("specimen.help", {
          ...summaryOnlyHelp,
          agentStart: {
            commands: [{ command: "specimen read", summary: "Invented." }],
          },
        }),
      )
    ).ok,
  ).toBe(false);

  const minHelpCli = contractFor({
    cli: "specimen",
    help: {
      summary: "A",
      agentStart: { commands: [{ command: "B", summary: "C" }] },
    },
    commands: [read],
  });
  const minHelp = minHelpCli.help();
  expect(minHelp.summary).toBe("A");
  expect<unknown>(minHelp.agentStart).toEqual({
    commands: [{ command: "B", summary: "C" }],
  });
  expect(
    minHelp.agentStart !== undefined &&
      Object.hasOwn(minHelp.agentStart, "note"),
  ).toBe(false);
  expect(
    (
      await minHelpCli.validate(
        envelope("specimen.help", {
          ...minHelp,
          agentStart: {
            note: "Invented note.",
            commands: [{ command: "B", summary: "C" }],
          },
        }),
      )
    ).ok,
  ).toBe(false);

  const minWithNoteCli = contractFor({
    cli: "specimen",
    help: {
      agentStart: {
        note: "D",
        commands: [{ command: "E", summary: "F" }],
      },
    },
    commands: [read],
  });
  expect<unknown>(minWithNoteCli.help().agentStart).toEqual({
    note: "D",
    commands: [{ command: "E", summary: "F" }],
  });

  const emptyHelpCli = contractFor({
    cli: "specimen",
    help: {},
    commands: [read],
  });
  expect(emptyHelpCli.help()).toEqual(helpCli.help());
  expect(Object.hasOwn(emptyHelpCli.help(), "agentStart")).toBe(false);

  for (const entry of helpSpecCli.discover().commands)
    expect(Object.keys(entry).sort()).toEqual([
      "commandIdentity",
      "effectClass",
      "route",
      "summary",
    ]);
  for (const entry of helpSpecCli.discoverAll().commands)
    expect(Object.keys(entry.command).sort()).toEqual([
      "commandIdentity",
      "effectClass",
      "route",
      "summary",
    ]);
  const one = helpSpecCli.discoverCommand("specimen.read");
  expect(one && Object.keys(one.command).sort()).toEqual([
    "commandIdentity",
    "effectClass",
    "route",
    "summary",
  ]);

  const helpGetter = { cli: "specimen", commands: [read] };
  Object.defineProperty(helpGetter, "help", {
    enumerable: true,
    get() {
      return { summary: "Getter." };
    },
  });
  expect(() => {
    Reflect.apply(contractFor, undefined, [helpGetter]);
  }).toThrow("help must be an own data property.");

  const summaryGetter = {};
  Object.defineProperty(summaryGetter, "summary", {
    enumerable: true,
    get() {
      return "Getter.";
    },
  });
  const agentStartGetter = {};
  Object.defineProperty(agentStartGetter, "agentStart", {
    enumerable: true,
    get() {
      return { commands: [{ command: "specimen read", summary: "Getter." }] };
    },
  });
  const noteGetter = {
    commands: [{ command: "specimen read", summary: "Valid." }],
  };
  Object.defineProperty(noteGetter, "note", {
    enumerable: true,
    get() {
      return "Getter note.";
    },
  });
  const commandsGetter = {};
  Object.defineProperty(commandsGetter, "commands", {
    enumerable: true,
    get() {
      return [{ command: "specimen read", summary: "Valid." }];
    },
  });
  const elementGetter: unknown[] = [
    { command: "specimen read", summary: "Valid." },
  ];
  Object.defineProperty(elementGetter, "0", {
    enumerable: true,
    get() {
      return { command: "specimen read", summary: "Getter." };
    },
  });
  const commandFieldGetter = { summary: "Valid." };
  Object.defineProperty(commandFieldGetter, "command", {
    enumerable: true,
    get() {
      return "specimen read";
    },
  });
  const summaryFieldGetter = { command: "specimen read" };
  Object.defineProperty(summaryFieldGetter, "summary", {
    enumerable: true,
    get() {
      return "Getter.";
    },
  });
  const sparseCommands: unknown[] = [];
  sparseCommands.length = 1;
  const extraPropCommands = [{ command: "specimen read", summary: "Valid." }];
  Object.defineProperty(extraPropCommands, "extra", {
    enumerable: true,
    value: true,
  });
  const customProtoHelp: unknown = Object.create({ summary: "Proto." });
  const customProtoAgentStart: unknown = Object.create({
    commands: [{ command: "specimen read", summary: "Proto." }],
  });
  const customProtoCommand: unknown = Object.create({
    command: "specimen read",
    summary: "Proto.",
  });

  const invalidHelpInputs: readonly (readonly [unknown, string])[] = [
    [null, "help must be a plain object, or be left undefined."],
    ["text", "help must be a plain object, or be left undefined."],
    [[], "help must be a plain object, or be left undefined."],
    [customProtoHelp, "help must be a plain object, or be left undefined."],
    [{ unknown: "x" }, "help has unknown key unknown."],
    [summaryGetter, "help.summary must be an own data property."],
    [agentStartGetter, "help.agentStart must be an own data property."],
    [{ summary: 42 }, "help.summary must be a string, or be left undefined."],
    [{ summary: "" }, "help.summary must be trimmed and non-empty."],
    [{ summary: "   " }, "help.summary must be trimmed and non-empty."],
    [{ summary: " Leading" }, "help.summary must be trimmed and non-empty."],
    [{ summary: "Trailing " }, "help.summary must be trimmed and non-empty."],
    [
      { summary: "S".repeat(241) },
      "help.summary must be at most 240 characters.",
    ],
    [
      { summary: "Bad\nSummary" },
      "help.summary cannot contain control or format characters.",
    ],
    [
      { summary: "Bad\u200BSummary" },
      "help.summary cannot contain control or format characters.",
    ],
    [
      { summary: "Bad\u2028Summary" },
      "help.summary cannot contain control or format characters.",
    ],
    [
      { summary: "Bad\u2029Summary" },
      "help.summary cannot contain control or format characters.",
    ],
    [
      { agentStart: "not-an-object" },
      "help.agentStart must be a plain object, or be left undefined.",
    ],
    [
      { agentStart: ["flat-line"] },
      "help.agentStart must be a plain object, or be left undefined.",
    ],
    [
      { agentStart: null },
      "help.agentStart must be a plain object, or be left undefined.",
    ],
    [
      { agentStart: customProtoAgentStart },
      "help.agentStart must be a plain object, or be left undefined.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "specimen read", summary: "Valid." }],
          extra: true,
        },
      },
      "help.agentStart has unknown key extra.",
    ],
    [
      { agentStart: noteGetter },
      "help.agentStart.note must be an own data property.",
    ],
    [
      { agentStart: commandsGetter },
      "help.agentStart.commands must be an own data property.",
    ],
    [
      {
        agentStart: {
          note: 42,
          commands: [{ command: "specimen read", summary: "Valid." }],
        },
      },
      "help.agentStart.note must be a string, or be left undefined.",
    ],
    [
      {
        agentStart: {
          note: "",
          commands: [{ command: "specimen read", summary: "Valid." }],
        },
      },
      "help.agentStart.note must be trimmed and non-empty.",
    ],
    [
      {
        agentStart: {
          note: "   ",
          commands: [{ command: "specimen read", summary: "Valid." }],
        },
      },
      "help.agentStart.note must be trimmed and non-empty.",
    ],
    [
      {
        agentStart: {
          note: " Leading",
          commands: [{ command: "specimen read", summary: "Valid." }],
        },
      },
      "help.agentStart.note must be trimmed and non-empty.",
    ],
    [
      {
        agentStart: {
          note: "Trailing ",
          commands: [{ command: "specimen read", summary: "Valid." }],
        },
      },
      "help.agentStart.note must be trimmed and non-empty.",
    ],
    [
      {
        agentStart: {
          note: "N".repeat(241),
          commands: [{ command: "specimen read", summary: "Valid." }],
        },
      },
      "help.agentStart.note must be at most 240 characters.",
    ],
    [
      {
        agentStart: {
          note: "Bad\nNote",
          commands: [{ command: "specimen read", summary: "Valid." }],
        },
      },
      "help.agentStart.note cannot contain control or format characters.",
    ],
    [
      {
        agentStart: {
          note: "Bad\u200BNote",
          commands: [{ command: "specimen read", summary: "Valid." }],
        },
      },
      "help.agentStart.note cannot contain control or format characters.",
    ],
    [
      {
        agentStart: {
          note: "Bad\u2028Note",
          commands: [{ command: "specimen read", summary: "Valid." }],
        },
      },
      "help.agentStart.note cannot contain control or format characters.",
    ],
    [
      {
        agentStart: {
          note: "Bad\u2029Note",
          commands: [{ command: "specimen read", summary: "Valid." }],
        },
      },
      "help.agentStart.note cannot contain control or format characters.",
    ],
    [
      { agentStart: {} },
      "help.agentStart.commands must be an array of commands.",
    ],
    [
      { agentStart: { commands: "not-an-array" } },
      "help.agentStart.commands must be an array of commands.",
    ],
    [
      { agentStart: { commands: [] } },
      "help.agentStart.commands must contain at least one entry.",
    ],
    [
      {
        agentStart: {
          commands: Array.from({ length: 9 }, (_, index) => ({
            command: `specimen step-${String(index + 1)}`,
            summary: `Step ${String(index + 1)}.`,
          })),
        },
      },
      "help.agentStart.commands must contain at most 8 entries.",
    ],
    [
      { agentStart: { commands: sparseCommands } },
      "help.agentStart.commands must be a dense array with no extra properties.",
    ],
    [
      { agentStart: { commands: extraPropCommands } },
      "help.agentStart.commands must be a dense array with no extra properties.",
    ],
    [
      { agentStart: { commands: elementGetter } },
      "help.agentStart.commands[0] must be an own data property.",
    ],
    [
      { agentStart: { commands: ["flat-line"] } },
      "help.agentStart.commands[0] must be a plain object.",
    ],
    [
      { agentStart: { commands: [customProtoCommand] } },
      "help.agentStart.commands[0] must be a plain object.",
    ],
    [
      {
        agentStart: {
          commands: [
            { command: "specimen read", summary: "Valid.", extra: "no" },
          ],
        },
      },
      "help.agentStart.commands[0] has unknown key extra.",
    ],
    [
      { agentStart: { commands: [commandFieldGetter] } },
      "help.agentStart.commands[0].command must be an own data property.",
    ],
    [
      { agentStart: { commands: [summaryFieldGetter] } },
      "help.agentStart.commands[0].summary must be an own data property.",
    ],
    [
      { agentStart: { commands: [{ command: 123, summary: "Valid." }] } },
      "help.agentStart.commands[0].command must be a string.",
    ],
    [
      { agentStart: { commands: [{ command: "", summary: "Valid." }] } },
      "help.agentStart.commands[0].command must be trimmed and non-empty.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "  specimen read", summary: "Valid." }],
        },
      },
      "help.agentStart.commands[0].command must be trimmed and non-empty.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "specimen read  ", summary: "Valid." }],
        },
      },
      "help.agentStart.commands[0].command must be trimmed and non-empty.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "C".repeat(121), summary: "Valid." }],
        },
      },
      "help.agentStart.commands[0].command must be at most 120 characters.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "Bad\u0007Cmd", summary: "Valid." }],
        },
      },
      "help.agentStart.commands[0].command cannot contain control or format characters.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "Bad\u200BCmd", summary: "Valid." }],
        },
      },
      "help.agentStart.commands[0].command cannot contain control or format characters.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "Bad\u2028Cmd", summary: "Valid." }],
        },
      },
      "help.agentStart.commands[0].command cannot contain control or format characters.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "Bad\u2029Cmd", summary: "Valid." }],
        },
      },
      "help.agentStart.commands[0].command cannot contain control or format characters.",
    ],
    [
      {
        agentStart: { commands: [{ command: "specimen read", summary: 123 }] },
      },
      "help.agentStart.commands[0].summary must be a string.",
    ],
    [
      {
        agentStart: {
          commands: [
            { command: "specimen read", summary: "Valid." },
            { command: "specimen list", summary: "" },
          ],
        },
      },
      "help.agentStart.commands[1].summary must be trimmed and non-empty.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "specimen read", summary: "  Leading" }],
        },
      },
      "help.agentStart.commands[0].summary must be trimmed and non-empty.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "specimen read", summary: "Trailing  " }],
        },
      },
      "help.agentStart.commands[0].summary must be trimmed and non-empty.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "specimen read", summary: "A".repeat(161) }],
        },
      },
      "help.agentStart.commands[0].summary must be at most 160 characters.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "specimen read", summary: "Bad\u0007Summary" }],
        },
      },
      "help.agentStart.commands[0].summary cannot contain control or format characters.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "specimen read", summary: "Bad\u200BSummary" }],
        },
      },
      "help.agentStart.commands[0].summary cannot contain control or format characters.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "specimen read", summary: "Bad\u2028Summary" }],
        },
      },
      "help.agentStart.commands[0].summary cannot contain control or format characters.",
    ],
    [
      {
        agentStart: {
          commands: [{ command: "specimen read", summary: "Bad\u2029Summary" }],
        },
      },
      "help.agentStart.commands[0].summary cannot contain control or format characters.",
    ],
  ];
  for (const [badHelp, message] of invalidHelpInputs) {
    expect(() => {
      Reflect.apply(contractFor, undefined, [
        { cli: "specimen", help: badHelp, commands: [read] },
      ]);
    }).toThrow(message);
  }
});

test("scoped contract.help(prefix) returns filtered HelpData without agentStart, includes --deadline-ms only when matched, and validates strictly", async () => {
  const familyCheck = command({
    identity: "specimen.family-check",
    route: ["family", "check"],
    summary: "Check a family.",
    group: "Checks",
    input: { ...emptyInput, deadlineSupported: true },
    capabilities: {},
    run: readsUnchanged("specimen.family-check"),
  });
  const familyMemberList = command({
    identity: "specimen.family-member-list",
    route: ["family", "member", "list"],
    summary: "List family members.",
    input: emptyInput,
    capabilities: {},
    run: readsUnchanged("specimen.family-member-list"),
  });
  const otherStatus = command({
    identity: "specimen.status",
    route: ["status"],
    summary: "Show status.",
    input: emptyInput,
    capabilities: {},
    run: readsUnchanged("specimen.status"),
  });
  const scopedCli = contractFor({
    cli: "specimen",
    help: {
      summary: "Top-level summary.",
      agentStart: {
        note: "Start at root.",
        commands: [
          { command: "specimen --discover --json", summary: "Discover." },
        ],
      },
    },
    commands: [familyCheck, familyMemberList, otherStatus],
  });

  const familyHelp = scopedCli.help(["family"]);
  expect(familyHelp).toBeDefined();
  if (!familyHelp) throw new Error("Expected scoped help for family.");
  expect(Object.keys(familyHelp).sort()).toEqual([
    "commands",
    "options",
    "summary",
    "usage",
  ]);
  expect(Object.hasOwn(familyHelp, "agentStart")).toBe(false);
  expect(familyHelp.usage).toBe("specimen family <command> [options]");
  expect(familyHelp.summary).toBe("Commands for specimen family.");
  expect<unknown>(familyHelp.commands).toEqual([
    {
      commandIdentity: "specimen.family-check",
      route: ["family", "check"],
      summary: "Check a family.",
      effectClass: "inspect",
      group: "Checks",
    },
    {
      commandIdentity: "specimen.family-member-list",
      route: ["family", "member", "list"],
      summary: "List family members.",
      effectClass: "inspect",
    },
  ]);
  expect(familyHelp.options.map((option) => option.name)).toContain(
    "--deadline-ms",
  );
  expect(
    (await scopedCli.validate(envelope("specimen.help", familyHelp))).ok,
  ).toBe(true);

  const memberHelp = scopedCli.help(["family", "member"]);
  expect(memberHelp).toBeDefined();
  if (!memberHelp) throw new Error("Expected scoped help for family member.");
  expect(memberHelp.usage).toBe("specimen family member <command> [options]");
  expect(memberHelp.summary).toBe("Commands for specimen family member.");
  expect(memberHelp.commands.map((entry) => entry.commandIdentity)).toEqual([
    "specimen.family-member-list",
  ]);
  expect(memberHelp.options.map((option) => option.name)).not.toContain(
    "--deadline-ms",
  );
  expect(
    (await scopedCli.validate(envelope("specimen.help", memberHelp))).ok,
  ).toBe(true);

  expect(scopedCli.help([])).toBeUndefined();
  expect(scopedCli.help(["unknown"])).toBeUndefined();
  expect(scopedCli.help(["family", "check"])).toBeUndefined();
  expect(scopedCli.help(["status"])).toBeUndefined();
  const sparsePrefix: string[] = [];
  sparsePrefix.length = 1;
  expect(scopedCli.help(sparsePrefix)).toBeUndefined();
  expect(Reflect.apply(scopedCli.help, scopedCli, ["family"])).toBeUndefined();

  const tampered = [
    { ...familyHelp, usage: "specimen unknown <command> [options]" },
    { ...familyHelp, summary: "Commands for specimen unknown." },
    { ...familyHelp, commands: familyHelp.commands.slice(0, 1) },
    {
      ...familyHelp,
      agentStart: {
        commands: [
          { command: "specimen --discover --json", summary: "Discover." },
        ],
      },
    },
    {
      ...memberHelp,
      usage: "specimen other <command> [options]",
      summary: "Commands for specimen other.",
    },
  ];
  expect(tampered).toHaveLength(5);
  for (const data of tampered)
    expect((await scopedCli.validate(envelope("specimen.help", data))).ok).toBe(
      false,
    );

  const helpDiscovery = scopedCli.discoverCommand("specimen.help");
  expect(helpDiscovery?.input).toEqual(emptyInput);
});

test("scoped contract.help(prefix) rejects Array subclasses, sparse arrays, getter indices, and non-enumerable indices", () => {
  const familyList = command({
    identity: "specimen.family-list",
    route: ["family", "list"],
    summary: "List families.",
    input: emptyInput,
    capabilities: {},
    run: readsUnchanged("specimen.family-list"),
  });
  const scopedCli = contractFor({
    cli: "specimen",
    commands: [familyList],
  });

  expect(scopedCli.help(["family"])).toBeDefined();

  class PrefixArray extends Array<string> {}
  const subclassPrefix = new PrefixArray("family");
  expect(scopedCli.help(subclassPrefix)).toBeUndefined();

  const sparsePrefix: string[] = [];
  sparsePrefix[1] = "family";
  expect(scopedCli.help(sparsePrefix)).toBeUndefined();

  let getterCalls = 0;
  const getterPrefix: string[] = [];
  Object.defineProperty(getterPrefix, "0", {
    enumerable: true,
    get() {
      getterCalls += 1;
      return "family";
    },
  });
  expect(scopedCli.help(getterPrefix)).toBeUndefined();
  expect(getterCalls).toBe(0);

  const nonEnumerablePrefix: string[] = [];
  Object.defineProperty(nonEnumerablePrefix, "0", {
    enumerable: false,
    value: "family",
  });
  expect(scopedCli.help(nonEnumerablePrefix)).toBeUndefined();
});
