import { describe, expect, test } from "bun:test";
import {
  command,
  commonCauses,
  contractFor,
} from "../../kernel/src/kernel/index.ts";
import { renderHuman } from "../../kernel/src/kernel/human.ts";
import { runInProcessOn } from "../../kernel/src/kernel/lifecycle.ts";
import { emptyInput, unchanged } from "./kernel-repair/shapes.ts";
import { recordingHost } from "./lifecycle/recording-host.ts";

const unknownCause = "USAGE_UNKNOWN_COMMAND";
const plain = "No declared command matches this invocation.";

function declared(identity: string, route: readonly string[]) {
  return command({
    identity,
    route,
    summary: "Report.",
    input: emptyInput,
    capabilities: {},
    run: (_input, context) =>
      context.result(
        {
          commandIdentity: identity,
          causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
        },
        { message: "Done.", data: null, effects: unchanged },
      ),
  });
}

const contract = contractFor({
  cli: "x",
  commands: [
    declared("x.status", ["status"]),
    declared("x.family-list", ["family", "list"]),
    declared("x.family-check", ["family", "check"]),
  ],
});

async function run(argv: readonly string[]) {
  const result = await runInProcessOn(
    contract,
    {},
    () => recordingHost().host,
  )(argv);
  if (result.kind !== "envelope")
    throw new Error(`Expected an envelope, got ${result.kind}.`);
  const envelope = result.envelope;
  return {
    exitCode: result.exitCode,
    commandIdentity: envelope.result.commandIdentity,
    causeCode: envelope.result.causeCode,
    message: envelope.message,
    human: renderHuman("x", envelope),
  };
}

function refusedWith(message: string) {
  return {
    exitCode: 2,
    commandIdentity: "x.dispatch",
    causeCode: unknownCause,
    message,
    human: [
      {
        stream: "stderr" as const,
        text: `x: ${message} [${unknownCause}]\nRepair: Use a command identity this CLI declares.\n`,
      },
    ],
  };
}

const familyList = `${plain} Did you mean "family list"?`;

describe("an unknown route is refused with or without --help", () => {
  test("nosuch thing --help is refused as an unknown command", async () => {
    expect(await run(["nosuch", "thing", "--help"])).toEqual(
      refusedWith(plain),
    );
  });

  test("--help nosuch thing is refused like nosuch thing --help", async () => {
    expect(await run(["--help", "nosuch", "thing"])).toEqual(
      refusedWith(plain),
    );
  });

  test("nosuch thing and nosuch -h are refused as an unknown command", async () => {
    expect(await run(["nosuch", "thing"])).toEqual(refusedWith(plain));
    expect(await run(["nosuch", "-h"])).toEqual(refusedWith(plain));
  });

  test("an undeclared option before any command names the option, with or without a command after it", async () => {
    for (const argv of [["--nope"], ["--nope", "status"], ["--nope=1"]])
      expect(await run(argv)).toEqual(
        refusedWith(
          "The invocation gives the option --nope before naming a command. Run x --help to list the commands.",
        ),
      );
    expect(await run(["-z"])).toEqual(
      refusedWith(
        "The invocation gives the option -z before naming a command. Run x --help to list the commands.",
      ),
    );
  });

  test("an undeclared option after a route prefix names the option", async () => {
    expect(await run(["family", "--nope"])).toEqual(
      refusedWith(
        "The invocation gives the option --nope before naming a command. Run x --help to list the commands.",
      ),
    );
  });

  test("an option too long or unsafe to show is not echoed, and -- alone is still an unknown command", async () => {
    expect(await run([`--${"a".repeat(80)}`])).toEqual(
      refusedWith(
        "The invocation gives an option before naming a command. Run x --help to list the commands.",
      ),
    );
    expect(await run(["--\u001b[31m"])).toEqual(
      refusedWith(
        "The invocation gives an option before naming a command. Run x --help to list the commands.",
      ),
    );
    for (const argv of [["--"], ["--", "status"], ["-"]])
      expect(await run(argv)).toEqual(refusedWith(plain));
  });

  test("statsu, with or without --help, is refused with the suggestion status", async () => {
    for (const argv of [["statsu"], ["statsu", "--help"]])
      expect(await run(argv)).toEqual(
        refusedWith(`${plain} Did you mean "status"?`),
      );
  });

  test("family lsit is refused with the suggestion family list", async () => {
    expect(await run(["family", "lsit"])).toEqual(refusedWith(familyList));
  });

  test("famly list is refused with the suggestion family list, the route its later words match", async () => {
    expect(await run(["famly", "list"])).toEqual(refusedWith(familyList));
  });

  test("family lsit --help is refused like family lsit", async () => {
    expect(await run(["family", "lsit", "--help"])).toEqual(
      refusedWith(familyList),
    );
  });

  test("root --help and -h still print root help with exit 0", async () => {
    for (const flag of ["--help", "-h"]) {
      const help = await run([flag]);
      expect([help.exitCode, help.commandIdentity, help.causeCode]).toEqual([
        0,
        "x.help",
        "SUCCESS_UNCHANGED",
      ]);
    }
  });

  test("a route prefix with --help or -h, before or after it, prints scoped help with exit 0", async () => {
    const scoped = await run(["family", "--help"]);
    expect([scoped.exitCode, scoped.commandIdentity, scoped.causeCode]).toEqual(
      [0, "x.help", "SUCCESS_UNCHANGED"],
    );
    expect(scoped.human).toEqual([
      {
        stream: "stdout",
        text: [
          "Usage: x family <command> [options]",
          "Commands for x family.",
          "",
          "Commands:",
          "  family check  Report.",
          "  family list   Report.",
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
      },
    ]);
    for (const argv of [
      ["family", "-h"],
      ["--help", "family"],
      ["-h", "family"],
    ])
      expect(await run(argv)).toEqual(scoped);
  });

  test("family --help --json returns the scoped help envelope and validates", async () => {
    const result = await runInProcessOn(
      contract,
      {},
      () => recordingHost().host,
    )(["family", "--help", "--json"]);
    if (result.kind !== "envelope")
      throw new Error(`Expected an envelope, got ${result.kind}.`);
    expect([result.exitCode, result.envelope.result.commandIdentity]).toEqual([
      0,
      "x.help",
    ]);
    expect<unknown>(result.envelope.result.data).toMatchObject({
      usage: "x family <command> [options]",
      summary: "Commands for x family.",
      commands: [
        { commandIdentity: "x.family-check", route: ["family", "check"] },
        { commandIdentity: "x.family-list", route: ["family", "list"] },
      ],
    });
    expect<unknown>(result.envelope.result.data).toEqual(
      contract.help(["family"]),
    );
    expect((await contract.validate(result.envelope)).ok).toBe(true);
  });

  test("a bare route prefix without --json or --deadline-ms prints scoped help with exit 0", async () => {
    expect(await run(["family"])).toEqual(await run(["family", "--help"]));
  });

  test("a bare route prefix with --json refuses exit 2 and suggests the first matching command in canonical order", async () => {
    const result = await runInProcessOn(
      contract,
      {},
      () => recordingHost().host,
    )(["family", "--json"]);
    if (result.kind !== "envelope")
      throw new Error(`Expected an envelope, got ${result.kind}.`);
    expect({
      exitCode: result.exitCode,
      commandIdentity: result.envelope.result.commandIdentity,
      causeCode: result.envelope.result.causeCode,
      message: result.envelope.message,
    }).toEqual({
      exitCode: 2,
      commandIdentity: "x.dispatch",
      causeCode: unknownCause,
      message: `${plain} Did you mean "family check"?`,
    });
  });

  test("a bare route prefix with --deadline-ms refuses exit 2 and suggests the first matching command", async () => {
    expect(await run(["family", "--deadline-ms", "100"])).toEqual(
      refusedWith(`${plain} Did you mean "family check"?`),
    );
  });

  test("status --help still answers with the command's discovery", async () => {
    const help = await run(["status", "--help"]);
    expect([help.exitCode, help.commandIdentity]).toEqual([
      0,
      "x.command-discovery",
    ]);
    expect(help).toEqual(await run(["--discover-command", "x.status"]));
  });

  test("nosuch --json is the same refusal as an envelope that lists every command", async () => {
    const result = await runInProcessOn(
      contract,
      {},
      () => recordingHost().host,
    )(["nosuch", "--json"]);
    if (result.kind !== "envelope")
      throw new Error(`Expected an envelope, got ${result.kind}.`);
    expect({
      exitCode: result.exitCode,
      causeCode: result.envelope.result.causeCode,
      message: result.envelope.message,
      availablePaths: result.envelope.availablePaths,
    }).toEqual({
      exitCode: 2,
      causeCode: unknownCause,
      message: plain,
      availablePaths: [
        "x.command-discovery",
        "x.discovery",
        "x.dispatch",
        "x.family-check",
        "x.family-list",
        "x.full-discovery",
        "x.help",
        "x.status",
        "x.version",
      ],
    });
  });

  test("multi-word route prefix works with --help, -h, bare, and --json refusal", async () => {
    const deep = contractFor({
      cli: "x",
      commands: [
        declared("x.status", ["status"]),
        declared("x.family-check", ["family", "check"]),
        declared("x.family-member-add", ["family", "member", "add"]),
        declared("x.family-member-list", ["family", "member", "list"]),
      ],
    });
    const runDeep = async (argv: readonly string[]) => {
      const result = await runInProcessOn(
        deep,
        {},
        () => recordingHost().host,
      )(argv);
      if (result.kind !== "envelope")
        throw new Error(`Expected an envelope, got ${result.kind}.`);
      return {
        exitCode: result.exitCode,
        commandIdentity: result.envelope.result.commandIdentity,
        causeCode: result.envelope.result.causeCode,
        message: result.envelope.message,
        data: result.envelope.result.data,
        human: renderHuman("x", result.envelope),
      };
    };
    const scoped = await runDeep(["family", "member", "--help"]);
    expect([scoped.exitCode, scoped.commandIdentity, scoped.causeCode]).toEqual(
      [0, "x.help", "SUCCESS_UNCHANGED"],
    );
    expect<unknown>(scoped.data).toMatchObject({
      usage: "x family member <command> [options]",
      summary: "Commands for x family member.",
      commands: [
        {
          commandIdentity: "x.family-member-add",
          route: ["family", "member", "add"],
        },
        {
          commandIdentity: "x.family-member-list",
          route: ["family", "member", "list"],
        },
      ],
    });
    expect<unknown>(scoped.data).toEqual(deep.help(["family", "member"]));
    for (const argv of [
      ["family", "member", "-h"],
      ["--help", "family", "member"],
      ["-h", "family", "member"],
      ["family", "member"],
    ])
      expect(await runDeep(argv)).toEqual(scoped);
    const machine = await runDeep(["family", "member", "--json"]);
    expect({
      exitCode: machine.exitCode,
      commandIdentity: machine.commandIdentity,
      causeCode: machine.causeCode,
      message: machine.message,
    }).toEqual({
      exitCode: 2,
      commandIdentity: "x.dispatch",
      causeCode: unknownCause,
      message: `${plain} Did you mean "family member add"?`,
    });
  });

  test("an exact or shorter parent command route always wins over a route prefix", async () => {
    const familyRoot = command({
      identity: "x.family",
      route: ["family"],
      summary: "Show a family.",
      input: {
        ...emptyInput,
        arguments: [
          {
            name: "target",
            summary: "Optional target.",
            required: false,
            value: {
              kind: "string",
              minLength: 1,
              maxLength: 32,
              choices: null,
              pattern: null,
            },
          },
        ],
      },
      capabilities: {},
      run: (_input, context) =>
        context.result(
          {
            commandIdentity: "x.family",
            causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
          },
          { message: "Family ran.", data: null, effects: unchanged },
        ),
    });
    const shadowed = contractFor({
      cli: "x",
      commands: [
        familyRoot,
        declared("x.family-member-list", ["family", "member", "list"]),
      ],
    });
    const runShadowed = async (argv: readonly string[]) => {
      const result = await runInProcessOn(
        shadowed,
        {},
        () => recordingHost().host,
      )(argv);
      if (result.kind !== "envelope")
        throw new Error(`Expected an envelope, got ${result.kind}.`);
      return {
        exitCode: result.exitCode,
        commandIdentity: result.envelope.result.commandIdentity,
        message: result.envelope.message,
      };
    };
    expect(await runShadowed(["family"])).toEqual({
      exitCode: 0,
      commandIdentity: "x.family",
      message: "Family ran.",
    });
    expect(await runShadowed(["family", "member"])).toEqual({
      exitCode: 0,
      commandIdentity: "x.family",
      message: "Family ran.",
    });
    expect(await runShadowed(["family", "--help"])).toEqual({
      exitCode: 0,
      commandIdentity: "x.command-discovery",
      message: "Discovery data for one command.",
    });
    expect(await runShadowed(["family", "member", "--help"])).toEqual({
      exitCode: 0,
      commandIdentity: "x.command-discovery",
      message: "Discovery data for one command.",
    });
    expect(shadowed.help(["family"])).toBeUndefined();
    expect(shadowed.help(["family", "member"])).toBeUndefined();
  });

  test("a root operation with route [] wins over any route prefix", async () => {
    const rootOp = command({
      identity: "x.root",
      route: [],
      summary: "Run root.",
      input: {
        ...emptyInput,
        arguments: [
          {
            name: "word",
            summary: "Word.",
            required: false,
            value: {
              kind: "string",
              minLength: 1,
              maxLength: 32,
              choices: null,
              pattern: null,
            },
          },
        ],
      },
      capabilities: {},
      run: (_input, context) =>
        context.result(
          {
            commandIdentity: "x.root",
            causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
          },
          { message: "Root ran.", data: null, effects: unchanged },
        ),
    });
    const withRoot = contractFor({
      cli: "x",
      commands: [rootOp, declared("x.family-list", ["family", "list"])],
    });
    const bare = await runInProcessOn(
      withRoot,
      {},
      () => recordingHost().host,
    )(["family"]);
    if (bare.kind !== "envelope")
      throw new Error(`Expected an envelope, got ${bare.kind}.`);
    expect([bare.exitCode, bare.envelope.result.commandIdentity]).toEqual([
      0,
      "x.root",
    ]);
    const helped = await runInProcessOn(
      withRoot,
      {},
      () => recordingHost().host,
    )(["family", "--help"]);
    if (helped.kind !== "envelope")
      throw new Error(`Expected an envelope, got ${helped.kind}.`);
    expect([helped.exitCode, helped.envelope.result.commandIdentity]).toEqual([
      0,
      "x.command-discovery",
    ]);
    expect(withRoot.help(["family"])).toBeUndefined();
  });

  test("a declared help group display heading passed as a route word is refused with zero echo", async () => {
    const init = command({
      identity: "x.init",
      route: ["init"],
      summary: "Initialize.",
      group: "Getting Started",
      input: emptyInput,
      capabilities: {},
      run: (_input, context) =>
        context.result(
          {
            commandIdentity: "x.init",
            causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
          },
          { message: "Done.", data: null, effects: unchanged },
        ),
    });
    const grouped = contractFor({
      cli: "x",
      commands: [init],
    });
    for (const argv of [["Getting Started", "--help"], ["Getting Started"]]) {
      const result = await runInProcessOn(
        grouped,
        {},
        () => recordingHost().host,
      )(argv);
      if (result.kind !== "envelope")
        throw new Error(`Expected an envelope, got ${result.kind}.`);
      expect([
        result.exitCode,
        result.envelope.result.commandIdentity,
        result.envelope.result.causeCode,
        result.envelope.message,
      ]).toEqual([2, "x.dispatch", unknownCause, plain]);
      expect(result.envelope.message.includes("Getting Started")).toBe(false);
    }
    expect(grouped.help(["Getting Started"])).toBeUndefined();
  });

  test("property class: every generated prefix depth and help switch position routes identically to scoped help", async () => {
    const routes: readonly (readonly [string, readonly string[]])[] = [
      ["x.alpha-one", ["alpha", "one"]],
      ["x.alpha-two", ["alpha", "two"]],
      ["x.alpha-sub-add", ["alpha", "sub", "add"]],
      ["x.alpha-sub-remove", ["alpha", "sub", "remove"]],
      ["x.beta-deep-leaf-run", ["beta", "deep", "leaf", "run"]],
    ];
    const generated = contractFor({
      cli: "x",
      commands: routes.map(([identity, route]) => declared(identity, route)),
    });
    const prefixes: readonly (readonly string[])[] = [
      ["alpha"],
      ["alpha", "sub"],
      ["beta"],
      ["beta", "deep"],
      ["beta", "deep", "leaf"],
    ];
    for (const prefix of prefixes) {
      const expectedData = generated.help(prefix);
      expect(expectedData).toBeDefined();
      const variants: readonly (readonly string[])[] = [
        [...prefix],
        [...prefix, "--help"],
        [...prefix, "-h"],
        ["--help", ...prefix],
        ["-h", ...prefix],
      ];
      for (const argv of variants) {
        const result = await runInProcessOn(
          generated,
          {},
          () => recordingHost().host,
        )(argv);
        if (result.kind !== "envelope")
          throw new Error(`Expected an envelope, got ${result.kind}.`);
        expect([
          result.exitCode,
          result.envelope.result.commandIdentity,
          result.envelope.result.causeCode,
        ]).toEqual([0, "x.help", "SUCCESS_UNCHANGED"]);
        expect<unknown>(result.envelope.result.data).toMatchObject({
          usage: `x ${prefix.join(" ")} <command> [options]`,
          summary: `Commands for x ${prefix.join(" ")}.`,
        });
        expect<unknown>(result.envelope.result.data).toEqual(expectedData);
        expect((await generated.validate(result.envelope)).ok).toBe(true);
      }
      const machine = await runInProcessOn(
        generated,
        {},
        () => recordingHost().host,
      )([...prefix, "--json"]);
      if (machine.kind !== "envelope")
        throw new Error(`Expected an envelope, got ${machine.kind}.`);
      const firstMatch = routes
        .filter(
          ([, route]) =>
            route.length > prefix.length &&
            prefix.every((word, index) => route[index] === word),
        )
        .sort(([left], [right]) =>
          left < right ? -1 : left > right ? 1 : 0,
        )[0];
      expect(firstMatch).toBeDefined();
      expect([
        machine.exitCode,
        machine.envelope.result.commandIdentity,
        machine.envelope.result.causeCode,
        machine.envelope.message,
      ]).toEqual([
        2,
        "x.dispatch",
        unknownCause,
        `${plain} Did you mean "${firstMatch?.[1].join(" ") ?? ""}"?`,
      ]);
    }
  });
});
