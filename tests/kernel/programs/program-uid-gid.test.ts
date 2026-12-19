import { existsSync, readdirSync, readFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  callerProgramDisclosure,
  programsAddon,
} from "../../../kernel/src/addons/programs/index.ts";
import {
  command,
  contractFor,
  type ProgramRequest,
} from "../../../kernel/src/kernel/index.ts";
import { record } from "../../../kernel/src/kernel/validation/primitives.ts";
import { testFolder } from "../../support/test-folder.ts";
import { emptyInput, unchanged } from "../kernel-repair/shapes.ts";
import {
  cleanup,
  envelopeOf,
  exitWithin,
  launch,
  requireTools,
  resultOf,
} from "../lifecycle/harness.ts";
import { errorSnapshot } from "./fixtures/error-snapshot.ts";

const probeBound = 10_000;
const timeout = 50_000;
const probeCli = join(import.meta.dir, "fixtures/program-uid-gid-cli.ts");
const routes = ["inspect", "supplied", "domain"] as const;
type Route = (typeof routes)[number];

const uidRefusal =
  "A program's uid must be an integer between 1 and 2147483647.";
const gidRefusal =
  "A program's gid must be an integer between 1 and 2147483647.";

const folders: string[] = [];
const attachedNow: { readonly killNow: () => void }[] = [];

function currentIds(): { readonly uid: number; readonly gid: number } {
  const getuid = process.getuid;
  const getgid = process.getgid;
  if (getuid === undefined || getgid === undefined)
    throw new Error(`UNPROVED on ${process.platform}: missing getuid/getgid.`);
  return { uid: getuid(), gid: getgid() };
}

beforeAll(() => {
  requireTools();
  for (const tool of ["/usr/bin/id", "/usr/bin/true"])
    if (!existsSync(tool))
      throw new Error(`UNPROVED on this host: missing ${tool}.`);
});

afterEach(async () => {
  for (const attached of attachedNow.splice(0)) attached.killNow();
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});

function makeTempFolder(): string {
  const folder = testFolder("kernel-programs-uid-gid-");
  folders.push(folder);
  return folder;
}

type Admission = { admitted: number; release: () => void };

function attachForRoute(route: Route, admission: Admission) {
  const attached = programsAddon().attach({
    runId: "uid-gid-run",
    commandIdentity: "rc.uid-gid",
    summary: `Refusal test of program uid and gid. ${callerProgramDisclosure}`,
    signal: new AbortController().signal,
    now: () => performance.now(),
  });
  attachedNow.push(attached);
  if (route !== "domain") {
    return (request: unknown): Promise<unknown> =>
      Promise.resolve(
        Reflect.apply(attached.capability[route], attached.capability, [
          request,
        ]),
      );
  }
  const effect = {
    runId: "uid-gid-run",
    effect: "e.uid-gid",
    admitStart: (
      _run: string,
      _effect: string,
      start: () => Promise<unknown>,
    ) => {
      admission.admitted += 1;
      return new Promise<void>((resolve) => {
        admission.release = resolve;
      }).then(start);
    },
  };
  const handle: unknown = Reflect.apply(
    attached.capability.domain,
    attached.capability,
    [effect],
  );
  return (request: unknown): Promise<unknown> => {
    const start: unknown = Reflect.get(Object(handle), "start");
    return typeof start === "function"
      ? Promise.resolve(Reflect.apply(start, handle, [request]))
      : Promise.reject(new Error("No domain start."));
  };
}

function baseIdRequest(
  flag: "-u" | "-g" | "-G",
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    executable: "/usr/bin/id",
    args: [flag],
    timeoutMilliseconds: 5_000,
    outputLimitBytes: 16_384,
    shutdownMilliseconds: 500,
    ...overrides,
  };
}

function baseTrueRequest(
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return {
    executable: "/usr/bin/true",
    args: [],
    timeoutMilliseconds: 5_000,
    outputLimitBytes: 16_384,
    shutdownMilliseconds: 500,
    ...overrides,
  };
}

async function expectRefused(
  route: Route,
  request: unknown,
): Promise<{
  readonly message: string;
  readonly error: unknown;
  readonly admitted: number;
}> {
  const admission: Admission = { admitted: 0, release: () => undefined };
  const caller = attachForRoute(route, admission);
  const pending = caller(request);
  if (admission.admitted > 0) admission.release();
  const outcome = await pending.then(
    () => ({ started: true as const, error: undefined }),
    (error: unknown) => ({ started: false as const, error }),
  );
  if (outcome.started)
    throw new Error(`Expected refusal on ${route}, but program started.`);
  const message =
    outcome.error instanceof Error
      ? outcome.error.message
      : String(outcome.error);
  return { message, error: outcome.error, admitted: admission.admitted };
}

async function startRoute(
  route: Route,
  request: unknown,
): Promise<{ readonly result: unknown; readonly admitted: number }> {
  const admission: Admission = { admitted: 0, release: () => undefined };
  const caller = attachForRoute(route, admission);
  const pending = caller(request);
  if (route === "domain") {
    expect(admission.admitted).toBe(1);
    admission.release();
  }
  return { result: await pending, admitted: admission.admitted };
}

function everyFileText(root: string): {
  readonly files: readonly string[];
  readonly content: string;
} {
  const files: string[] = [];
  const walk = (directory: string) => {
    if (!existsSync(directory)) return;
    for (const entry of readdirSync(directory, { withFileTypes: true })) {
      const target = join(directory, entry.name);
      if (entry.isDirectory()) walk(target);
      else if (entry.isFile()) files.push(target);
    }
  };
  walk(root);
  const content = files.map((file) => readFileSync(file, "utf8")).join("\n");
  return { files, content };
}

async function runPlantedProbe(
  route: Route,
  options: {
    readonly idFlag: "-u" | "-g" | "-G";
    readonly uidMode?: "omitted" | "undefined" | "number" | "raw";
    readonly uidValue?: string;
    readonly gidMode?: "omitted" | "undefined" | "number" | "raw";
    readonly gidValue?: string;
    readonly diagRoot?: string;
    readonly expectedCode?: number;
  },
): Promise<{
  readonly data: Record<string, unknown>;
  readonly causeCode: string;
  readonly stateDir: string;
  readonly diagRoot: string;
  readonly cleanupRun: () => Promise<void>;
}> {
  const argv: string[] = [route, "--id-flag", options.idFlag, "--json"];
  if (options.uidMode !== undefined) argv.push("--uid-mode", options.uidMode);
  if (options.uidValue !== undefined)
    argv.push("--uid-value", options.uidValue);
  if (options.gidMode !== undefined) argv.push("--gid-mode", options.gidMode);
  if (options.gidValue !== undefined)
    argv.push("--gid-value", options.gidValue);

  const snapshotDir = makeTempFolder();
  const snapshotFile = join(snapshotDir, "snapshot.json");
  argv.push("--snapshot-file", snapshotFile);

  const diagRoot = options.diagRoot ?? makeTempFolder();
  const observed = await exitWithin(
    await launch({
      argv,
      script: probeCli,
      env: { XDG_STATE_HOME: diagRoot },
    }),
    probeBound,
  );
  try {
    expect(observed.stderr.byteLength).toBe(0);
    expect(observed.code).toBe(options.expectedCode ?? 0);
    const result = resultOf(envelopeOf(observed.stdout));
    const rawData: unknown =
      result.data !== null
        ? result.data
        : existsSync(snapshotFile)
          ? JSON.parse(readFileSync(snapshotFile, "utf8"))
          : null;
    if (!record(rawData)) throw new Error("Probe returned no data.");
    const causeCode = result.causeCode;
    if (typeof causeCode !== "string")
      throw new Error("Probe returned no causeCode.");
    return {
      data: rawData,
      causeCode,
      stateDir: join(observed.dir, "state"),
      diagRoot,
      cleanupRun: () => cleanup(observed),
    };
  } catch (error) {
    await cleanup(observed);
    throw error;
  }
}

describe("a started program's uid and gid across all routes", () => {
  test(
    "typed ProgramRequest accepts optional uid and gid on inspect",
    async () => {
      const own = currentIds();
      if (own.uid === 0 || own.gid === 0)
        throw new Error("UNPROVED as root: requires non-root own uid/gid.");
      const noop = command({
        identity: "ug-typed.noop",
        route: ["noop"],
        summary: "No-op command for path boundary.",
        input: emptyInput,
        capabilities: {},
        run: (_input, context) =>
          Promise.resolve(
            context.result(
              {
                commandIdentity: "ug-typed.noop",
                causeCode: "SUCCESS_UNCHANGED",
              },
              { message: "ok", data: {}, effects: unchanged },
            ),
          ),
      });
      const probeContract = contractFor({
        cli: "ug-typed",
        commands: [noop],
        installedAddons: [],
      });
      const attached = programsAddon().attach({
        runId: "uid-gid-typed-run",
        commandIdentity: "rc.uid-gid-typed",
        summary: `Typed ProgramRequest check. ${callerProgramDisclosure}`,
        signal: new AbortController().signal,
        now: () => performance.now(),
      });
      attachedNow.push(attached);
      const request: ProgramRequest = {
        executable: probeContract.boundary.path("/usr/bin/id"),
        args: ["-u"],
        uid: own.uid,
        gid: own.gid,
        timeoutMilliseconds: 5_000,
        outputLimitBytes: 16_384,
        shutdownMilliseconds: 500,
      };
      const result = await attached.capability.inspect(request);
      if (result.kind !== "ran")
        throw new Error(`Program did not start: ${result.code}`);
      expect(result.exitCode).toBe(0);
      expect(result.stdout).toBe(`${String(own.uid)}\n`);
    },
    timeout,
  );

  for (const route of routes) {
    test(
      `${route}: omitted and undefined uid and gid preserve inherited identity`,
      async () => {
        const own = currentIds();
        for (const overrides of [
          {},
          { uid: undefined, gid: undefined },
        ] as const) {
          const uidRun = await startRoute(
            route,
            baseIdRequest("-u", overrides),
          );
          expect(Reflect.get(Object(uidRun.result), "exitCode")).toBe(0);
          expect(Reflect.get(Object(uidRun.result), "stdout")).toBe(
            `${String(own.uid)}\n`,
          );

          const gidRun = await startRoute(
            route,
            baseIdRequest("-g", overrides),
          );
          expect(Reflect.get(Object(gidRun.result), "exitCode")).toBe(0);
          expect(Reflect.get(Object(gidRun.result), "stdout")).toBe(
            `${String(own.gid)}\n`,
          );
        }
      },
      timeout,
    );

    test(
      `${route}: valid own uid and gid succeed via /usr/bin/id`,
      async () => {
        const own = currentIds();
        if (own.uid === 0 || own.gid === 0)
          throw new Error("UNPROVED as root: requires non-root own uid/gid.");
        for (const overrides of [
          { uid: own.uid, gid: own.gid },
          { uid: own.uid },
          { gid: own.gid },
        ] as const) {
          const uidRun = await startRoute(
            route,
            baseIdRequest("-u", overrides),
          );
          expect(Reflect.get(Object(uidRun.result), "exitCode")).toBe(0);
          expect(Reflect.get(Object(uidRun.result), "stdout")).toBe(
            `${String(own.uid)}\n`,
          );

          const gidRun = await startRoute(
            route,
            baseIdRequest("-g", overrides),
          );
          expect(Reflect.get(Object(gidRun.result), "exitCode")).toBe(0);
          expect(Reflect.get(Object(gidRun.result), "stdout")).toBe(
            `${String(own.gid)}\n`,
          );
        }
      },
      timeout,
    );

    test(
      `${route}: unprivileged lone uid rejects from start with EPERM`,
      async () => {
        const own = currentIds();
        if (own.uid === 0)
          throw new Error("UNPROVED as root: root is not denied uid change.");
        const run = await startRoute(
          route,
          baseIdRequest("-u", { uid: own.uid + 1 }),
        );
        expect(run.result).toMatchObject({
          kind: "not-started",
          code: "EPERM",
        });
        expect(run.admitted).toBe(route === "domain" ? 1 : 0);
      },
      timeout,
    );

    test(
      `${route}: unprivileged lone gid rejects from start with EPERM`,
      async () => {
        const own = currentIds();
        if (own.uid === 0)
          throw new Error("UNPROVED as root: root is not denied gid change.");
        const run = await startRoute(
          route,
          baseIdRequest("-g", { gid: own.gid + 1 }),
        );
        expect(run.result).toMatchObject({
          kind: "not-started",
          code: "EPERM",
        });
        expect(run.admitted).toBe(route === "domain" ? 1 : 0);
      },
      timeout,
    );
  }
});

const invalidPosixIdCases: readonly [string, unknown][] = [
  ["zero", 0],
  ["negative zero", -0],
  ["negative integer", -1],
  ["fractional number", 1.5],
  ["NaN", Number.NaN],
  ["Infinity", Number.POSITIVE_INFINITY],
  ["negative Infinity", Number.NEGATIVE_INFINITY],
  ["signed 32-bit overflow", 2_147_483_648],
  ["unsigned 32-bit max", 4_294_967_295],
  ["numeric string", "1000"],
  ["null", null],
  ["boolean", true],
  ["object", { value: 1000 }],
  ["bigint", 1000n],
];

describe("malformed uid and gid refusals before admission on every route", () => {
  for (const route of routes) {
    test(
      `${route}: refuses invalid uid synchronously before admission with fixed message and zero extra properties`,
      async () => {
        for (const [, value] of invalidPosixIdCases) {
          const outcome = await expectRefused(
            route,
            baseTrueRequest({ uid: value }),
          );
          expect(outcome.message).toBe(uidRefusal);
          expect(outcome.admitted).toBe(0);
          expect(errorSnapshot(outcome.error).extraProperties).toEqual([]);
          expect(
            outcome.error instanceof Error &&
              Object.hasOwn(outcome.error, "cause"),
          ).toBe(false);
        }
      },
      timeout,
    );

    test(
      `${route}: refuses invalid gid synchronously before admission with fixed message and zero extra properties`,
      async () => {
        for (const [, value] of invalidPosixIdCases) {
          const outcome = await expectRefused(
            route,
            baseTrueRequest({ gid: value }),
          );
          expect(outcome.message).toBe(gidRefusal);
          expect(outcome.admitted).toBe(0);
          expect(errorSnapshot(outcome.error).extraProperties).toEqual([]);
          expect(
            outcome.error instanceof Error &&
              Object.hasOwn(outcome.error, "cause"),
          ).toBe(false);
        }
      },
      timeout,
    );
  }
});

describe("read-once synchronous snapshot of uid and gid", () => {
  for (const route of routes) {
    test(
      `${route}: counting getters on uid and gid show exactly one synchronous read per field`,
      async () => {
        const own = currentIds();
        if (own.uid === 0 || own.gid === 0)
          throw new Error("UNPROVED as root: requires non-root own uid/gid.");
        let uidReads = 0;
        let gidReads = 0;
        const request = {
          executable: "/usr/bin/id",
          args: ["-u"],
          timeoutMilliseconds: 5_000,
          outputLimitBytes: 16_384,
          shutdownMilliseconds: 500,
          get uid() {
            uidReads += 1;
            return own.uid;
          },
          get gid() {
            gidReads += 1;
            return own.gid;
          },
        };
        const admission: Admission = { admitted: 0, release: () => undefined };
        const caller = attachForRoute(route, admission);
        const pending = caller(request);
        expect(uidReads).toBe(1);
        expect(gidReads).toBe(1);
        if (route === "domain") {
          expect(admission.admitted).toBe(1);
          admission.release();
        }
        const result = await pending;
        expect(Reflect.get(Object(result), "exitCode")).toBe(0);
        expect(Reflect.get(Object(result), "stdout")).toBe(
          `${String(own.uid)}\n`,
        );
        expect(uidReads).toBe(1);
        expect(gidReads).toBe(1);
      },
      timeout,
    );

    test(
      `${route}: mutating uid and gid on request after start changes nothing`,
      async () => {
        const own = currentIds();
        if (own.uid === 0 || own.gid === 0)
          throw new Error("UNPROVED as root: requires non-root own uid/gid.");
        const request: Record<string, unknown> = baseIdRequest("-u", {
          uid: own.uid,
          gid: own.gid,
        });
        const admission: Admission = { admitted: 0, release: () => undefined };
        const caller = attachForRoute(route, admission);
        const pending = caller(request);
        request.uid = 0;
        request.gid = own.gid + 1;
        if (route === "domain") {
          expect(admission.admitted).toBe(1);
          admission.release();
        }
        const result = await pending;
        expect(Reflect.get(Object(result), "exitCode")).toBe(0);
        expect(Reflect.get(Object(result), "stdout")).toBe(
          `${String(own.uid)}\n`,
        );
      },
      timeout,
    );
  }
});

describe("no uid or gid input leaks in diagnostics, state or errors", () => {
  test(
    "planted CLI refusal, success and diagnostics contain zero raw uid or gid tokens",
    async () => {
      const own = currentIds();
      if (own.uid === 0 || own.gid === 0)
        throw new Error("UNPROVED as root: requires non-root own uid/gid.");
      const secretUid = `UID_LEAK_${crypto.randomUUID().replace(/-/g, "")}`;
      const secretGid = `GID_LEAK_${crypto.randomUUID().replace(/-/g, "")}`;
      const diagRoot = makeTempFolder();

      const uidRefusalRun = await runPlantedProbe("domain", {
        idFlag: "-u",
        uidMode: "raw",
        uidValue: secretUid,
        diagRoot,
        expectedCode: 3,
      });
      try {
        expect(uidRefusalRun.data.refused).toBe(true);
        expect(uidRefusalRun.data.admitted).toBe(false);
        expect(uidRefusalRun.data.message).toBe(uidRefusal);
        expect(uidRefusalRun.data.extraProperties).toEqual([]);
        const stateScan = everyFileText(uidRefusalRun.stateDir);
        const diagScan = everyFileText(diagRoot);
        expect(stateScan.files.length).toBeGreaterThan(0);
        expect(diagScan.files.length).toBeGreaterThan(0);
        for (const text of [
          JSON.stringify(uidRefusalRun.data),
          stateScan.content,
          diagScan.content,
        ]) {
          expect(text).not.toContain(secretUid);
        }
      } finally {
        await uidRefusalRun.cleanupRun();
      }

      const gidRefusalRun = await runPlantedProbe("domain", {
        idFlag: "-g",
        gidMode: "raw",
        gidValue: secretGid,
        diagRoot,
        expectedCode: 3,
      });
      try {
        expect(gidRefusalRun.data.refused).toBe(true);
        expect(gidRefusalRun.data.admitted).toBe(false);
        expect(gidRefusalRun.data.message).toBe(gidRefusal);
        expect(gidRefusalRun.data.extraProperties).toEqual([]);
        const stateScan = everyFileText(gidRefusalRun.stateDir);
        const diagScan = everyFileText(diagRoot);
        for (const text of [
          JSON.stringify(gidRefusalRun.data),
          stateScan.content,
          diagScan.content,
        ]) {
          expect(text).not.toContain(secretGid);
        }
      } finally {
        await gidRefusalRun.cleanupRun();
      }

      const successRun = await runPlantedProbe("domain", {
        idFlag: "-u",
        uidMode: "number",
        uidValue: String(own.uid),
        gidMode: "number",
        gidValue: String(own.gid),
        diagRoot,
      });
      try {
        expect(successRun.data.refused).toBe(false);
        expect(successRun.data.exitCode).toBe(0);
        expect(successRun.data.stdout).toBe(`${String(own.uid)}\n`);
        expect(successRun.data.rawDetails).not.toContain(`"uid"`);
        expect(successRun.data.rawDetails).not.toContain(`"gid"`);
      } finally {
        await successRun.cleanupRun();
      }
    },
    timeout,
  );
});

const generatedSeed = 0x2900_2026;

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

type GeneratedId = {
  readonly value: unknown;
  readonly token: string | undefined;
  readonly valid: boolean;
};

function generateIdCase(
  rng: () => number,
  index: number,
  ownId: number,
): GeneratedId {
  const kind = index % 12;
  if (kind === 0) return { value: undefined, token: undefined, valid: true };
  if (kind === 1) return { value: ownId, token: undefined, valid: true };
  if (kind === 2) return { value: 0, token: undefined, valid: false };
  if (kind === 3) return { value: -0, token: undefined, valid: false };
  if (kind === 4)
    return {
      value: -Math.floor(rng() * 100_000) - 1,
      token: undefined,
      valid: false,
    };
  if (kind === 5)
    return {
      value: Math.floor(rng() * 1000) + 1 + 0.5,
      token: undefined,
      valid: false,
    };
  if (kind === 6) return { value: Number.NaN, token: undefined, valid: false };
  if (kind === 7)
    return { value: Number.POSITIVE_INFINITY, token: undefined, valid: false };
  if (kind === 8)
    return {
      value: 2_147_483_648 + Math.floor(rng() * 1_000_000),
      token: undefined,
      valid: false,
    };
  if (kind === 9)
    return { value: 4_294_967_295, token: undefined, valid: false };
  if (kind === 10) {
    const token = `TOK_${String(index)}_${Math.floor(rng() * 1_000_000)}`;
    return { value: token, token, valid: false };
  }
  return { value: null, token: undefined, valid: false };
}

describe(`generated uid and gid property checks (seed 0x${generatedSeed.toString(16)})`, () => {
  test(
    "all generated uid and gid combinations match specification rules on every route",
    async () => {
      const own = currentIds();
      if (own.uid === 0 || own.gid === 0)
        throw new Error("UNPROVED as root: requires non-root own uid/gid.");
      const rng = createRng(generatedSeed);
      const caseCount = 36;
      for (let index = 0; index < caseCount; index += 1) {
        const uidCase = generateIdCase(rng, index, own.uid);
        const gidCase = generateIdCase(rng, index + 5, own.gid);
        const expectedRefusal = !uidCase.valid
          ? uidRefusal
          : !gidCase.valid
            ? gidRefusal
            : undefined;
        const request = baseTrueRequest({
          timeoutMilliseconds: 2_000,
          ...(uidCase.value !== undefined ? { uid: uidCase.value } : {}),
          ...(gidCase.value !== undefined ? { gid: gidCase.value } : {}),
        });
        for (const route of routes) {
          if (expectedRefusal === undefined) {
            const started = await startRoute(route, request);
            expect(Reflect.get(Object(started.result), "exitCode")).toBe(0);
          } else {
            const refused = await expectRefused(route, request);
            expect(refused.message).toBe(expectedRefusal);
            expect(refused.admitted).toBe(0);
            const snapshot = errorSnapshot(refused.error);
            expect(snapshot.extraProperties).toEqual([]);
            for (const token of [uidCase.token, gidCase.token]) {
              if (token === undefined) continue;
              expect(refused.message).not.toContain(token);
              expect(snapshot.serializedError).not.toContain(token);
            }
          }
        }
      }
    },
    timeout,
  );
});
