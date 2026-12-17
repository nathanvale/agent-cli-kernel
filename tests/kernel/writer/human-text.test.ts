import { describe, expect, test } from "bun:test";
import {
  command,
  contractFor,
  scriptedTerminal,
} from "../../../kernel/src/kernel/index.ts";
import { renderHuman } from "../../../kernel/src/kernel/human.ts";
import { defaultColumns } from "../../../kernel/src/kernel/validation/help.ts";
import {
  runInProcessOn,
  runProcessOn,
} from "../../../kernel/src/kernel/lifecycle.ts";
import { readsUnchanged } from "../kernel-repair/handlers.ts";
import { emptyInput } from "../kernel-repair/shapes.ts";
import { bareList, slotShow } from "../kernel-repair/swarm-commands.ts";
import {
  entry,
  processWatchdog,
  spawnBounded,
} from "../kernel-repair/swarm-process.ts";
import { recordingHost } from "../lifecycle/recording-host.ts";

const stations = [
  "Possible results:",
  "  success SUCCESS_UNCHANGED  Show a title.",
  "  refused USAGE_INVALID_INVOCATION  The invocation is not valid for this command.",
  "  refused SCHEMA_INVALID_INPUT  The command found the input invalid after the invocation passed its declared checks.",
  "  refused INTERNAL_PREPARATION  The CLI could not prepare this command before running it.",
  "  failed INTERNAL_RESULT_UNCHANGED  The command failed to produce a valid result, and nothing changed.",
];

const showText = [
  "x.show (inspect)",
  "Show a title.",
  "Route: show",
  "Arguments:",
  "  item <string, length 1 to 12, pattern [a-z]+>  optional  Probe item.",
  "Options:",
  "  --title, -t <string, length 1 to 20>  required  Title.",
  "  --tag <string, length 1 to 20>  optional, repeatable  Tag.",
  "  --mode <a|b>  optional  Probe mode.",
  "  --count <integer, 1 to 9>  optional  Probe count.",
  "  --flag  optional  Probe flag.",
  ...stations,
  "",
].join("\n");

const listText = [
  "x.list (inspect)",
  "List titles.",
  "Route: list",
  "Options:",
  "  (none)",
  "Possible results:",
  "  success SUCCESS_UNCHANGED  List titles.",
  "  refused USAGE_INVALID_INVOCATION  The invocation is not valid for this command.",
  "  refused INTERNAL_PREPARATION  The CLI could not prepare this command before running it.",
  "  failed INTERNAL_RESULT_UNCHANGED  The command failed to produce a valid result, and nothing changed.",
  "",
].join("\n");

async function rendered(argv: readonly string[]) {
  const contract = contractFor({
    cli: "x",
    commands: [slotShow(), bareList()],
  });
  const result = await runInProcessOn(
    contract,
    {},
    () => recordingHost().host,
  )(argv);
  if (result.kind !== "envelope")
    throw new Error(`Expected an envelope, got ${result.kind}.`);
  expect(result.exitCode).toBe(0);
  return renderHuman("x", result.envelope);
}

async function printed(argv: readonly string[]) {
  return spawnBounded([process.execPath, entry, "slots", ...argv], {
    env: { ...process.env },
  });
}

describe("plain discovery of one command lists its input", () => {
  test("arguments and options print in declared order with their value words", async () => {
    expect(await rendered(["--discover-command", "x.show"])).toEqual([
      { stream: "stdout", text: showText },
    ]);
  });

  test("a command with no arguments or options prints no Arguments heading and Options (none)", async () => {
    expect(await rendered(["--discover-command", "x.list"])).toEqual([
      { stream: "stdout", text: listText },
    ]);
  });

  test(
    "the production entry prints the same text on stdout and exits 0",
    async () => {
      for (const [identity, expected] of [
        ["x.show", showText],
        ["x.list", listText],
      ] as const) {
        const run = await printed(["--discover-command", identity]);
        expect(run.stdout).toBe(expected);
        expect(run.stderr).toBe("");
        expect(run.exit).toBe(0);
      }
    },
    processWatchdog(2),
  );
});

const helpText = [
  "Usage: x <command> [options]",
  "Commands for x.",
  "",
  "Commands:",
  "  list  List titles.",
  "  show  Show a title.",
  "",
  "Options:",
  "  --json                         Emit one machine-readable result.",
  "  --help                         Show help.",
  "  --version                      Show the version.",
  "  --discover                     Discover commands.",
  "  --discover-all                 Discover all commands.",
  "  --discover-command <identity>  Discover one command.",
  "",
].join("\n");

describe("plain help omits internal command identities and aligns columns", () => {
  test("each command line shows the route and summary without internal identity", async () => {
    expect(await rendered(["--help"])).toEqual([
      { stream: "stdout", text: helpText },
    ]);
  });

  test(
    "the production entry prints the same help on stdout and exits 0",
    async () => {
      const run = await printed(["--help"]);
      expect(run.stdout).toBe(helpText);
      expect(run.stderr).toBe("");
      expect(run.exit).toBe(0);
    },
    processWatchdog(1),
  );
});

function makeHelpCommand(spec: {
  readonly identity: string;
  readonly route: readonly string[];
  readonly summary: string;
  readonly group?: string;
}) {
  return command({
    identity: spec.identity,
    route: spec.route,
    summary: spec.summary,
    ...(spec.group === undefined ? {} : { group: spec.group }),
    input: emptyInput,
    capabilities: {},
    run: readsUnchanged(spec.identity),
  });
}

async function runPlainHelp(
  contract: object,
  argv: readonly string[],
  hostOptions: Parameters<typeof recordingHost>[0] = {},
) {
  const recorder = recordingHost(hostOptions);
  const code = await runProcessOn(contract, {}, () => recorder.host)(argv);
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

describe("plain help width resolution, wrapping, and grouping", () => {
  test("runProcessOn wraps long descriptions with hanging indent at non-TTY 100, respects COLUMNS and TTY size, clamps 60..100, and ignores malformed COLUMNS", async () => {
    const longSummary =
      "Inspect every recorded entry in the workspace and verify that each link, heading, and metadata field conforms to the declared schema.";
    const shortCmd = makeHelpCommand({
      identity: "wiki.a",
      route: ["a"],
      summary: "Short.",
    });
    const longCmd = makeHelpCommand({
      identity: "wiki.inspect",
      route: ["inspect-all"],
      summary: longSummary,
    });
    const contract = contractFor({
      cli: "wiki",
      commands: [shortCmd, longCmd],
    });

    const nonTty = await runPlainHelp(contract, ["--help"]);
    expect(nonTty.code).toBe(0);
    expect(nonTty.stderr).toBe("");
    const nonTtyLines = nonTty.stdout.trimEnd().split("\n");
    const inspectIndex = nonTtyLines.findIndex((line) =>
      line.startsWith("  inspect-all  "),
    );
    expect(inspectIndex).toBeGreaterThan(0);
    const continuation = nonTtyLines[inspectIndex + 1] ?? "";
    expect(continuation.startsWith(" ".repeat(15))).toBe(true);
    expect(continuation.trimStart().length).toBeGreaterThan(0);
    for (const line of nonTtyLines)
      expect(line.length).toBeLessThanOrEqual(100);

    const cols60 = await runPlainHelp(contract, ["--help"], {
      env: { COLUMNS: "60" },
    });
    const cols59 = await runPlainHelp(contract, ["--help"], {
      env: { COLUMNS: "59" },
    });
    expect(cols59.stdout).toBe(cols60.stdout);
    for (const line of cols60.stdout.trimEnd().split("\n"))
      expect(line.length).toBeLessThanOrEqual(60);

    const cols100 = await runPlainHelp(contract, ["--help"], {
      env: { COLUMNS: "100" },
    });
    const cols101 = await runPlainHelp(contract, ["--help"], {
      env: { COLUMNS: "101" },
    });
    expect(cols101.stdout).toBe(cols100.stdout);
    expect(cols100.stdout).toBe(nonTty.stdout);

    const tty72 = await runPlainHelp(contract, ["--help"], {
      terminal: scriptedTerminal([], { columns: 72, rows: 24 }),
    });
    for (const line of tty72.stdout.trimEnd().split("\n"))
      expect(line.length).toBeLessThanOrEqual(72);
    expect(tty72.stdout).not.toBe(nonTty.stdout);

    const columnsWinsOverTty = await runPlainHelp(contract, ["--help"], {
      env: { COLUMNS: "64" },
      terminal: scriptedTerminal([], { columns: 96, rows: 24 }),
    });
    const cols64 = await runPlainHelp(contract, ["--help"], {
      env: { COLUMNS: "64" },
    });
    expect(columnsWinsOverTty.stdout).toBe(cols64.stdout);

    for (const malformed of ["abc", "0", "-5", "80.5", ""]) {
      const fallbackNonTty = await runPlainHelp(contract, ["--help"], {
        env: { COLUMNS: malformed },
      });
      expect(fallbackNonTty.code).toBe(0);
      expect(fallbackNonTty.stdout).toBe(nonTty.stdout);
      const fallbackTty = await runPlainHelp(contract, ["--help"], {
        env: { COLUMNS: malformed },
        terminal: scriptedTerminal([], { columns: 72, rows: 24 }),
      });
      expect(fallbackTty.code).toBe(0);
      expect(fallbackTty.stdout).toBe(tty72.stdout);
    }
  });

  test("groups 20+ commands by declared Help group first, then title-cased Subject (2+ commands), then Commands fallback, with Options last", async () => {
    const commands = [
      makeHelpCommand({
        identity: "wiki.setup.init",
        route: ["init"],
        summary: "Initialize a wiki workspace.",
        group: "Getting started",
      }),
      makeHelpCommand({
        identity: "wiki.setup.doctor",
        route: ["doctor"],
        summary: "Check workspace health.",
        group: "Getting started",
      }),
      makeHelpCommand({
        identity: "wiki.sync.push",
        route: ["push"],
        summary: "Push local updates.",
        group: "Sync",
      }),
      makeHelpCommand({
        identity: "wiki.sync.pull",
        route: ["pull"],
        summary: "Pull remote updates.",
        group: "Sync",
      }),
      ...["list", "read", "write", "rename", "delete", "search"].map((verb) =>
        makeHelpCommand({
          identity: `wiki.note.${verb}`,
          route: ["note", verb],
          summary: `${verb} a note.`,
        }),
      ),
      ...["list", "add", "remove", "rename"].map((verb) =>
        makeHelpCommand({
          identity: `wiki.tag.${verb}`,
          route: ["tag", verb],
          summary: `${verb} a tag.`,
        }),
      ),
      ...["build", "check", "clear", "stats"].map((verb) =>
        makeHelpCommand({
          identity: `wiki.index.${verb}`,
          route: ["index", verb],
          summary: `${verb} the index.`,
        }),
      ),
      makeHelpCommand({
        identity: "wiki.export.run",
        route: ["export", "run"],
        summary: "Export all notes.",
      }),
      makeHelpCommand({
        identity: "wiki.status",
        route: ["status"],
        summary: "Show workspace status.",
      }),
      makeHelpCommand({
        identity: "wiki.config",
        route: ["config"],
        summary: "Show active configuration.",
      }),
      makeHelpCommand({
        identity: "wiki.open",
        route: ["open"],
        summary: "Open the workspace folder.",
      }),
    ];
    expect(commands.length).toBeGreaterThanOrEqual(20);
    const contract = contractFor({ cli: "wiki", commands });
    const helpRun = await runPlainHelp(contract, ["--help"]);
    expect(helpRun.code).toBe(0);
    expect(helpRun.stderr).toBe("");
    for (const item of commands)
      expect(helpRun.stdout).not.toContain(`(${item.commandIdentity})`);
    const headings = helpRun.stdout
      .split("\n")
      .filter(
        (line) =>
          line.length > 0 && !line.startsWith(" ") && line.endsWith(":"),
      );
    expect(headings).toEqual([
      "Getting started:",
      "Sync:",
      "Index:",
      "Note:",
      "Tag:",
      "Commands:",
      "Options:",
    ]);

    const jsonHelp = await runPlainHelp(contract, ["--help", "--json"]);
    const parsedHelp: unknown = JSON.parse(jsonHelp.stdout);
    expect(parsedHelp).toMatchObject({
      result: {
        commandIdentity: "wiki.help",
        causeCode: "SUCCESS_UNCHANGED",
      },
    });
    const discoverJson = await runPlainHelp(contract, ["--discover", "--json"]);
    expect(discoverJson.stdout).not.toContain('"group"');
    const discoverAllJson = await runPlainHelp(contract, [
      "--discover-all",
      "--json",
    ]);
    expect(discoverAllJson.stdout).not.toContain('"group"');
    const discoverOneJson = await runPlainHelp(contract, [
      "--discover-command",
      "wiki.setup.init",
      "--json",
    ]);
    expect(discoverOneJson.stdout).not.toContain('"group"');
  });

  test("property class: generated command catalogues preserve layout, wrapping, grouping, and no-identity invariants across widths", async () => {
    const widths: readonly (readonly [number, number])[] = [
      [59, 60],
      [60, 60],
      [68, 68],
      [80, 80],
      [100, 100],
      [101, 100],
    ];
    const catalogues = [
      [],
      [
        makeHelpCommand({
          identity: "gen.solo",
          route: ["solo"],
          summary:
            "One command with a very long summary that must wrap cleanly across multiple lines without bleeding back to column zero.",
        }),
      ],
      [
        makeHelpCommand({
          identity: "gen.a",
          route: ["alpha", "one"],
          summary:
            "First alpha command with an extended description for wrapping verification.",
        }),
        makeHelpCommand({
          identity: "gen.b",
          route: ["alpha", "two"],
          summary: "Second alpha command.",
        }),
        makeHelpCommand({
          identity: "gen.c",
          route: ["beta"],
          summary: "Singleton beta command.",
        }),
        makeHelpCommand({
          identity: "gen.d",
          route: [
            "gamma",
            "super-long-subcommand-route-segment-that-exceeds-narrow-columns",
          ],
          summary:
            "Over-long route command whose description still wraps inside the column budget.",
          group: "Custom Group",
        }),
      ],
    ];
    for (const catalogue of catalogues) {
      const contract = contractFor({ cli: "gen", commands: catalogue });
      for (const [rawWidth, expectedWidth] of widths) {
        const run = await runPlainHelp(contract, ["--help"], {
          env: { COLUMNS: String(rawWidth) },
        });
        expect(run.code).toBe(0);
        expect(run.stderr).toBe("");
        const lines = run.stdout.trimEnd().split("\n");
        expect(lines[0]).toBe("Usage: gen <command> [options]");
        for (const item of catalogue)
          expect(run.stdout).not.toContain(`(${item.commandIdentity})`);
        for (const [index, line] of lines.entries()) {
          if (line.endsWith(":") && !line.startsWith(" ")) {
            const nextLine = lines[index + 1] ?? "";
            expect(nextLine.startsWith("  ")).toBe(true);
          }
          if (!line.startsWith("  gamma super-long"))
            expect(line.length).toBeLessThanOrEqual(expectedWidth);
          expect(line).toBe(line.trimEnd());
        }
        const headings = lines.filter(
          (line) => line.endsWith(":") && !line.startsWith(" "),
        );
        expect(headings[headings.length - 1]).toBe("Options:");
        if (catalogue.length === 0) expect(headings).toEqual(["Options:"]);
      }
    }
    expect<number>(defaultColumns).toBe(100);
  });

  test("merges subject and fallback commands into a matching declared Help group heading without duplicates", async () => {
    const contract = contractFor({
      cli: "merge",
      commands: [
        makeHelpCommand({
          identity: "merge.pin",
          route: ["pin"],
          summary: "Pin a note.",
          group: "Note",
        }),
        makeHelpCommand({
          identity: "merge.note.list",
          route: ["note", "list"],
          summary: "List notes.",
        }),
        makeHelpCommand({
          identity: "merge.note.read",
          route: ["note", "read"],
          summary: "Read a note.",
        }),
      ],
    });
    const run = await runPlainHelp(contract, ["--help"]);
    expect(run.code).toBe(0);
    const headings = run.stdout
      .split("\n")
      .filter(
        (line) =>
          line.length > 0 && !line.startsWith(" ") && line.endsWith(":"),
      );
    expect(headings).toEqual(["Note:", "Options:"]);
    expect(run.stdout).toContain("  pin        Pin a note.");
    expect(run.stdout).toContain("  note list  List notes.");
    expect(run.stdout).toContain("  note read  Read a note.");
  });

  test("renders declared help summary and Agent start block after Usage and before command groups, wrapping cleanly across 60..100 columns", async () => {
    const customSummary =
      "Manage personal wiki notes, links, and local indexes with deterministic machine and human output.";
    const agentStart = {
      note: "Read skills/wiki/SKILL.md before running write commands in this workspace.",
      commands: [
        {
          command: "wiki --discover --json",
          summary:
            "List every command and its effect class before running writes.",
        },
        {
          command: "wiki list",
          summary: "List notes.",
        },
      ],
    } as const;
    const listCommand = makeHelpCommand({
      identity: "wiki.list",
      route: ["list"],
      summary: "List notes.",
    });
    const noteCommand = makeHelpCommand({
      identity: "wiki.note.read",
      route: ["note", "read"],
      summary: "Read a note.",
      group: "Notes",
    });
    const contract = contractFor({
      cli: "wiki",
      help: {
        summary: customSummary,
        agentStart,
      },
      commands: [listCommand, noteCommand],
    });

    const at100 = await runPlainHelp(contract, ["--help"]);
    expect(at100.code).toBe(0);
    expect(at100.stderr).toBe("");
    const jsonHelp = await runPlainHelp(contract, ["--help", "--json"]);
    expect(jsonHelp.code).toBe(0);
    expect(jsonHelp.stderr).toBe("");
    expect(JSON.parse(jsonHelp.stdout)).toMatchObject({
      result: {
        commandIdentity: "wiki.help",
        causeCode: "SUCCESS_UNCHANGED",
        data: contract.help(),
      },
    });
    const inProcessHelp = await runInProcessOn(
      contract,
      {},
      () => recordingHost().host,
    )(["--help", "--json"]);
    expect(inProcessHelp).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          commandIdentity: "wiki.help",
          causeCode: "SUCCESS_UNCHANGED",
          data: contract.help(),
        },
      },
    });
    expect(at100.stdout).toBe(
      [
        "Usage: wiki <command> [options]",
        customSummary,
        "",
        "Start here (for AI agents):",
        "  Read skills/wiki/SKILL.md before running write commands in this workspace.",
        "  wiki --discover --json  List every command and its effect class before running writes.",
        "  wiki list               List notes.",
        "",
        "Notes:",
        "  note read  Read a note.",
        "",
        "Commands:",
        "  list  List notes.",
        "",
        "Options:",
        "  --json                         Emit one machine-readable result.",
        "  --help                         Show help.",
        "  --version                      Show the version.",
        "  --discover                     Discover commands.",
        "  --discover-all                 Discover all commands.",
        "  --discover-command <identity>  Discover one command.",
        "",
      ].join("\n"),
    );

    const at60 = await runPlainHelp(contract, ["--help"], {
      env: { COLUMNS: "60" },
    });
    expect(at60.code).toBe(0);
    const lines60 = at60.stdout.trimEnd().split("\n");
    expect(lines60[0]).toBe("Usage: wiki <command> [options]");
    const startIndex = lines60.indexOf("Start here (for AI agents):");
    const notesIndex = lines60.indexOf("Notes:");
    expect(startIndex).toBeGreaterThan(1);
    expect(notesIndex).toBeGreaterThan(startIndex + 2);
    const startBody60 = lines60.slice(startIndex + 1, notesIndex - 1);
    expect(startBody60).toEqual([
      "  Read skills/wiki/SKILL.md before running write commands in",
      "  this workspace.",
      "  wiki --discover --json  List every command and its effect",
      "                          class before running writes.",
      "  wiki list               List notes.",
    ]);
    for (const line of lines60) expect(line.length).toBeLessThanOrEqual(60);

    const summaryOnlyContract = contractFor({
      cli: "wiki",
      help: { summary: "Personal wiki CLI." },
      commands: [listCommand],
    });
    const summaryOnly = await runPlainHelp(summaryOnlyContract, ["--help"]);
    expect(summaryOnly.stdout).not.toContain("Start here (for AI agents):");
    expect(summaryOnly.stdout.split("\n")[1]).toBe("Personal wiki CLI.");

    const startOnlyContract = contractFor({
      cli: "wiki",
      help: {
        agentStart: {
          commands: [
            {
              command: "wiki --discover --json",
              summary: "Inspect every command.",
            },
            {
              command: "wiki list",
              summary: "List notes.",
            },
          ],
        },
      },
      commands: [listCommand],
    });
    const startOnly = await runPlainHelp(startOnlyContract, ["--help"]);
    expect(startOnly.stdout.split("\n").slice(0, 6)).toEqual([
      "Usage: wiki <command> [options]",
      "Commands for wiki.",
      "",
      "Start here (for AI agents):",
      "  wiki --discover --json  Inspect every command.",
      "  wiki list               List notes.",
    ]);
  });

  test("renderHuman sanitizes control characters in agentStart even if passed untrusted help data", () => {
    const writes = renderHuman("wiki", {
      contractVersion: "3.0.0",
      message: "Help.",
      availablePaths: ["wiki.help"],
      result: {
        runId: "help-run",
        commandIdentity: "wiki.help",
        outcome: "success",
        effectClass: "inspect",
        transactionState: "unchanged",
        causeCode: "SUCCESS_UNCHANGED",
        failureClass: null,
        exitCode: 0,
        data: {
          usage: "wiki <command> [options]",
          summary: "Safe\u001b[31m summary.",
          agentStart: {
            note: "Read\u2028note\u0007first.",
            commands: [
              {
                command: "wiki\nlist\u200B",
                summary: "First\nline\u0007here.",
              },
            ],
          },
          commands: [],
          options: [],
        },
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
    });
    expect(writes).toEqual([
      {
        stream: "stdout",
        text: [
          "Usage: wiki <command> [options]",
          "Safe [31m summary.",
          "",
          "Start here (for AI agents):",
          "  Read note first.",
          "  wiki list  First line here.",
          "",
        ].join("\n"),
      },
    ]);
  });

  test("property class: generated help summary and agentStart combinations preserve Usage-first, ordering, hanging indent, and width bounds across 60..100 columns", async () => {
    const summaries = [
      undefined,
      "Short summary.",
      "A long CLI summary that spans multiple sentences so wrapping is exercised at narrow and medium terminal widths without exceeding the column cap.",
    ];
    const starts = [
      undefined,
      {
        commands: [
          {
            command: "gen --discover --json",
            summary: "Inspect every command.",
          },
        ],
      },
      {
        note: "Read the shipped skill file before running any state-changing command in this repository.",
        commands: [
          {
            command: "gen --discover --json",
            summary:
              "Use --json for machine-readable envelopes and inspect every command summary and effect class.",
          },
          {
            command: "gen list",
            summary: "List items in the workspace.",
          },
          {
            command: "gen --version",
            summary: "Check the installed version.",
          },
        ],
      },
    ] as const;
    const widths: readonly (readonly [number, number])[] = [
      [59, 60],
      [60, 60],
      [74, 74],
      [100, 100],
      [120, 100],
    ];
    const cmd = makeHelpCommand({
      identity: "gen.list",
      route: ["list"],
      summary: "List items.",
    });
    for (const summary of summaries) {
      for (const agentStart of starts) {
        const helpConfig =
          summary === undefined && agentStart === undefined
            ? undefined
            : {
                ...(summary === undefined ? {} : { summary }),
                ...(agentStart === undefined ? {} : { agentStart }),
              };
        const contract = contractFor({
          cli: "gen",
          ...(helpConfig === undefined ? {} : { help: helpConfig }),
          commands: [cmd],
        });
        for (const [rawWidth, expectedWidth] of widths) {
          const run = await runPlainHelp(contract, ["--help"], {
            env: { COLUMNS: String(rawWidth) },
          });
          expect(run.code).toBe(0);
          expect(run.stderr).toBe("");
          const lines = run.stdout.trimEnd().split("\n");
          expect(lines[0]).toBe("Usage: gen <command> [options]");
          for (const line of lines) {
            expect(line.length).toBeLessThanOrEqual(expectedWidth);
            expect(line).toBe(line.trimEnd());
          }
          const startHeadingIndex = lines.indexOf(
            "Start here (for AI agents):",
          );
          const commandsHeadingIndex = lines.indexOf("Commands:");
          const optionsHeadingIndex = lines.indexOf("Options:");
          expect(commandsHeadingIndex).toBeGreaterThan(0);
          expect(optionsHeadingIndex).toBeGreaterThan(commandsHeadingIndex);
          if (agentStart === undefined) expect(startHeadingIndex).toBe(-1);
          else {
            expect(startHeadingIndex).toBeGreaterThan(0);
            expect(startHeadingIndex).toBeLessThan(commandsHeadingIndex);
            const blockLines = lines.slice(
              startHeadingIndex + 1,
              commandsHeadingIndex - 1,
            );
            const maxCommandWidth = Math.max(
              ...agentStart.commands.map((entry) => entry.command.length),
            );
            const expectedGutter = 2 + maxCommandWidth + 2;
            const firstCommandIndex = blockLines.findIndex((line) =>
              line.startsWith(`  ${agentStart.commands[0].command}  `),
            );
            expect(firstCommandIndex).toBeGreaterThanOrEqual(0);
            for (const line of blockLines.slice(0, firstCommandIndex))
              expect(line.startsWith("  ")).toBe(true);
            for (const line of blockLines.slice(firstCommandIndex)) {
              const isRow = agentStart.commands.some((entry) =>
                line.startsWith(`  ${entry.command}`),
              );
              if (isRow)
                expect(line.slice(0, expectedGutter).endsWith("  ")).toBe(true);
              else
                expect(line.startsWith(" ".repeat(expectedGutter))).toBe(true);
            }
          }
        }
      }
    }
  });

  test("scoped plain help prints scoped usage and summary, omits agentStart, keeps declared Help groups, and coalesces other commands under Commands without a redundant subject heading", async () => {
    const contract = contractFor({
      cli: "wiki",
      help: {
        summary: "Manage a local wiki.",
        agentStart: {
          note: "Start at root.",
          commands: [
            { command: "wiki --discover --json", summary: "List commands." },
          ],
        },
      },
      commands: [
        makeHelpCommand({
          identity: "wiki.family.check",
          route: ["family", "check"],
          summary: "Check family links.",
          group: "Validation",
        }),
        makeHelpCommand({
          identity: "wiki.family.list",
          route: ["family", "list"],
          summary: "List families.",
        }),
        makeHelpCommand({
          identity: "wiki.family.member.add",
          route: ["family", "member", "add"],
          summary: "Add a family member.",
        }),
        makeHelpCommand({
          identity: "wiki.status",
          route: ["status"],
          summary: "Show status.",
        }),
      ],
    });
    const scoped = await runPlainHelp(contract, ["family", "--help"]);
    expect(scoped.code).toBe(0);
    expect(scoped.stderr).toBe("");
    expect(scoped.stdout).toBe(
      [
        "Usage: wiki family <command> [options]",
        "Commands for wiki family.",
        "",
        "Validation:",
        "  family check  Check family links.",
        "",
        "Commands:",
        "  family list        List families.",
        "  family member add  Add a family member.",
        "",
        "Options:",
        "  --json                         Emit one machine-readable result.",
        "  --help                         Show help.",
        "  --version                      Show the version.",
        "  --discover                     Discover commands.",
        "  --discover-all                 Discover all commands.",
        "  --discover-command <identity>  Discover one command.",
        "",
      ].join("\n"),
    );
    expect(scoped.stdout.includes("Start here (for AI agents):")).toBe(false);
    expect(scoped.stdout.includes("Family:")).toBe(false);
    expect(scoped.stdout.includes("status")).toBe(false);
  });

  test("scoped plain help merges undeclared commands into a declared Commands Help group without a duplicate heading", async () => {
    const contract = contractFor({
      cli: "wiki",
      commands: [
        makeHelpCommand({
          identity: "wiki.family.check",
          route: ["family", "check"],
          summary: "Check family links.",
          group: "Commands",
        }),
        makeHelpCommand({
          identity: "wiki.family.list",
          route: ["family", "list"],
          summary: "List families.",
        }),
      ],
    });
    const scoped = await runPlainHelp(contract, ["family", "--help"]);
    expect(scoped.code).toBe(0);
    expect(scoped.stderr).toBe("");
    const headings = scoped.stdout
      .split("\n")
      .filter(
        (line) =>
          line.length > 0 && !line.startsWith(" ") && line.endsWith(":"),
      );
    expect(headings).toEqual(["Commands:", "Options:"]);
    expect(scoped.stdout).toBe(
      [
        "Usage: wiki family <command> [options]",
        "Commands for wiki family.",
        "",
        "Commands:",
        "  family check  Check family links.",
        "  family list   List families.",
        "",
        "Options:",
        "  --json                         Emit one machine-readable result.",
        "  --help                         Show help.",
        "  --version                      Show the version.",
        "  --discover                     Discover commands.",
        "  --discover-all                 Discover all commands.",
        "  --discover-command <identity>  Discover one command.",
        "",
      ].join("\n"),
    );
  });

  test("renderHuman omits Start here for a scoped help envelope even when data carries agentStart", () => {
    const agentStart = {
      note: "Start at root.",
      commands: [
        { command: "wiki --discover --json", summary: "List commands." },
      ],
    };
    const makeEnvelope = (usage: string) =>
      ({
        contractVersion: "3.0.0",
        message: "Help.",
        availablePaths: ["wiki.help"],
        result: {
          runId: "help-run",
          commandIdentity: "wiki.help",
          outcome: "success",
          effectClass: "inspect",
          transactionState: "unchanged",
          causeCode: "SUCCESS_UNCHANGED",
          failureClass: null,
          exitCode: 0,
          data: {
            usage,
            summary: "Commands for wiki family.",
            agentStart,
            commands: [
              {
                commandIdentity: "wiki.family.list",
                route: ["family", "list"],
                summary: "List families.",
                effectClass: "inspect",
              },
            ],
            options: [],
          },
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
      }) as const;

    const rootWrites = renderHuman(
      "wiki",
      makeEnvelope("wiki <command> [options]"),
    );
    expect(rootWrites[0]?.text).toContain("Start here (for AI agents):");

    const scopedWrites = renderHuman(
      "wiki",
      makeEnvelope("wiki family <command> [options]"),
    );
    expect(scopedWrites).toEqual([
      {
        stream: "stdout",
        text: [
          "Usage: wiki family <command> [options]",
          "Commands for wiki family.",
          "",
          "Commands:",
          "  family list  List families.",
          "",
        ].join("\n"),
      },
    ]);
    expect(scopedWrites[0]?.text).not.toContain("Start here (for AI agents):");
  });
});
