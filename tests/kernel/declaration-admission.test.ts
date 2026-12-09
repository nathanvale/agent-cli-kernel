import { cp, mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "bun:test";
import {
  changing,
  command,
  commonCauses,
  contractFor,
  station,
} from "../../kernel/src/kernel/index.ts";
import type { InputSchema } from "../../kernel/src/kernel/index.ts";
import {
  emptyInput as empty,
  inertState,
  refusedHandoff,
  stationWords,
  unchanged as effects,
} from "./kernel-repair/shapes.ts";
import { neverRuns } from "./kernel-repair/handlers.ts";

function host(
  identity: string,
  input: InputSchema = empty,
  route: readonly string[] = ["read"],
) {
  return {
    commandIdentity: identity,
    route,
    summary: "Read.",
    input,
    capabilities: {},
    stations: [],
    effectClass: "inspect",
    execute: neverRuns,
  } as const;
}
function executable(
  identity: string,
  input: InputSchema = empty,
  route: readonly string[] = ["read"],
  onRun?: () => void,
) {
  return command({
    identity,
    route,
    summary: "Read.",
    input,
    capabilities: {},
    run: (_input, context) => {
      onRun?.();
      return context.result(
        { commandIdentity: identity, causeCode: "SUCCESS_UNCHANGED" },
        { message: "Read.", data: null, effects },
      );
    },
  });
}
function flags(required: boolean): InputSchema {
  return {
    ...empty,
    options: [
      {
        name: "--first",
        aliases: [],
        summary: "First choice.",
        required,
        repeatable: false,
        value: null,
      },
      {
        name: "--second",
        aliases: [],
        summary: "Second choice.",
        required: false,
        repeatable: false,
        value: null,
      },
    ],
  };
}
function operand(required: boolean): InputSchema {
  return {
    ...empty,
    arguments: [
      {
        name: "value",
        summary: "Value.",
        required,
        value: {
          kind: "string",
          minLength: 1,
          maxLength: 16,
          choices: null,
          pattern: null,
        },
      },
    ],
  };
}

test("empty root input is rejected by the constructor and raw declaration admission", () => {
  expect(() => executable("root.op", empty, [])).toThrow("Root operation");
  expect(() =>
    contractFor({ cli: "root", commands: [host("root.op", empty, [])] }),
  ).toThrow("Root operation");
});

test("either optional root flag is accepted but an invocation without a slot is refused", async () => {
  let calls = 0;
  const root = executable(
    "root.op",
    { ...flags(false), deadlineSupported: true },
    [],
    () => {
      calls++;
    },
  );
  const contract = contractFor({ cli: "root", commands: [root] });
  for (const [flag, expected] of [
    ["--first", { "--first": true }],
    ["--second", { "--second": true }],
  ] as const) {
    expect(await contract.resolve([flag])).toEqual({
      ok: true,
      value: { commandIdentity: "root.op", machine: false, input: expected },
    });
    expect((await root.execute([flag], {}, `run-${flag}`)).ok).toBe(true);
  }
  expect(await contract.resolve([])).toMatchObject({
    ok: true,
    value: { commandIdentity: "root.help", machine: false, input: {} },
  });
  for (const argv of [
    ["--"],
    ["--json"],
    ["--json", "--"],
    ["--deadline-ms", "10"],
    ["--json", "--deadline-ms", "10"],
  ]) {
    expect(await contract.resolve(argv)).toMatchObject({
      ok: false,
      causeCode: "USAGE_INVALID_INVOCATION",
    });
  }
  for (const argv of [[], ["--"], ["--deadline-ms", "10"]]) {
    expect(await root.execute(argv, {}, "empty-run")).toMatchObject({
      ok: false,
      path: "input",
    });
    expect(await contract.parse("root.op", argv)).toMatchObject({
      ok: false,
      path: "input",
    });
    expect(
      await contract.execute("root.op", argv, "empty-contract-run"),
    ).toMatchObject({ ok: false, path: "input" });
  }
  expect(
    await contract.resolve(["--first", "--deadline-ms", "10"]),
  ).toMatchObject({
    ok: true,
    value: { input: { "--first": true }, deadlineMilliseconds: 10 },
  });
  expect(calls).toBe(2);
});

for (const required of [false, true]) {
  test(`root operand remains accepted with required=${required}`, async () => {
    const root = executable("root.op", operand(required), []);
    const contract = contractFor({ cli: "root", commands: [root] });
    expect(await contract.resolve(["value"])).toEqual({
      ok: true,
      value: {
        commandIdentity: "root.op",
        machine: false,
        input: { value: "value" },
      },
    });
    expect(await contract.resolve(["--"])).toMatchObject({
      ok: false,
      causeCode: "USAGE_INVALID_INVOCATION",
    });
    expect((await root.execute(["value"], {}, "operand-run")).ok).toBe(true);
  });
}

test("a required root option retains its ordinary required-slot grammar", async () => {
  const contract = contractFor({
    cli: "root",
    commands: [executable("root.op", flags(true), [])],
  });
  expect(await contract.resolve(["--second"])).toMatchObject({
    ok: false,
    causeCode: "USAGE_INVALID_INVOCATION",
  });
  expect(await contract.resolve(["--first"])).toMatchObject({
    ok: true,
    value: { commandIdentity: "root.op", input: { "--first": true } },
  });
  expect(await contract.resolve([])).toMatchObject({
    ok: true,
    value: { commandIdentity: "root.help", machine: false, input: {} },
  });
  expect(await contract.resolve(["--json"])).toMatchObject({
    ok: false,
    commandIdentity: "root.dispatch",
  });
});

for (const identity of ["a".repeat(128), "é".repeat(64)]) {
  test(`128 UTF-8 byte host identity is accepted (${identity.length} code units)`, async () => {
    const raw = contractFor({ cli: "specimen", commands: [host(identity)] });
    expect(await raw.resolve(["read"])).toMatchObject({
      ok: true,
      value: { commandIdentity: identity },
    });
    expect(executable(identity).commandIdentity).toBe(identity);
    expect(() => executable(`${identity}a`)).toThrow("128 UTF-8 bytes");
    expect(() =>
      contractFor({ cli: "specimen", commands: [host(`${identity}a`)] }),
    ).toThrow("128 UTF-8 bytes");
  });
}

for (const prefix of ["a".repeat(110), "é".repeat(55)]) {
  test(`generated built-in identities obey the UTF-8 bound (${prefix.length} code units)`, () => {
    const contract = contractFor({ cli: prefix, commands: [] });
    expect(
      contract.discoverCommand(`${prefix}.command-discovery`)?.command
        .commandIdentity,
    ).toBe(`${prefix}.command-discovery`);
    expect(() => contractFor({ cli: `${prefix}a`, commands: [] })).toThrow(
      "128 UTF-8 bytes",
    );
  });
}

test("changing declaration admission enforces the same identity and root input bounds", async () => {
  const directory = await mkdtemp(join(tmpdir(), "kernel-declaration-"));
  try {
    const source = join(directory, "kernel/src");
    await mkdir(join(source, "addons/state"), { recursive: true });
    await cp(
      new URL("../../kernel/src/kernel", import.meta.url),
      join(source, "kernel"),
      { recursive: true },
    );
    await cp(
      new URL("../../kernel/src/shared", import.meta.url),
      join(source, "shared"),
      { recursive: true },
    );
    const fixture = join(source, "addons/state/admission.ts");
    await writeFile(
      fixture,
      await readFile(
        new URL("fixtures/declaration-admission.ts.txt", import.meta.url),
      ),
    );
    const child = Bun.spawn([process.execPath, fixture], {
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, exit] = await Promise.all([
      new Response(child.stdout).text(),
      new Response(child.stderr).text(),
      child.exited,
    ]);
    expect({ exit, stderr }).toEqual({ exit: 0, stderr: "" });
    expect(JSON.parse(stdout)).toEqual({
      validIdentities: 2,
      oversizedRejected: 2,
      rootInvocationControls: 2,
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

const lookOnlyOptionRefusal =
  "Changing commands take no --check or --dry-run option. Repair: declare a separate inspect route for the look-only work, such as `<thing> plan` beside `<thing> apply` (ADR 0002).";

const changingCauses = {
  ...commonCauses,
  DOMAIN_SPECIMEN_HELD: refusedHandoff,
  DOMAIN_SPECIMEN_UNRESOLVED: refusedHandoff,
} as const;

function flagSchema(
  entries: readonly {
    readonly name: string;
    readonly aliases?: readonly string[];
    readonly summary?: string;
  }[],
): InputSchema {
  return {
    ...empty,
    options: entries.map((entry) => ({
      name: entry.name,
      aliases: entry.aliases ?? [],
      summary: entry.summary ?? "Option.",
      required: false,
      repeatable: false,
      value: null,
    })),
  };
}

function changingStations(identity: string) {
  const handoff = {
    handoff: {
      owner: "operator",
      reason: "Inspect unfinished work.",
      inspect: [{ kind: "command", command: "specimen.pending", args: [] }],
    },
  } as const;
  return [
    station(changingCauses, {
      commandIdentity: identity,
      causeCode: "SUCCESS_COMPLETED",
      trigger: "The change finished.",
      independentObservable: "The target reflects the change.",
      repairAction: null,
      guidance: { next: { kind: "done" } },
      ...stationWords,
    }),
    station(changingCauses, {
      commandIdentity: identity,
      causeCode: "DOMAIN_SPECIMEN_HELD",
      trigger: "Another run holds this scope.",
      independentObservable: "Active scope lease.",
      repairAction: "Wait and inspect pending work.",
      guidance: handoff,
      ...stationWords,
    }),
    station(changingCauses, {
      commandIdentity: identity,
      causeCode: "DOMAIN_SPECIMEN_UNRESOLVED",
      trigger: "An earlier run did not finish.",
      independentObservable: "Unresolved case in pending.",
      repairAction: "Inspect pending work.",
      guidance: handoff,
      ...stationWords,
    }),
  ] as const;
}

function pendingCommand() {
  return command({
    identity: "specimen.pending",
    route: ["pending"],
    summary: "Report unfinished work.",
    input: empty,
    capabilities: {},
    stations: [
      station(changingCauses, {
        commandIdentity: "specimen.pending",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Report completed.",
        independentObservable: "Pending list.",
        repairAction: null,
        guidance: {
          next: {
            kind: "instruction",
            text: "Inspect each unfinished item.",
          },
        },
        ...stationWords,
      }),
    ],
    run: (_input, context) =>
      context.result(
        {
          commandIdentity: "specimen.pending",
          causeCode: "SUCCESS_UNCHANGED",
        },
        { message: "Pending.", data: [], effects },
      ),
  });
}

function declareChanging(
  effectClass: "repository-local" | "external",
  input: InputSchema,
  identity = "specimen.apply",
  route: readonly string[] = ["apply"],
  state = inertState("specimen"),
) {
  return changing({
    identity,
    route,
    summary: "Apply a change.",
    input,
    capabilities: {},
    effectClass,
    effects: ["specimen.write"],
    ifNoResult: state.ifNoResult,
    heldLockCause: "DOMAIN_SPECIMEN_HELD",
    unresolvedCaseCause: "DOMAIN_SPECIMEN_UNRESOLVED",
    stations: changingStations(identity),
    run: () => Promise.reject(new Error("Never runs.")),
  });
}

function admitRawChanging(
  effectClass: "repository-local" | "external",
  input: unknown,
): void {
  const state = inertState("specimen");
  Reflect.apply(contractFor, undefined, [
    {
      cli: "specimen",
      causes: changingCauses,
      state,
      installedAddons: ["state"],
      commands: [
        pendingCommand(),
        {
          commandIdentity: "specimen.apply",
          route: ["apply"],
          summary: "Apply a change.",
          input,
          capabilities: {},
          effectClass,
          effects: ["specimen.write"],
          ifNoResult: state.ifNoResult,
          heldLockCause: "DOMAIN_SPECIMEN_HELD",
          unresolvedCaseCause: "DOMAIN_SPECIMEN_UNRESOLVED",
          stations: changingStations("specimen.apply"),
          execute: neverRuns,
        },
      ],
    },
  ]);
}

test("changing() and raw contractFor refuse --dry-run and --check by name or alias", () => {
  const forbiddenInputs = [
    flagSchema([{ name: "--dry-run" }]),
    flagSchema([{ name: "--check" }]),
    flagSchema([{ name: "--verify", aliases: ["--check"] }]),
    flagSchema([{ name: "--preview", aliases: ["--dry-run"] }]),
  ];
  for (const effectClass of ["repository-local", "external"] as const) {
    for (const input of forbiddenInputs) {
      expect(() => declareChanging(effectClass, input)).toThrow(
        new Error(lookOnlyOptionRefusal),
      );
      expect(() => admitRawChanging(effectClass, input)).toThrow(
        new Error(lookOnlyOptionRefusal),
      );
    }
  }
});

test("SOL-1 dry-run and check changing prototype is refused at start-up", () => {
  const input = flagSchema([
    { name: "--check", summary: "Only look." },
    { name: "--dry-run", summary: "Only look." },
  ]);
  expect(() =>
    declareChanging("repository-local", input, "probe.write", ["write"]),
  ).toThrow(new Error(lookOnlyOptionRefusal));
});

test("SOL-2 P24 changing --dry-run prototype is refused at start-up", () => {
  const input = flagSchema([
    { name: "--dry-run", summary: "Only inspect the intended change." },
  ]);
  expect(() =>
    declareChanging("repository-local", input, "dryrun.run", ["run"]),
  ).toThrow(new Error(lookOnlyOptionRefusal));
});

test("NEON-mini mutate --dry-run and --check prototype is refused at start-up", () => {
  const input = flagSchema([
    { name: "--dry-run", summary: "Preview only." },
    { name: "--check", summary: "Check only." },
  ]);
  expect(() =>
    declareChanging("repository-local", input, "proto.mutate", ["mutate"]),
  ).toThrow(new Error(lookOnlyOptionRefusal));
});

test("NEON-laptop M2 changing --dry-run and --check prototype is refused at start-up", () => {
  const input = flagSchema([
    { name: "--dry-run", summary: "Dry run." },
    { name: "--check", summary: "Check." },
  ]);
  expect(() =>
    declareChanging("repository-local", input, "m2.mutate", ["mutate"]),
  ).toThrow(new Error(lookOnlyOptionRefusal));
});

test("an inspect command may still declare --check and --dry-run, and changing commands allow other options", async () => {
  const inspectInput = flagSchema([
    { name: "--check", summary: "Check." },
    { name: "--dry-run", summary: "Dry run." },
  ]);
  const inspectContract = contractFor({
    cli: "specimen",
    commands: [executable("specimen.read", inspectInput)],
  });
  expect(await inspectContract.resolve(["read", "--check"])).toMatchObject({
    ok: true,
    value: { commandIdentity: "specimen.read", input: { "--check": true } },
  });
  expect(
    contractFor({
      cli: "specimen",
      commands: [host("specimen.read", inspectInput)],
    }).cli,
  ).toBe("specimen");
  const state = inertState("specimen");
  const otherOptions = flagSchema([
    { name: "--check-mode", aliases: ["--dry-run-dir"] },
  ]);
  expect(
    contractFor({
      cli: "specimen",
      causes: changingCauses,
      state,
      installedAddons: ["state"],
      commands: [
        pendingCommand(),
        declareChanging(
          "repository-local",
          otherOptions,
          "specimen.apply",
          ["apply"],
          state,
        ),
      ],
    }).cli,
  ).toBe("specimen");
});

test("a raw changing declaration with malformed input still throws Invalid input declaration.", () => {
  const validDryRunOption = flagSchema([{ name: "--dry-run" }]).options[0];
  const validCheckOption = flagSchema([{ name: "--check" }]).options[0];
  const malformedInputs: readonly unknown[] = [
    null,
    { ...empty, options: "bad" },
    { ...empty, options: [null] },
    { ...empty, options: [{ name: "--other", aliases: "bad" }] },
    { options: [{ name: "--dry-run", aliases: [] }] },
    { ...empty, arguments: "bad", options: [validDryRunOption] },
    {
      ...empty,
      options: [
        {
          name: "--dry-run",
          aliases: [],
          summary: "",
          required: "bad",
          repeatable: 1,
          value: "bad",
        },
      ],
    },
    {
      ...empty,
      options: [{ ...validCheckOption, aliases: [123] }],
    },
    {
      ...empty,
      get options() {
        return [validDryRunOption];
      },
    },
    Object.defineProperty({ ...empty }, "options", {
      value: [validCheckOption],
      enumerable: false,
    }),
  ];
  for (const input of malformedInputs) {
    expect(() => admitRawChanging("repository-local", input)).toThrow(
      new Error("Invalid input declaration."),
    );
  }
});

const plainRefusal = (identity: string) =>
  new Error(
    `${identity}: plain must be a function that returns plain lines, or be left undefined.`,
  );

test("a non-function plain is refused on every construction route, and plain: undefined is admitted", () => {
  const read = executable("specimen.read");
  const readSpec = {
    identity: "specimen.read",
    route: ["read"],
    summary: "Read.",
    input: empty,
    capabilities: {},
    run: () => Promise.reject(new Error("Never runs.")),
  };
  const state = inertState("specimen");
  const changingSpec = {
    identity: "specimen.apply",
    route: ["apply"],
    summary: "Apply a change.",
    input: empty,
    capabilities: {},
    effectClass: "repository-local",
    effects: ["specimen.write"],
    ifNoResult: state.ifNoResult,
    heldLockCause: "DOMAIN_SPECIMEN_HELD",
    unresolvedCaseCause: "DOMAIN_SPECIMEN_UNRESOLVED",
    stations: changingStations("specimen.apply"),
    run: () => Promise.reject(new Error("Never runs.")),
  };
  const admit = (declaration: unknown): void => {
    Reflect.apply(contractFor, undefined, [
      { cli: "specimen", commands: [declaration] },
    ]);
  };
  const construct = (
    constructor: (...args: never[]) => unknown,
    spec: unknown,
  ): void => {
    Reflect.apply(constructor, undefined, [spec]);
  };
  const accessor = Object.defineProperty(
    { ...host("specimen.read") },
    "plain",
    {
      enumerable: true,
      get: () => () => [],
    },
  );
  const getter = (target: object) =>
    Object.defineProperty({ ...target }, "plain", {
      enumerable: true,
      get: () => () => [],
    });
  expect(() => {
    construct(command, getter(readSpec));
  }).toThrow(plainRefusal("specimen.read"));
  expect(() => {
    construct(changing, getter(changingSpec));
  }).toThrow(plainRefusal("specimen.apply"));
  for (const plain of [3, "lines", null, ["line"], {}]) {
    const routes: readonly (readonly [string, () => unknown])[] = [
      ["command()", () => construct(command, { ...readSpec, plain })],
      ["changing()", () => construct(changing, { ...changingSpec, plain })],
      [
        "raw object",
        () => {
          admit({ ...host("specimen.read"), plain });
        },
      ],
      [
        "spread",
        () => {
          admit({ ...read, plain });
        },
      ],
    ];
    for (const [route, build] of routes)
      expect(build, `${route} ${JSON.stringify(plain)}`).toThrow(
        plainRefusal(
          route === "changing()" ? "specimen.apply" : "specimen.read",
        ),
      );
  }
  expect(() => {
    admit(accessor);
  }).toThrow(plainRefusal("specimen.read"));
  expect(command({ ...readSpec, plain: undefined }).commandIdentity).toBe(
    "specimen.read",
  );
  expect(() => {
    admit({ ...host("specimen.read"), plain: undefined });
  }).not.toThrow();
});

test("a plain getter is refused on every route before it runs, even one that throws", () => {
  const readSpec = {
    identity: "specimen.read",
    route: ["read"],
    summary: "Read.",
    input: empty,
    capabilities: {},
    run: () => Promise.reject(new Error("Never runs.")),
  };
  const state = inertState("specimen");
  const changingSpec = {
    identity: "specimen.apply",
    route: ["apply"],
    summary: "Apply a change.",
    input: empty,
    capabilities: {},
    effectClass: "repository-local",
    effects: ["specimen.write"],
    ifNoResult: state.ifNoResult,
    heldLockCause: "DOMAIN_SPECIMEN_HELD",
    unresolvedCaseCause: "DOMAIN_SPECIMEN_UNRESOLVED",
    stations: changingStations("specimen.apply"),
    run: () => Promise.reject(new Error("Never runs.")),
  };
  const routes: readonly (readonly [
    string,
    string,
    (target: object) => void,
  ])[] = [
    [
      "command()",
      "specimen.read",
      (target) => {
        Reflect.apply(command, undefined, [target]);
      },
    ],
    [
      "changing()",
      "specimen.apply",
      (target) => {
        Reflect.apply(changing, undefined, [target]);
      },
    ],
    [
      "raw contractFor declaration",
      "specimen.read",
      (target) => {
        Reflect.apply(contractFor, undefined, [
          { cli: "specimen", commands: [target] },
        ]);
      },
    ],
  ];
  const bases: Readonly<Record<string, object>> = {
    "command()": readSpec,
    "changing()": changingSpec,
    "raw contractFor declaration": host("specimen.read"),
  };
  for (const throws of [false, true])
    for (const [route, identity, build] of routes) {
      let getterCalls = 0;
      const target = Object.defineProperty({ ...bases[route] }, "plain", {
        enumerable: true,
        get: () => {
          getterCalls += 1;
          if (throws) throw new Error("The plain getter ran.");
          return () => [];
        },
      });
      expect(
        () => {
          build(target);
        },
        `${route} throws=${String(throws)}`,
      ).toThrow(plainRefusal(identity));
      expect(getterCalls, `${route} throws=${String(throws)}`).toBe(0);
    }
});

test("getter-backed route, input, stations and capabilities are frozen at admission", async () => {
  const newFlag = {
    name: "--new",
    aliases: [],
    summary: "New choice.",
    required: false,
    repeatable: false,
    value: null,
  };
  const options: (typeof newFlag)[] = [];
  const stations: unknown[] = [];
  const capabilities: Record<string, unknown> = {};
  const held = {
    route: ["read"],
    input: { ...empty, options },
    stations,
    capabilities,
  };
  const declaration = { ...host("specimen.read") };
  let getterCalls = 0;
  for (const [key, value] of Object.entries(held))
    Object.defineProperty(declaration, key, {
      enumerable: true,
      get: () => {
        getterCalls += 1;
        return value;
      },
    });
  const contract = contractFor({ cli: "specimen", commands: [declaration] });
  expect(getterCalls).toBeGreaterThan(0);
  for (const value of Object.values(held))
    expect(Object.isFrozen(value)).toBe(true);
  expect(Object.isFrozen(held.input.options)).toBe(true);
  expect(() => {
    held.route[0] = "other";
  }).toThrow(TypeError);
  expect(() => {
    held.input.options.push(newFlag);
  }).toThrow(TypeError);
  expect(() => {
    held.stations.push({});
  }).toThrow(TypeError);
  expect(() => {
    held.capabilities.approval = true;
  }).toThrow(TypeError);
  expect(await contract.resolve(["read"])).toMatchObject({
    ok: true,
    value: { commandIdentity: "specimen.read" },
  });
  expect(await contract.resolve(["read", "--new"])).toMatchObject({
    ok: false,
  });
});

const invalidCauseRowMessage =
  "Invalid cause row. Repair: declare outcome, transactionState, failureClass, exitCode, retryable and guidance matching Command Contract 3; carriesData: true is allowed only on an unchanged domain refusal.";

const causePrefixRefusal = (code: string): Error =>
  new Error(
    `Cause code ${code} does not agree with its row. Repair: start a success code with SUCCESS_ and any other code with its failure class in capitals, such as DOMAIN_.`,
  );

const domainRefusalRow = {
  outcome: "refused",
  transactionState: "unchanged",
  failureClass: "domain",
  exitCode: 3,
  retryable: false,
  guidance: "next",
} as const;

const domainFailedRow = {
  outcome: "failed",
  transactionState: "unchanged",
  failureClass: "domain",
  exitCode: 3,
  retryable: false,
  guidance: "next",
} as const;

function admitCauses(causes: Record<string, unknown>): void {
  Reflect.apply(contractFor, undefined, [
    { cli: "specimen", commands: [], causes },
  ]);
}

const prototypeStationBase = {
  trigger: "Triggered.",
  independentObservable: "refused",
  repairAction: "Fix it.",
  guidance: { next: { kind: "instruction", text: "Fix it." } },
  ...stationWords,
} as const;

function admitPrototype(
  cli: string,
  identity: string,
  route: readonly string[],
  causes: Readonly<Record<string, unknown>>,
  badStation: ReturnType<typeof station>,
): void {
  const cmd = command({
    identity,
    route,
    summary: "Prototype.",
    input: empty,
    capabilities: {},
    stations: [
      station(commonCauses, {
        commandIdentity: identity,
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Succeeded.",
        independentObservable: "ok",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        ...stationWords,
      }),
      badStation,
    ],
    run: () => Promise.reject(new Error("Never runs.")),
  });
  Reflect.apply(contractFor, undefined, [{ cli, causes, commands: [cmd] }]);
}

test("contractFor refuses SUCCESS_BOOM on a failed domain row, banana on a refusal, and USAGE_SYNTHETIC on a domain row, while admitting commonCauses", () => {
  expect(() => {
    admitCauses({ ...commonCauses, SUCCESS_BOOM: domainFailedRow });
  }).toThrow(causePrefixRefusal("SUCCESS_BOOM"));
  expect(() => {
    admitCauses({ ...commonCauses, banana: domainRefusalRow });
  }).toThrow(causePrefixRefusal("banana"));
  expect(() => {
    admitCauses({ ...commonCauses, USAGE_SYNTHETIC: domainRefusalRow });
  }).toThrow(causePrefixRefusal("USAGE_SYNTHETIC"));
  expect(
    contractFor({ cli: "specimen", commands: [], causes: commonCauses }).cli,
  ).toBe("specimen");
  const exampleCauses = {
    ...commonCauses,
    DOMAIN_MOONS_UNKNOWN_PLANET: domainRefusalRow,
    DOMAIN_MOONS_VISIT_HELD: refusedHandoff,
    DOMAIN_MOONS_VISIT_UNRESOLVED: refusedHandoff,
    DOMAIN_MOONS_VISIT_UNAVAILABLE: refusedHandoff,
    DOMAIN_MOONS_VISIT_NOT_OPENED: {
      ...refusedHandoff,
      outcome: "failed",
      transactionState: "completed",
    },
    DOMAIN_MOONS_VISIT_PARTIAL: {
      ...refusedHandoff,
      outcome: "failed",
      transactionState: "partially-completed",
    },
    DOMAIN_MOONS_VISIT_UNCONFIRMED: {
      ...refusedHandoff,
      outcome: "failed",
      transactionState: "unknown",
    },
  } as const;
  expect(
    contractFor({ cli: "moons", commands: [], causes: exampleCauses }).cli,
  ).toBe("moons");
  for (const code of ["banana", "SUCCESS_BOOM"]) {
    expect(() => {
      admitCauses({
        ...commonCauses,
        [code]: { ...domainRefusalRow, retryable: true },
      });
    }).toThrow(new Error(invalidCauseRowMessage));
  }
});

test("contractFor admits every cause prefix that agrees with its row and refuses every mismatched prefix or malformed cause spelling", () => {
  const validRows = [
    [
      "SUCCESS_",
      {
        outcome: "success",
        transactionState: "unchanged",
        failureClass: null,
        exitCode: 0,
        retryable: false,
        guidance: "next",
      },
    ],
    [
      "USAGE_",
      {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "usage",
        exitCode: 2,
        retryable: false,
        guidance: "next",
      },
    ],
    [
      "SCHEMA_",
      {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "schema",
        exitCode: 4,
        retryable: false,
        guidance: "next",
      },
    ],
    ["DOMAIN_", domainRefusalRow],
    [
      "TRANSIENT_",
      {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "transient",
        exitCode: 75,
        retryable: true,
        guidance: "next",
      },
    ],
    [
      "INTERNAL_",
      {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "internal",
        exitCode: 1,
        retryable: false,
        guidance: "next",
      },
    ],
  ] as const;

  const prefixes = validRows.map(([prefix]) => prefix);

  for (const [expectedPrefix, row] of validRows) {
    for (const prefix of prefixes) {
      const code = `${prefix}SPECIMEN_CASE`;
      if (prefix === expectedPrefix) {
        expect(
          contractFor({
            cli: "specimen",
            commands: [],
            causes: { ...commonCauses, [code]: row },
          }).cli,
          `${code} on ${expectedPrefix}`,
        ).toBe("specimen");
      } else {
        expect(() => {
          admitCauses({ ...commonCauses, [code]: row });
        }, `${code} on ${expectedPrefix}`).toThrow(causePrefixRefusal(code));
      }
    }
  }

  for (const malformedCode of [
    "DOMAIN_",
    "DOMAIN_lower",
    "DOMAIN-HYPHEN",
    "OTHER_CUSTOM",
    "DOMAIN_BAD ",
    " DOMAIN_BAD",
    "domain_bad",
    "OK_DONE",
    "ERR_BAD",
    "RETRY_LATER",
  ]) {
    expect(() => {
      admitCauses({ ...commonCauses, [malformedCode]: domainRefusalRow });
    }, malformedCode).toThrow(causePrefixRefusal(malformedCode));
  }
});

test("SOL-1 wrong-prefix prototype is refused at start-up", () => {
  const causes = {
    ...commonCauses,
    SUCCESS_PROBE_REFUSED: domainRefusalRow,
  } as const;
  expect(() => {
    admitPrototype(
      "probe",
      "probe.read",
      ["read"],
      causes,
      station(causes, {
        commandIdentity: "probe.read",
        causeCode: "SUCCESS_PROBE_REFUSED",
        ...prototypeStationBase,
      }),
    );
  }).toThrow(causePrefixRefusal("SUCCESS_PROBE_REFUSED"));
});

test("SOL-2 P13 USAGE_SYNTHETIC domain cause prototype is refused at start-up", () => {
  const causes = {
    ...commonCauses,
    USAGE_SYNTHETIC: domainRefusalRow,
  } as const;
  expect(() => {
    admitPrototype(
      "prefix",
      "prefix.run",
      ["run"],
      causes,
      station(causes, {
        commandIdentity: "prefix.run",
        causeCode: "USAGE_SYNTHETIC",
        ...prototypeStationBase,
      }),
    );
  }).toThrow(causePrefixRefusal("USAGE_SYNTHETIC"));
});

test("NEON-mini bad-causes prototype is refused at start-up", () => {
  const failedCauses = {
    ...commonCauses,
    SUCCESS_BOOM: domainFailedRow,
  } as const;
  expect(() => {
    admitPrototype(
      "proto",
      "proto.bad-causes",
      ["bad-causes"],
      failedCauses,
      station(failedCauses, {
        commandIdentity: "proto.bad-causes",
        causeCode: "SUCCESS_BOOM",
        ...prototypeStationBase,
      }),
    );
  }).toThrow(causePrefixRefusal("SUCCESS_BOOM"));
  const refusedCauses = {
    ...commonCauses,
    banana: domainRefusalRow,
  } as const;
  expect(() => {
    admitPrototype(
      "proto",
      "proto.bad-causes",
      ["bad-causes"],
      refusedCauses,
      station(refusedCauses, {
        commandIdentity: "proto.bad-causes",
        causeCode: "banana",
        ...prototypeStationBase,
      }),
    );
  }).toThrow(causePrefixRefusal("banana"));
});

test("NEON-laptop M3 cause prefix prototype is refused at start-up", () => {
  const failedCauses = {
    ...commonCauses,
    SUCCESS_ACTUALLY_FAILED: domainFailedRow,
  } as const;
  expect(() => {
    admitPrototype(
      "m3",
      "m3.run",
      ["run"],
      failedCauses,
      station(failedCauses, {
        commandIdentity: "m3.run",
        causeCode: "SUCCESS_ACTUALLY_FAILED",
        ...prototypeStationBase,
      }),
    );
  }).toThrow(causePrefixRefusal("SUCCESS_ACTUALLY_FAILED"));
  const refusedCauses = {
    ...commonCauses,
    banana: domainRefusalRow,
  } as const;
  expect(() => {
    admitPrototype(
      "m3",
      "m3.run",
      ["run"],
      refusedCauses,
      station(refusedCauses, {
        commandIdentity: "m3.run",
        causeCode: "banana",
        ...prototypeStationBase,
      }),
    );
  }).toThrow(causePrefixRefusal("banana"));
});
