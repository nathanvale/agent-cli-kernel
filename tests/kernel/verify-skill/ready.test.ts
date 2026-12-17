import { afterAll, describe, expect, test } from "bun:test";
import { rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  quotedLine,
  readiness,
  toolchainBun,
} from "../../../skills/verify-cli/helper/ready.ts";
import {
  causeOf,
  viaKernelFreeCheck,
  envelopeIn,
  field,
  fixture,
  helper,
  helperAlone,
  releaseWorlds,
  watchdog,
  world,
  writePackage,
} from "./harness.ts";

afterAll(releaseWorlds);

describe("ready", () => {
  test(
    "ready passes the author skill's example",
    async () => {
      const at = world();
      const plain = await viaKernelFreeCheck(at, ["ready", at.example]);
      expect(plain).toMatchObject({
        exit: 0,
        stderr: "",
      });
      expect(plain.stdout.split("\n")[0]).toBe(
        "The target is ready: 8 readiness checks passed.",
      );
      const json = await viaKernelFreeCheck(at, [
        "ready",
        at.example,
        "--json",
      ]);
      expect(field(envelopeIn(json), "result", "data")).toEqual({
        contractVersion: "3.0.0",
        commands: [
          { commandIdentity: "moons.list", effectClass: "inspect" },
          { commandIdentity: "moons.pending", effectClass: "inspect" },
          { commandIdentity: "moons.show", effectClass: "inspect" },
          { commandIdentity: "moons.visit", effectClass: "external" },
        ],
      });
    },
    watchdog(0, 2),
  );

  test(
    "ready refuses a target that selects approval without state and quotes the kernel's sentence",
    async () => {
      const at = world();
      const ran = await viaKernelFreeCheck(at, [
        "ready",
        fixture(at, "approval-cli.ts"),
        "--json",
      ]);
      expect({ exit: ran.exit, stderr: ran.stderr }).toEqual({
        exit: 3,
        stderr: "",
      });
      expect(ran.stdout.split("\n")).toHaveLength(2);
      const envelope = envelopeIn(ran);
      expect(field(envelope, "result", "causeCode")).toBe(
        "DOMAIN_VERIFY_TARGET_START",
      );
      expect(String(field(envelope, "message"))).toContain(
        "Approval requires the state add-on",
      );
    },
    watchdog(0, 1),
  );

  test(
    "ready refuses a target that throws at start and quotes its error",
    async () => {
      const at = world();
      const ran = await helper(at, ["ready", fixture(at, "throwing-cli.ts")]);
      expect({ exit: ran.exit, cause: causeOf(ran) }).toEqual({
        exit: 3,
        cause: "DOMAIN_VERIFY_TARGET_START",
      });
      expect(String(field(JSON.parse(ran.stdout), "message"))).toBe(
        "The target did not start: its usage probe exited 1, and its discovery probe wrote no envelope. Its first error: error: The target's own start-up failed before its kernel ran.",
      );
    },
    watchdog(1),
  );

  test(
    "ready refuses a missing entry file as a target that did not start",
    async () => {
      const at = world();
      const ran = await helper(at, ["ready", join(at.repo, "src", "gone.ts")]);
      expect({ exit: ran.exit, cause: causeOf(ran) }).toEqual({
        exit: 3,
        cause: "DOMAIN_VERIFY_TARGET_START",
      });
    },
    watchdog(1),
  );

  test(
    "ready names a Bun that is not the toolchain pin",
    async () => {
      const at = world();
      writePackage(at.repo, { packageManager: "bun@0.0.1" });
      const ran = await helper(at, ["ready", at.example]);
      expect({
        exit: ran.exit,
        cause: causeOf(ran),
        message: field(JSON.parse(ran.stdout), "message"),
      }).toEqual({
        exit: 3,
        cause: "DOMAIN_VERIFY_FINDINGS",
        message: `1 of 8 readiness checks failed: bun-matches-toolchain-pin. Running Bun ${Bun.version} did not match packageManager "0.0.1". Switch to a Bun matching packageManager "0.0.1" or update it in package.json, then run ready again.`,
      });
    },
    watchdog(1),
  );

  test(
    "ready names a Bun that is not the devEngines pin when packageManager is absent",
    async () => {
      const at = world();
      writePackage(at.repo, {
        packageManager: undefined,
        devEngines: {
          packageManager: { name: "bun", version: "0.0.1", onFail: "error" },
        },
      });
      const ran = await helper(at, ["ready", at.example]);
      expect({
        exit: ran.exit,
        cause: causeOf(ran),
        message: field(JSON.parse(ran.stdout), "message"),
      }).toEqual({
        exit: 3,
        cause: "DOMAIN_VERIFY_FINDINGS",
        message: `1 of 8 readiness checks failed: bun-matches-toolchain-pin. Running Bun ${Bun.version} did not match devEngines.packageManager "0.0.1". Switch to a Bun matching devEngines.packageManager "0.0.1" or update it in package.json, then run ready again.`,
      });
    },
    watchdog(1),
  );

  test(
    "ready passes a devEngines Bun range that the running Bun satisfies",
    async () => {
      const at = world();
      writePackage(at.repo, {
        packageManager: undefined,
        devEngines: {
          packageManager: {
            name: "bun",
            version: ">=1.0.0 <99.0.0",
            onFail: "error",
          },
        },
      });
      const ran = await helper(at, ["ready", at.example]);
      expect({
        exit: ran.exit,
        cause: causeOf(ran),
        message: field(JSON.parse(ran.stdout), "message"),
      }).toEqual({
        exit: 0,
        cause: "SUCCESS_UNCHANGED",
        message: "The target is ready: 8 readiness checks passed.",
      });
    },
    watchdog(1),
  );

  test(
    "ready refuses a devEngines Bun range that the running Bun does not satisfy and names the entry",
    async () => {
      const at = world();
      writePackage(at.repo, {
        packageManager: undefined,
        devEngines: {
          packageManager: {
            name: "bun",
            version: ">=99.0.0 <100.0.0",
            onFail: "error",
          },
        },
      });
      const ran = await helper(at, ["ready", at.example]);
      expect({
        exit: ran.exit,
        cause: causeOf(ran),
        message: field(JSON.parse(ran.stdout), "message"),
      }).toEqual({
        exit: 3,
        cause: "DOMAIN_VERIFY_FINDINGS",
        message: `1 of 8 readiness checks failed: bun-matches-toolchain-pin. Running Bun ${Bun.version} did not match devEngines.packageManager ">=99.0.0 <100.0.0". Switch to a Bun matching devEngines.packageManager ">=99.0.0 <100.0.0" or update it in package.json, then run ready again.`,
      });
    },
    watchdog(1),
  );

  test(
    "ready refuses an invalid devEngines Bun range and names the entry",
    async () => {
      const at = world();
      writePackage(at.repo, {
        packageManager: undefined,
        devEngines: {
          packageManager: {
            name: "bun",
            version: "garbage",
            onFail: "error",
          },
        },
      });
      const ran = await helper(at, ["ready", at.example]);
      expect({
        exit: ran.exit,
        cause: causeOf(ran),
        message: field(JSON.parse(ran.stdout), "message"),
      }).toEqual({
        exit: 3,
        cause: "DOMAIN_VERIFY_FINDINGS",
        message: `1 of 8 readiness checks failed: bun-matches-toolchain-pin. Running Bun ${Bun.version} did not match invalid devEngines.packageManager "garbage". Replace invalid devEngines.packageManager "garbage" in package.json with an exact version or valid semver range, then run ready again.`,
      });
    },
    watchdog(1),
  );

  test(
    "ready refuses a symbolic-link package.json and names the symbolic-link restriction in the repair",
    async () => {
      const at = world();
      const target = join(at.folder, "linked-package.json");
      const packagePath = join(at.repo, "package.json");
      writeFileSync(
        target,
        `${JSON.stringify({ packageManager: `bun@${Bun.version}` })}\n`,
      );
      rmSync(packagePath);
      symlinkSync(target, packagePath);
      const ran = await helper(at, ["ready", at.example]);
      expect({
        exit: ran.exit,
        cause: causeOf(ran),
        message: field(JSON.parse(ran.stdout), "message"),
      }).toEqual({
        exit: 3,
        cause: "DOMAIN_VERIFY_FINDINGS",
        message: `1 of 8 readiness checks failed: bun-matches-toolchain-pin. Could not read package.json (${packagePath} is a symbolic link). Replace the symbolic link at package.json with a regular file, then run ready again.`,
      });
    },
    watchdog(1),
  );

  test(
    "ready refuses an invalid-JSON package.json and names the JSON error and repair",
    async () => {
      const at = world();
      const packagePath = join(at.repo, "package.json");
      const badJson = "{ not json";
      let parseMessage = "";
      try {
        JSON.parse(badJson);
      } catch (error) {
        parseMessage = error instanceof Error ? error.message : String(error);
      }
      writeFileSync(packagePath, badJson);
      const ran = await helper(at, ["ready", at.example]);
      expect({
        exit: ran.exit,
        cause: causeOf(ran),
        message: field(JSON.parse(ran.stdout), "message"),
      }).toEqual({
        exit: 3,
        cause: "DOMAIN_VERIFY_FINDINGS",
        message: `1 of 8 readiness checks failed: bun-matches-toolchain-pin. Could not read package.json (${packagePath} is not JSON: ${parseMessage}). Fix package.json so it is valid JSON, then run ready again.`,
      });
    },
    watchdog(1),
  );

  test(
    "each step starts in the repository root",
    async () => {
      const at = world();
      const ran = await viaKernelFreeCheck(
        at,
        ["ready", join("..", "fixtures", "relative-cli.ts")],
        { cwd: join(at.repo, "src") },
      );
      expect({ exit: ran.exit, stderr: ran.stderr }).toEqual({
        exit: 0,
        stderr: "",
      });
    },
    watchdog(0, 1),
  );

  test(
    "the helper's own input takes an absolute target path only",
    async () => {
      const at = world();
      const ran = await helperAlone(at, ["ready", "src/cli.ts"]);
      expect({ exit: ran.exit, cause: causeOf(ran) }).toEqual({
        exit: 2,
        cause: "USAGE_INVALID_INVOCATION",
      });
    },
    watchdog(1),
  );
});

describe("how ready judges its two probes", () => {
  const usage = {
    exitCode: 2,
    stdout: "",
    stderr:
      "moons: No declared command matches this invocation. [USAGE_UNKNOWN_COMMAND]\n",
  };
  const discovery = {
    exitCode: 0,
    stdout: `${JSON.stringify({
      contractVersion: "3.0.0",
      result: {
        exitCode: 0,
        commandIdentity: "moons.discovery",
        causeCode: "SUCCESS_UNCHANGED",
        data: {
          commands: [
            {
              commandIdentity: "moons.help",
              route: ["--help"],
              effectClass: "inspect",
            },
            {
              commandIdentity: "moons.list",
              route: ["list"],
              effectClass: "inspect",
            },
          ],
        },
      },
    })}\n`,
    stderr: "",
  };

  test("a sound target passes all eight checks", () => {
    expect(
      readiness(
        usage,
        discovery,
        {
          kind: "pinned",
          entries: [
            { kind: "exact", source: "packageManager", version: "1.4.4" },
          ],
        },
        "1.4.4",
      ),
    ).toMatchObject({
      kind: "judged",
      failed: [],
      contractVersion: "3.0.0",
    });
  });

  test("a target that answered neither probe did not start, and its message quotes the first error line", () => {
    expect(
      readiness(
        { exitCode: 1, stdout: "", stderr: "trace\nerror: boom\nmore\n" },
        { exitCode: 1, stdout: "", stderr: "" },
        { kind: "none" },
        "1.4.4",
      ),
    ).toEqual({
      kind: "not-started",
      message:
        "The target did not start: its usage probe exited 1, and its discovery probe wrote no envelope. Its first error: error: boom",
    });
  });

  test("a target that answered only one probe started, and its failed checks are findings", () => {
    expect(
      readiness(
        usage,
        { exitCode: 1, stdout: "", stderr: "" },
        { kind: "none" },
        "1.4.4",
      ),
    ).toMatchObject({
      kind: "judged",
      failed: [
        "discovery-exit",
        "discovery-one-envelope",
        "discovery-lists-a-command",
      ],
    });
  });

  test("ready cuts a quoted error line at 300 characters", () => {
    const kept = `error: ${"x".repeat(293)}`;
    expect(kept).toHaveLength(300);
    expect(quotedLine(`${kept}\n`)).toBe(kept);
    expect(quotedLine(`${kept}y\n`)).toBe(kept);
  });

  test("the quoted line is the first error line, else the first line that is not empty", () => {
    expect(quotedLine("\n  \nfirst\nerror: second\n")).toBe("error: second");
    expect(quotedLine("\n  \nfirst\nsecond\n")).toBe("first");
    expect(quotedLine("")).toBe("");
  });

  test("the toolchain pin is read from packageManager, no field pins nothing, and an unreadable package.json fails the check", () => {
    const at = world();
    expect(toolchainBun(at.repo)).toEqual({
      kind: "pinned",
      entries: [
        { kind: "exact", source: "packageManager", version: Bun.version },
      ],
    });
    writePackage(at.repo, { packageManager: undefined });
    expect(toolchainBun(at.repo)).toEqual({ kind: "none" });
    expect(toolchainBun(undefined)).toEqual({ kind: "none" });
    writeFileSync(join(at.repo, "package.json"), "{ not json");
    const unreadable = toolchainBun(at.repo);
    expect(unreadable.kind).toBe("unreadable");
    expect(readiness(usage, discovery, unreadable, Bun.version)).toMatchObject({
      failed: ["bun-matches-toolchain-pin"],
    });
  });

  test("the toolchain pin drops a packageManager hash and reads every Bun entry of devEngines.packageManager", () => {
    const at = world();
    writePackage(at.repo, { packageManager: "bun@1.2.3+sha512.abc" });
    expect(toolchainBun(at.repo)).toEqual({
      kind: "pinned",
      entries: [{ kind: "exact", source: "packageManager", version: "1.2.3" }],
    });
    writePackage(at.repo, {
      packageManager: undefined,
      devEngines: { packageManager: { name: "bun", version: "1.2.3" } },
    });
    expect(toolchainBun(at.repo)).toEqual({
      kind: "pinned",
      entries: [
        {
          kind: "exact",
          source: "devEngines.packageManager",
          version: "1.2.3",
        },
      ],
    });
    writePackage(at.repo, {
      packageManager: undefined,
      devEngines: {
        packageManager: [
          { name: "npm", version: "9.0.0" },
          { name: "bun", version: "1.2.3" },
        ],
      },
    });
    expect(toolchainBun(at.repo)).toEqual({
      kind: "pinned",
      entries: [
        {
          kind: "exact",
          source: "devEngines.packageManager",
          version: "1.2.3",
        },
      ],
    });
    writePackage(at.repo, {
      packageManager: undefined,
      devEngines: {
        packageManager: { name: "bun", version: ">=1.4.5 <2.0.0" },
      },
    });
    expect(toolchainBun(at.repo)).toEqual({
      kind: "pinned",
      entries: [
        {
          kind: "range",
          source: "devEngines.packageManager",
          range: ">=1.4.5 <2.0.0",
        },
      ],
    });
    writePackage(at.repo, {
      packageManager: undefined,
      devEngines: { packageManager: { name: "bun", version: "garbage" } },
    });
    expect(toolchainBun(at.repo)).toEqual({
      kind: "pinned",
      entries: [
        {
          kind: "invalid",
          source: "devEngines.packageManager",
          raw: "garbage",
        },
      ],
    });
    writePackage(at.repo, {
      packageManager: undefined,
      devEngines: { packageManager: { name: "npm", version: "9.0.0" } },
    });
    expect(toolchainBun(at.repo)).toEqual({ kind: "none" });
  });

  test("on the pinned Bun, Bun.semver.satisfies fails open on invalid strings, so the toolchain check parses before calling it", () => {
    for (const invalid of [
      "garbage",
      "",
      "not a range >=",
      "^1.4.5+bad..x",
      ">=1.4.5+",
    ])
      expect(Bun.semver.satisfies("1.4.5", invalid)).toBe(true);
  });

  test("devEngines range accepts a running Bun inside the range and refuses one outside it", () => {
    const at = world();
    writePackage(at.repo, {
      packageManager: undefined,
      devEngines: {
        packageManager: { name: "bun", version: ">=1.4.5 <2.0.0" },
      },
    });
    expect(
      readiness(usage, discovery, toolchainBun(at.repo), "1.4.5"),
    ).toMatchObject({
      failed: [],
    });

    writePackage(at.repo, {
      packageManager: undefined,
      devEngines: {
        packageManager: { name: "bun", version: ">=1.5.0 <2.0.0" },
      },
    });
    expect(
      readiness(usage, discovery, toolchainBun(at.repo), "1.4.5"),
    ).toMatchObject({
      failed: ["bun-matches-toolchain-pin"],
    });

    writePackage(at.repo, { packageManager: "bun@1.4.6" });
    expect(
      readiness(usage, discovery, toolchainBun(at.repo), "1.4.5"),
    ).toMatchObject({
      failed: ["bun-matches-toolchain-pin"],
    });

    writePackage(at.repo, { packageManager: "bun@1.4.5+sha512.x" });
    expect(
      readiness(usage, discovery, toolchainBun(at.repo), "1.4.5"),
    ).toMatchObject({
      failed: [],
    });

    writePackage(at.repo, {
      packageManager: "bun@1.4.5",
      devEngines: {
        packageManager: { name: "bun", version: ">=1.4.5 <2.0.0" },
      },
    });
    expect(
      readiness(usage, discovery, toolchainBun(at.repo), "1.4.5"),
    ).toMatchObject({
      failed: [],
    });

    writePackage(at.repo, {
      packageManager: "bun@1.4.5",
      devEngines: {
        packageManager: { name: "bun", version: ">=1.5.0 <2.0.0" },
      },
    });
    expect(
      readiness(usage, discovery, toolchainBun(at.repo), "1.4.5"),
    ).toMatchObject({
      failed: ["bun-matches-toolchain-pin"],
    });

    writePackage(at.repo, { packageManager: "bun@>=1.4.5 <2.0.0" });
    expect(
      readiness(usage, discovery, toolchainBun(at.repo), "1.4.5"),
    ).toMatchObject({
      failed: ["bun-matches-toolchain-pin"],
    });
  });

  test("wildcard devEngines ranges pass when satisfied and fail when unsatisfied", () => {
    const at = world();
    for (const range of [
      "*",
      "x",
      "X",
      "*.*",
      "x.x.x",
      "1.x",
      "1.4.x",
      ">=1.4.5 || *",
    ]) {
      writePackage(at.repo, {
        packageManager: undefined,
        devEngines: { packageManager: { name: "bun", version: range } },
      });
      expect(toolchainBun(at.repo)).toEqual({
        kind: "pinned",
        entries: [
          { kind: "range", source: "devEngines.packageManager", range },
        ],
      });
      expect(
        readiness(usage, discovery, toolchainBun(at.repo), "1.4.5"),
      ).toMatchObject({
        failed: [],
      });
    }
    for (const range of ["2.x", "1.5.x"]) {
      writePackage(at.repo, {
        packageManager: undefined,
        devEngines: { packageManager: { name: "bun", version: range } },
      });
      expect(
        readiness(usage, discovery, toolchainBun(at.repo), "1.4.5"),
      ).toMatchObject({
        failed: ["bun-matches-toolchain-pin"],
      });
    }
  });

  test("well-formed build metadata is accepted on exact versions and range operands, while exact devEngines entries still match exactly", () => {
    const at = world();
    for (const range of [
      ">=1.4.5+build.1 <2.0.0",
      "^1.4.5+build.1",
      ">=1.4.5-alpha.1+build-1 <2.0.0",
      "1.4.5+001 - 2.0.0+build.2",
    ]) {
      writePackage(at.repo, {
        packageManager: undefined,
        devEngines: { packageManager: { name: "bun", version: range } },
      });
      expect(toolchainBun(at.repo)).toEqual({
        kind: "pinned",
        entries: [
          { kind: "range", source: "devEngines.packageManager", range },
        ],
      });
      expect(
        readiness(usage, discovery, toolchainBun(at.repo), "1.4.5"),
      ).toMatchObject({
        failed: [],
      });
    }
    writePackage(at.repo, {
      packageManager: undefined,
      devEngines: {
        packageManager: { name: "bun", version: ">=1.5.0+build.1 <2.0.0" },
      },
    });
    expect(
      readiness(usage, discovery, toolchainBun(at.repo), "1.4.5"),
    ).toMatchObject({
      failed: ["bun-matches-toolchain-pin"],
    });

    for (const version of [
      "1.4.5+build.1",
      "1.4.5+build-1",
      "1.4.5-alpha.1+build.1",
    ]) {
      writePackage(at.repo, {
        packageManager: undefined,
        devEngines: { packageManager: { name: "bun", version } },
      });
      expect(toolchainBun(at.repo)).toEqual({
        kind: "pinned",
        entries: [
          { kind: "exact", source: "devEngines.packageManager", version },
        ],
      });
      expect(
        readiness(usage, discovery, toolchainBun(at.repo), version),
      ).toMatchObject({
        failed: [],
      });
      expect(
        readiness(usage, discovery, toolchainBun(at.repo), "1.4.5"),
      ).toMatchObject({
        failed: ["bun-matches-toolchain-pin"],
      });
    }
  });

  test("invalid toolchain pin strings fail closed", () => {
    const at = world();
    const invalidInputs = [
      "garbage",
      "",
      "   ",
      "not a range >=",
      "*.1",
      "x.1.0",
      ">=1.4.5 garbage",
      ">=1.4.5 || ",
      "|| >=1.4.5",
      ">=",
      "1.4.5.6",
      "01.4.5",
      "v1.4.5",
      "1.4.5-",
      "1.4.5+",
      ">=1.4.5+",
      "^1.4.5+bad..x",
      "1.4.5+.a",
      "1.4.5+a.",
      "1.4.5+a+b",
      "1.4.5+bad!",
    ];
    for (const invalid of invalidInputs) {
      writePackage(at.repo, {
        packageManager: undefined,
        devEngines: { packageManager: { name: "bun", version: invalid } },
      });
      const pin = toolchainBun(at.repo);
      expect(pin).toEqual({
        kind: "pinned",
        entries: [
          {
            kind: "invalid",
            source: "devEngines.packageManager",
            raw: invalid,
          },
        ],
      });
      expect(readiness(usage, discovery, pin, "1.4.5")).toMatchObject({
        failed: ["bun-matches-toolchain-pin"],
      });
    }
    for (const invalid of ["1.4.5+", "1.4.5+bad..x", "1.4.5+a+b"]) {
      writePackage(at.repo, { packageManager: `bun@${invalid}` });
      const pin = toolchainBun(at.repo);
      expect(pin).toEqual({
        kind: "pinned",
        entries: [{ kind: "invalid", source: "packageManager", raw: invalid }],
      });
      expect(readiness(usage, discovery, pin, "1.4.5")).toMatchObject({
        failed: ["bun-matches-toolchain-pin"],
      });
    }
  });

  test("generated exact versions, valid ranges, and invalid strings match Bun.semver.satisfies or fail closed", () => {
    const at = world();
    let seed = 0x00031400;
    const nextInt = (bound: number): number => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed % bound;
    };
    const randomVersion = (): string =>
      `${String(nextInt(4))}.${String(nextInt(10))}.${String(nextInt(10))}`;

    for (let index = 0; index < 20; index += 1) {
      const pinned = randomVersion();
      const running = index % 2 === 0 ? pinned : randomVersion();
      writePackage(at.repo, {
        packageManager: undefined,
        devEngines: { packageManager: { name: "bun", version: pinned } },
      });
      const judged = readiness(
        usage,
        discovery,
        toolchainBun(at.repo),
        running,
      );
      expect(judged).toMatchObject({
        failed: pinned === running ? [] : ["bun-matches-toolchain-pin"],
      });
    }

    const rangeBuilders = [
      (): string => `>=${randomVersion()} <${String(nextInt(4) + 1)}.0.0`,
      (): string => `^${randomVersion()}`,
      (): string => `~${randomVersion()}`,
      (): string => `${randomVersion()} - ${randomVersion()}`,
      (): string =>
        `>=${randomVersion()} <${String(nextInt(4) + 1)}.0.0 || >=${randomVersion()}`,
      (): string => `${String(nextInt(4))}.${String(nextInt(10))}.x`,
      (): string => `${String(nextInt(4))}.x`,
      (): string => "*",
      (): string => "x",
      (): string => "X",
      (): string => `^${randomVersion()}+build.${String(nextInt(10))}`,
      (): string =>
        `>=${randomVersion()}+meta-${String(nextInt(10))} <${String(nextInt(4) + 1)}.0.0`,
    ];
    for (let index = 0; index < 30; index += 1) {
      const builder = rangeBuilders[index % rangeBuilders.length];
      if (builder === undefined) continue;
      const range = builder();
      const running = randomVersion();
      writePackage(at.repo, {
        packageManager: undefined,
        devEngines: { packageManager: { name: "bun", version: range } },
      });
      const judged = readiness(
        usage,
        discovery,
        toolchainBun(at.repo),
        running,
      );
      expect(judged).toMatchObject({
        failed: Bun.semver.satisfies(running, range)
          ? []
          : ["bun-matches-toolchain-pin"],
      });
    }

    const invalidBuilders = [
      (): string => `bad-${String(nextInt(999))}`,
      (): string => `>=${randomVersion()} extra`,
      (): string => `not a range >=`,
      (): string => `*.${String(nextInt(10))}`,
      (): string => `>=${randomVersion()} || `,
      (): string => `0${String(nextInt(9) + 1)}.${String(nextInt(10))}.0`,
      (): string => `${randomVersion()}.${String(nextInt(10))}`,
      (): string => `^${randomVersion()}+bad..x`,
      (): string => `>=${randomVersion()}+`,
    ];
    for (let index = 0; index < 21; index += 1) {
      const builder = invalidBuilders[index % invalidBuilders.length];
      if (builder === undefined) continue;
      const invalid = builder();
      const running = randomVersion();
      writePackage(at.repo, {
        packageManager: undefined,
        devEngines: { packageManager: { name: "bun", version: invalid } },
      });
      const judged = readiness(
        usage,
        discovery,
        toolchainBun(at.repo),
        running,
      );
      expect(judged).toMatchObject({
        failed: ["bun-matches-toolchain-pin"],
      });
    }
  });

  test("the toolchain check holds only when every pinned Bun is the running Bun", () => {
    const both = {
      kind: "pinned",
      entries: [
        { kind: "exact", source: "packageManager", version: "1.2.3" },
        {
          kind: "exact",
          source: "devEngines.packageManager",
          version: "1.2.4",
        },
      ],
    } as const;
    expect(readiness(usage, discovery, both, "1.2.3")).toMatchObject({
      failed: ["bun-matches-toolchain-pin"],
      pin: {
        kind: "failed",
        detail:
          'Running Bun 1.2.3 did not match devEngines.packageManager "1.2.4".',
        repair:
          'Switch to a Bun matching devEngines.packageManager "1.2.4" or update it in package.json, then run ready again.',
      },
    });
    const mixed = {
      kind: "pinned",
      entries: [
        { kind: "exact", source: "packageManager", version: "1.4.6" },
        {
          kind: "invalid",
          source: "devEngines.packageManager",
          raw: "garbage",
        },
      ],
    } as const;
    expect(readiness(usage, discovery, mixed, "1.4.5")).toMatchObject({
      failed: ["bun-matches-toolchain-pin"],
      pin: {
        kind: "failed",
        detail:
          'Running Bun 1.4.5 did not match packageManager "1.4.6", invalid devEngines.packageManager "garbage".',
        repair:
          'Switch to a Bun matching packageManager "1.4.6" or update it in package.json; replace invalid devEngines.packageManager "garbage" in package.json with an exact version or valid semver range, then run ready again.',
      },
    });
    const invalidPackageManager = {
      kind: "pinned",
      entries: [
        {
          kind: "invalid",
          source: "packageManager",
          raw: ">=1.4.5 <2.0.0",
        },
      ],
    } as const;
    expect(
      readiness(usage, discovery, invalidPackageManager, "1.4.5"),
    ).toMatchObject({
      failed: ["bun-matches-toolchain-pin"],
      pin: {
        kind: "failed",
        detail:
          'Running Bun 1.4.5 did not match invalid packageManager ">=1.4.5 <2.0.0".',
        repair:
          'Replace invalid packageManager ">=1.4.5 <2.0.0" in package.json with an exact version, then run ready again.',
      },
    });
    const same = {
      kind: "pinned",
      entries: [
        { kind: "exact", source: "packageManager", version: "1.2.3" },
        {
          kind: "exact",
          source: "devEngines.packageManager",
          version: "1.2.3",
        },
      ],
    } as const;
    expect(readiness(usage, discovery, same, "1.2.3")).toMatchObject({
      failed: [],
      pin: { kind: "matched" },
    });
  });

  test("unreadable package.json repairs name each exact restriction", () => {
    const cases = [
      {
        reason: "/repo/package.json is a symbolic link",
        repair:
          "Replace the symbolic link at package.json with a regular file, then run ready again.",
      },
      {
        reason: "/repo/package.json is not a regular file",
        repair:
          "Replace package.json with a regular file, then run ready again.",
      },
      {
        reason: "/repo/package.json is 200000000 bytes, over 134217728",
        repair:
          "Keep package.json within the 134217728-byte limit, then run ready again.",
      },
      {
        reason: "/repo/package.json exceeded 134217728 bytes while reading",
        repair:
          "Keep package.json within the 134217728-byte limit, then run ready again.",
      },
      {
        reason: "EACCES: permission denied, open '/repo/package.json'",
        repair: "Grant read permission on package.json, then run ready again.",
      },
      {
        reason: "EIO: i/o error, read '/repo/package.json'",
        repair:
          "Fix package.json (EIO: i/o error, read '/repo/package.json'), then run ready again.",
      },
      {
        reason: "/repo/package.json is not JSON: JSON Parse error",
        repair: "Fix package.json so it is valid JSON, then run ready again.",
      },
    ];
    for (const entry of cases) {
      expect(
        readiness(
          usage,
          discovery,
          { kind: "unreadable", reason: entry.reason },
          "1.4.5",
        ),
      ).toMatchObject({
        failed: ["bun-matches-toolchain-pin"],
        pin: {
          kind: "failed",
          detail: `Could not read package.json (${entry.reason}).`,
          repair: entry.repair,
        },
      });
    }
  });
});
