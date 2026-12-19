import { describe, expect, test } from "bun:test";
import {
  command,
  commonCauses,
  contractFor,
  station,
} from "../../kernel/src/kernel/index.ts";
import type {
  CauseTable,
  ProgramExit,
  ProgramsCapability,
  RunAddon,
  RunControl,
} from "../../kernel/src/kernel/index.ts";
import {
  runInProcessOn,
  runProcessOn,
} from "../../kernel/src/kernel/lifecycle.ts";
import { path } from "../../kernel/src/kernel/validation/brands.ts";
import { neverRuns, readsUnchanged } from "./kernel-repair/handlers.ts";
import {
  emptyInput,
  refusedHandoff,
  stationWords,
  unchanged,
} from "./kernel-repair/shapes.ts";
import { recordingHost } from "./lifecycle/recording-host.ts";

const causes = {
  ...commonCauses,
  DOMAIN_RT_DECLINED: { ...refusedHandoff, guidance: "next" },
} as const satisfies CauseTable;

const request = {
  executable: path("/bin/sh"),
  args: [],
  stdio: "inherit",
  timeoutMilliseconds: 1_000,
  outputLimitBytes: 1,
  shutdownMilliseconds: 1,
} as const;
const emptyResult = {
  kind: "ran",
  stdout: "",
  stderr: "",
  exitCode: null,
  terminationConfirmed: true,
  outputTruncated: false,
} as const;

type Seen = {
  readonly controls: RunControl[];
  readonly claims: boolean[];
};

function fakePrograms(
  seen: Seen,
  exits: readonly ProgramExit[],
): RunAddon<ProgramsCapability> {
  return {
    attach(run) {
      seen.controls.push(run);
      const start = () => {
        const report = run.inheritStdio?.();
        seen.claims.push(report !== undefined);
        for (const exit of exits) report?.(exit);
        return Promise.resolve(emptyResult);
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
}

type Behaviour = "run" | "decline" | "throw" | "run-then-decline" | "run-twice";

function contract(behaviour: Behaviour) {
  const run = async <Result>(
    programs: ProgramsCapability,
    decline: () => Result,
    succeed: () => Result,
  ): Promise<Result> => {
    if (behaviour === "decline") return decline();
    if (behaviour === "throw") throw new Error("The handler failed.");
    await programs.inspect(request);
    if (behaviour === "run-twice") await programs.inspect(request);
    return behaviour === "run-then-decline" ? decline() : succeed();
  };
  const stations = <const Identity extends string>(identity: Identity) =>
    [
      station(causes, {
        ...stationWords,
        commandIdentity: identity,
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Ran.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: `${identity}:ran`,
      }),
      station(causes, {
        ...stationWords,
        commandIdentity: identity,
        causeCode: "DOMAIN_RT_DECLINED",
        trigger: "Declined.",
        repairAction: "Nothing to repair.",
        guidance: { next: { kind: "instruction", text: "Read the result." } },
        independentObservable: `${identity}:declined`,
      }),
    ] as const;
  const relay = command({
    identity: "rt.relay",
    route: ["relay"],
    summary: "Relay the CLI's own streams through one program.",
    stdio: "raw-passthrough",
    input: emptyInput,
    capabilities: { programs: true },
    stations: stations("rt.relay"),
    run: (_input, context) =>
      run(
        context.programs,
        () =>
          context.result(
            { commandIdentity: "rt.relay", causeCode: "DOMAIN_RT_DECLINED" },
            { message: "Relay declined.", data: null, effects: unchanged },
          ),
        () =>
          context.result(
            { commandIdentity: "rt.relay", causeCode: "SUCCESS_UNCHANGED" },
            { message: "Relayed.", data: null, effects: unchanged },
          ),
      ),
  });
  const plain = command({
    identity: "rt.plain",
    route: ["plain"],
    summary: "Run one program and write the result.",
    stdio: "envelope",
    input: emptyInput,
    capabilities: { programs: true },
    stations: stations("rt.plain"),
    run: (_input, context) =>
      run(
        context.programs,
        () =>
          context.result(
            { commandIdentity: "rt.plain", causeCode: "DOMAIN_RT_DECLINED" },
            { message: "Plain declined.", data: null, effects: unchanged },
          ),
        () =>
          context.result(
            { commandIdentity: "rt.plain", causeCode: "SUCCESS_UNCHANGED" },
            { message: "Plain ran.", data: null, effects: unchanged },
          ),
      ),
  });
  return contractFor({
    cli: "rt",
    commands: [relay, plain],
    causes,
    installedAddons: ["programs"],
  });
}

async function runAsProcess(
  behaviour: Behaviour,
  argv: readonly string[],
  exits: readonly ProgramExit[] = [],
) {
  const recorder = recordingHost();
  const seen: Seen = { controls: [], claims: [] };
  const code = await runProcessOn(
    contract(behaviour),
    { addons: { programs: fakePrograms(seen, exits) } },
    () => recorder.host,
  )(argv);
  return { code, recorder, seen };
}

const exited = (code: number): ProgramExit => ({ kind: "exited", code });
const signalled = (signal: NodeJS.Signals | number): ProgramExit => ({
  kind: "signalled",
  signal,
});

describe("a raw passthrough command's process run", () => {
  test("a success after the program exited writes nothing and leaves through the drained exit with the program's code", async () => {
    const { code, recorder, seen } = await runAsProcess(
      "run",
      ["relay"],
      [exited(7)],
    );
    expect(seen.claims).toEqual([true]);
    expect(recorder.writes).toEqual([]);
    expect(recorder.drained).toEqual([7]);
    expect(recorder.exits).toEqual([]);
    expect(code).toBe(7);
  });

  test("a success with --json after the program exited still writes nothing", async () => {
    const { recorder } = await runAsProcess(
      "run",
      ["relay", "--json"],
      [exited(0)],
    );
    expect(recorder.writes).toEqual([]);
    expect(recorder.drained).toEqual([0]);
  });

  test("a refusal before any program is written to stderr only and exits with its station's code", async () => {
    const { recorder, seen } = await runAsProcess("decline", ["relay"]);
    expect(seen.claims).toEqual([]);
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stderr"]);
    expect(recorder.writes.map((write) => write.text).join("")).toContain(
      "Relay declined.",
    );
    expect(recorder.drained).toEqual([3]);
    expect(recorder.exits).toEqual([]);
  });

  test("a refusal with --json before any program is one envelope line on stderr", async () => {
    const { recorder } = await runAsProcess("decline", ["relay", "--json"]);
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stderr"]);
    const [line] = recorder.writes.map((write) => write.text);
    const envelope: unknown = JSON.parse(line ?? "");
    expect(envelope).toMatchObject({
      result: {
        commandIdentity: "rt.relay",
        causeCode: "DOMAIN_RT_DECLINED",
      },
    });
    expect(recorder.drained).toEqual([3]);
  });

  test("a usage refusal of a raw passthrough command is written to stderr only", async () => {
    const { recorder } = await runAsProcess("run", [
      "relay",
      "--bogus",
      "--json",
    ]);
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stderr"]);
    expect(JSON.parse(recorder.writes[0]?.text ?? "")).toMatchObject({
      result: {
        commandIdentity: "rt.relay",
        causeCode: "USAGE_INVALID_INVOCATION",
      },
    });
    expect(recorder.drained).toEqual([2]);
    expect(recorder.exits).toEqual([]);
  });

  test("a handler that throws before any program gets the kernel's failure on stderr only", async () => {
    const { recorder } = await runAsProcess("throw", ["relay", "--json"]);
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stderr"]);
    expect(JSON.parse(recorder.writes[0]?.text ?? "")).toMatchObject({
      result: { commandIdentity: "rt.relay", outcome: "failed" },
    });
    expect(recorder.drained).toEqual([1]);
    expect(recorder.exits).toEqual([]);
  });

  test("a refusal after the program exited is written to stderr and keeps the program's code", async () => {
    const { recorder } = await runAsProcess(
      "run-then-decline",
      ["relay"],
      [exited(5)],
    );
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stderr"]);
    expect(recorder.writes.map((write) => write.text).join("")).toContain(
      "Relay declined.",
    );
    expect(recorder.drained).toEqual([5]);
  });

  test("a refusal after the program exited 0 is written to stderr and still leaves with 0", async () => {
    const { code, recorder } = await runAsProcess(
      "run-then-decline",
      ["relay"],
      [exited(0)],
    );
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stderr"]);
    expect(recorder.writes.map((write) => write.text).join("")).toContain(
      "Relay declined.",
    );
    expect(recorder.drained).toEqual([0]);
    expect(recorder.exits).toEqual([]);
    expect(code).toBe(0);
  });

  test("a success whose program reported no exit is written to stderr with its station's code", async () => {
    const { recorder, seen } = await runAsProcess("run", ["relay"]);
    expect(seen.claims).toEqual([true]);
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stderr"]);
    expect(recorder.drained).toEqual([0]);
  });

  test("the run hands out inherited stdio once", async () => {
    const { seen, recorder } = await runAsProcess(
      "run-twice",
      ["relay"],
      [exited(4)],
    );
    expect(seen.claims).toEqual([true, false]);
    expect(recorder.drained).toEqual([4]);
  });

  const statuses: readonly (readonly [string, ProgramExit, number])[] = [
    ["exit code 0", exited(0), 0],
    ["exit code 255", exited(255), 255],
    ["SIGTERM by name", signalled("SIGTERM"), 143],
    ["SIGKILL by name", signalled("SIGKILL"), 137],
    ["SIGINT by number", signalled(2), 130],
    ["signal number 1", signalled(1), 129],
    ["signal number 127", signalled(127), 255],
    ["exit code 256", exited(256), 1],
    ["a negative exit code", exited(-1), 1],
    ["a fractional exit code", exited(1.5), 1],
    ["signal number 0", signalled(0), 1],
    ["a fractional signal number", signalled(9.5), 1],
    ["signal number 128", signalled(128), 1],
  ];
  for (const [name, exit, status] of statuses)
    test(`${name} leaves with status ${String(status)}`, async () => {
      const { recorder } = await runAsProcess("run", ["relay"], [exit]);
      expect(recorder.drained).toEqual([status]);
    });

  test("an unknown signal name leaves with status 1", async () => {
    const forged: unknown = JSON.parse(
      '{"kind":"signalled","signal":"toString"}',
    );
    const seen: Seen = { controls: [], claims: [] };
    const recorder = recordingHost();
    const addon: RunAddon<ProgramsCapability> = {
      attach(run) {
        const start = () => {
          Reflect.apply(run.inheritStdio?.() ?? neverRuns, undefined, [forged]);
          return Promise.resolve(emptyResult);
        };
        return {
          ...fakePrograms(seen, []).attach(run),
          capability: {
            inspect: start,
            supplied: start,
            domain: (effect) => ({ effect: effect.effect, start }),
          },
        };
      },
    };
    await runProcessOn(
      contract("run"),
      { addons: { programs: addon } },
      () => recorder.host,
    )(["relay"]);
    expect(recorder.drained).toEqual([1]);
  });
});

const usageRefusals: readonly (readonly [string, readonly string[]])[] = [
  ["an unknown option", ["--bogus"]],
  ["a deadline that is not a positive integer", ["--deadline-ms", "0"]],
  ["a deadline with no value", ["--deadline-ms"]],
  ["two deadlines", ["--deadline-ms", "5", "--deadline-ms", "6"]],
  ["a deadline the command does not support", ["--deadline-ms", "5"]],
  ["a value on a boolean switch", ["--help=1"]],
  ["two navigation switches", ["--help", "--version"]],
  ["a navigation switch that takes no route", ["--discover"]],
  ["a deadline on a navigation switch", ["--help", "--deadline-ms", "5"]],
];
const switchesFirst: readonly (readonly [string, readonly string[]])[] = [
  ["a bad deadline before the route", ["--deadline-ms", "0", "relay"]],
  [
    "two deadlines before the route",
    ["--deadline-ms", "5", "--deadline-ms", "6", "relay"],
  ],
  ["a bad joined deadline before the route", ["--deadline-ms=0", "relay"]],
  ["a valued boolean switch before the route", ["--help=1", "relay"]],
  ["a navigation switch before the route", ["--version", "relay"]],
  [
    "a command discovery switch before the route",
    ["--discover-command", "rt.nope", "relay"],
  ],
];

describe("a usage refusal of an invocation that names a raw passthrough command", () => {
  const named: readonly (readonly [string, readonly string[]])[] = [
    ...usageRefusals.map(([name, rest]) => [name, ["relay", ...rest]] as const),
    ...switchesFirst,
  ];
  for (const [name, argv] of named) {
    test(`${name} is written to stderr only`, async () => {
      const { code, recorder, seen } = await runAsProcess("run", argv);
      expect(seen.claims).toEqual([]);
      expect(recorder.writes.length).toBeGreaterThan(0);
      expect(new Set(recorder.writes.map((write) => write.stream))).toEqual(
        new Set(["stderr"]),
      );
      expect(recorder.drained).toEqual([2]);
      expect(recorder.exits).toEqual([]);
      expect(code).toBe(2);
    });

    test(`${name} with --json is one envelope line on stderr`, async () => {
      const { recorder, seen } = await runAsProcess("run", [...argv, "--json"]);
      expect(seen.claims).toEqual([]);
      expect(recorder.writes.map((write) => write.stream)).toEqual(["stderr"]);
      expect(JSON.parse(recorder.writes[0]?.text ?? "")).toMatchObject({
        result: { causeCode: "USAGE_INVALID_INVOCATION", outcome: "refused" },
      });
      expect(recorder.drained).toEqual([2]);
      expect(recorder.exits).toEqual([]);
    });
  }
});

describe("a usage refusal of an invocation that names no raw passthrough command", () => {
  const unnamed: readonly (readonly [string, readonly string[]])[] = [
    ...usageRefusals.map(([name, rest]) => [name, ["plain", ...rest]] as const),
    ["a valued boolean switch with no route", ["--help=1"]],
    ["a bad deadline with no route", ["--deadline-ms", "0"]],
    ["a route that only resembles the command", ["relax"]],
    ["the command's route as a deadline value", ["--deadline-ms", "relay"]],
    [
      "the command's route as a command discovery value",
      ["--discover-command", "relay"],
    ],
    ["the command's route after the literal marker", ["--", "relay"]],
  ];
  for (const [name, argv] of unnamed)
    test(`${name} keeps stdout and exits at once`, async () => {
      const { recorder } = await runAsProcess("run", ["--json", ...argv]);
      expect(recorder.writes.map((write) => write.stream)).toEqual(["stdout"]);
      expect(JSON.parse(recorder.writes[0]?.text ?? "")).toMatchObject({
        result: { outcome: "refused" },
      });
      expect(recorder.exits).toEqual([2]);
      expect(recorder.drained).toEqual([]);
    });
});

describe("an invocation that is not a list of words", () => {
  test("is refused in plain lines and exits at once, though the contract holds a raw passthrough command", async () => {
    const recorder = recordingHost();
    const seen: Seen = { controls: [], claims: [] };
    await runProcessOn(
      contract("run"),
      { addons: { programs: fakePrograms(seen, []) } },
      () => recorder.host,
    )(null);
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stderr"]);
    expect(recorder.exits).toEqual([2]);
    expect(recorder.drained).toEqual([]);
  });
});

describe("a command that is not raw passthrough", () => {
  test("its run offers no inherited stdio, writes its result to stdout and exits at once", async () => {
    const { code, recorder, seen } = await runAsProcess(
      "run",
      ["plain", "--json"],
      [exited(7)],
    );
    expect(seen.controls.map((run) => run.inheritStdio)).toEqual([undefined]);
    expect(seen.claims).toEqual([false]);
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stdout"]);
    expect(recorder.exits).toEqual([0]);
    expect(recorder.drained).toEqual([]);
    expect(code).toBe(0);
  });

  test("its refusal keeps stdout", async () => {
    const { recorder } = await runAsProcess("decline", ["plain", "--json"]);
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stdout"]);
    expect(recorder.exits).toEqual([3]);
  });
});

describe("a raw passthrough command run in process", () => {
  test("offers no inherited stdio and returns its envelope", async () => {
    const recorder = recordingHost();
    const seen: Seen = { controls: [], claims: [] };
    const result = await runInProcessOn(
      contract("run"),
      { addons: { programs: fakePrograms(seen, [exited(7)]) } },
      () => recorder.host,
    )(["relay"]);
    expect(seen.controls.map((run) => run.inheritStdio)).toEqual([undefined]);
    expect(seen.claims).toEqual([false]);
    expect(result).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: { result: { commandIdentity: "rt.relay" } },
    });
    expect(recorder.writes).toEqual([]);
    expect(recorder.drained).toEqual([]);
    expect(recorder.exits).toEqual([]);
  });
});

function rawDeclaration(extra: Readonly<Record<string, unknown>>) {
  return {
    commandIdentity: "rd.read",
    route: ["read"],
    summary: "Read.",
    input: emptyInput,
    capabilities: { programs: true },
    stations: [],
    effectClass: "inspect",
    execute: neverRuns,
    ...extra,
  } as const;
}
function declare(extra: Readonly<Record<string, unknown>>) {
  return contractFor({
    cli: "rd",
    commands: [rawDeclaration(extra)],
    installedAddons: ["programs"],
  });
}

function handBuilt(stdio: "envelope" | "raw-passthrough") {
  return contractFor({
    cli: "rd",
    commands: [
      rawDeclaration({
        stdio,
        execute: async (_argv: unknown, context: unknown) => {
          const programs: unknown = Reflect.get(Object(context), "programs");
          const inspect: unknown = Reflect.get(Object(programs), "inspect");
          if (typeof inspect === "function")
            await Reflect.apply(inspect, programs, [request]);
          return neverRuns();
        },
      }),
    ],
    installedAddons: ["programs"],
  });
}

async function runHandBuilt(
  stdio: "envelope" | "raw-passthrough",
  argv: readonly string[],
) {
  const recorder = recordingHost();
  const seen: Seen = { controls: [], claims: [] };
  const code = await runProcessOn(
    handBuilt(stdio),
    { addons: { programs: fakePrograms(seen, [exited(7)]) } },
    () => recorder.host,
  )(argv);
  return { code, recorder, seen };
}

describe("a hand-built raw passthrough declaration's process run", () => {
  test("is offered inherited stdio, writes to stderr only and leaves through the drained exit with the program's code", async () => {
    const { code, recorder, seen } = await runHandBuilt("raw-passthrough", [
      "read",
      "--json",
    ]);
    expect(seen.claims).toEqual([true]);
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stderr"]);
    expect(JSON.parse(recorder.writes[0]?.text ?? "")).toMatchObject({
      result: { commandIdentity: "rd.read" },
    });
    expect(recorder.drained).toEqual([7]);
    expect(recorder.exits).toEqual([]);
    expect(code).toBe(7);
  });

  test("has its usage refusal written to stderr only", async () => {
    const { recorder, seen } = await runHandBuilt("raw-passthrough", [
      "read",
      "--bogus",
      "--json",
    ]);
    expect(seen.claims).toEqual([]);
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stderr"]);
    expect(recorder.drained).toEqual([2]);
    expect(recorder.exits).toEqual([]);
  });

  test("the same hand-built declaration with envelope stdio is offered none and keeps stdout", async () => {
    const { recorder, seen } = await runHandBuilt("envelope", [
      "read",
      "--json",
    ]);
    expect(seen.claims).toEqual([false]);
    expect(recorder.writes.map((write) => write.stream)).toEqual(["stdout"]);
    expect(recorder.drained).toEqual([]);
    expect(recorder.exits.length).toBe(1);
  });
});

const stdioRefusal =
  'rd.read: stdio must be "envelope" or "raw-passthrough", or be left undefined.';
const programsRefusal =
  "rd.read: a raw passthrough command must declare capabilities.programs.";

describe("declaring a command's stdio", () => {
  for (const stdio of ["envelope", "raw-passthrough", undefined])
    test(`admits ${String(stdio)}`, () => {
      expect(declare({ stdio }).cli).toBe("rd");
    });

  test("admits a declaration with no stdio", () => {
    expect(declare({}).cli).toBe("rd");
  });

  for (const stdio of ["inherit", "RAW-PASSTHROUGH", "", null, true, 0, {}])
    test(`refuses ${JSON.stringify(stdio)}`, () => {
      expect(() => declare({ stdio })).toThrow(stdioRefusal);
    });

  test("refuses a stdio getter", () => {
    const declaration = rawDeclaration({});
    const withGetter = Object.defineProperty({ ...declaration }, "stdio", {
      enumerable: true,
      get: () => "raw-passthrough",
    });
    expect(() =>
      contractFor({
        cli: "rd",
        commands: [withGetter],
        installedAddons: ["programs"],
      }),
    ).toThrow(stdioRefusal);
  });

  test("refuses raw passthrough without the programs capability", () => {
    expect(() =>
      contractFor({
        cli: "rd",
        commands: [
          rawDeclaration({ stdio: "raw-passthrough", capabilities: {} }),
        ],
        installedAddons: ["programs"],
      }),
    ).toThrow(programsRefusal);
  });

  test("admits an envelope command without the programs capability", () => {
    expect(
      contractFor({
        cli: "rd",
        commands: [rawDeclaration({ stdio: "envelope", capabilities: {} })],
        installedAddons: [],
      }).cli,
    ).toBe("rd");
  });

  test("command() refuses raw passthrough without the programs capability when it is built", () => {
    expect((): unknown =>
      Reflect.apply(command, undefined, [
        {
          identity: "rd.read",
          route: ["read"],
          summary: "Read.",
          stdio: "raw-passthrough",
          input: emptyInput,
          capabilities: {},
          run: readsUnchanged("rd.read"),
        },
      ]),
    ).toThrow(programsRefusal);
  });
});
