import { existsSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { chmod, mkdir, rm, symlink, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  callerProgramDisclosure,
  programDetails,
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
const probeCli = join(
  import.meta.dir,
  "fixtures/program-environment-folder-cli.ts",
);
const routes = ["inspect", "supplied", "domain"] as const;
type Route = (typeof routes)[number];

const environmentObjectRefusal =
  "A program's environment must be a plain object with own enumerable string data properties; pass a plain record of string values.";
const environmentEntryRefusal =
  "A program's environment keys must be non-empty strings without '=' or NUL, and values must be strings without NUL; pass valid string entries.";
const environmentEntryLimitRefusal =
  "A program's environment entry is at most 131071 UTF-8 bytes; shorten the entry.";
const environmentTotalLimitRefusal =
  "A program's environment is at most 524288 UTF-8 bytes in total; pass fewer or shorter entries.";
const workingFolderPathRefusal =
  "A program's working folder must be an absolute path string without NUL; pass an absolute folder path.";
const workingFolderAccessRefusal =
  "A program's working folder must be an existing folder with execute permission; pass an enterable folder path.";

const folders: string[] = [];
const lockedFolders: string[] = [];
const attachedNow: { readonly killNow: () => void }[] = [];

beforeAll(() => {
  requireTools();
  for (const tool of [
    "/usr/bin/env",
    "/bin/pwd",
    "/usr/bin/true",
    "/bin/sleep",
  ])
    if (!existsSync(tool))
      throw new Error(`UNPROVED on this host: missing ${tool}.`);
});

afterEach(async () => {
  for (const attached of attachedNow.splice(0)) attached.killNow();
  for (const locked of lockedFolders.splice(0))
    await chmod(locked, 0o700).catch(() => undefined);
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});

function makeTempFolder(): string {
  const folder = testFolder("kernel-programs-env-");
  folders.push(folder);
  return folder;
}

async function makeLockedFolder(): Promise<string> {
  const root = makeTempFolder();
  const locked = join(root, "locked");
  await mkdir(locked, { mode: 0o600 });
  await chmod(locked, 0o600);
  lockedFolders.push(locked);
  return locked;
}

type ProbeOutput = {
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number;
  readonly cliCwd: string;
  readonly workFolder: string;
};

async function runPlanted(
  route: Route,
  options: {
    readonly probe: "env" | "pwd";
    readonly envMode?:
      | "omitted"
      | "undefined"
      | "exact"
      | "null-proto"
      | "empty";
    readonly folderMode?: "omitted" | "undefined" | "path";
    readonly folderPath?: string;
  },
): Promise<ProbeOutput> {
  const argv: string[] = [route, "--probe", options.probe, "--json"];
  if (options.envMode !== undefined) argv.push("--env-mode", options.envMode);
  if (options.folderMode !== undefined)
    argv.push("--folder-mode", options.folderMode);
  if (options.folderPath !== undefined)
    argv.push("--folder-path", options.folderPath);

  const diagRoot = makeTempFolder();
  const observed = await exitWithin(
    await launch({
      argv,
      script: probeCli,
      env: { PLANTED: "1", XDG_STATE_HOME: diagRoot },
    }),
    probeBound,
  );
  try {
    expect(observed.stderr.byteLength).toBe(0);
    expect(observed.code).toBe(0);
    const result = resultOf(envelopeOf(observed.stdout));
    const data = result.data;
    if (!record(data)) throw new Error("Probe returned no data.");
    const stdout = data.stdout;
    const stderr = data.stderr;
    const exitCode = data.exitCode;
    const cliCwd = data.cliCwd;
    if (
      typeof stdout !== "string" ||
      typeof stderr !== "string" ||
      typeof exitCode !== "number" ||
      typeof cliCwd !== "string"
    )
      throw new Error("Malformed probe data.");
    return {
      stdout,
      stderr,
      exitCode,
      cliCwd: realpathSync(cliCwd),
      workFolder: realpathSync(join(observed.dir, "work")),
    };
  } finally {
    await cleanup(observed);
  }
}

function envLines(stdout: string): readonly string[] {
  return stdout === "" ? [] : stdout.replace(/\n$/, "").split("\n").sort();
}

describe("a started program's exact environment and working folder through a planted CLI", () => {
  for (const route of routes) {
    test(
      `${route}: exact environment prints only the named variables without PLANTED`,
      async () => {
        for (const envMode of ["exact", "null-proto"] as const) {
          const run = await runPlanted(route, { probe: "env", envMode });
          expect(run.exitCode).toBe(0);
          expect(run.stdout.endsWith("\n")).toBe(true);
          expect(envLines(run.stdout)).toEqual(["A=1", "B=", "C=x=y"]);
        }
      },
      timeout,
    );

    test(
      `${route}: empty environment starts the program with no variables`,
      async () => {
        const run = await runPlanted(route, {
          probe: "env",
          envMode: "empty",
        });
        expect(run.exitCode).toBe(0);
        expect(run.stdout).toBe("");
      },
      timeout,
    );

    test(
      `${route}: workingFolder runs the program in that folder and leaves cwd unchanged`,
      async () => {
        const beforeCwd = process.cwd();
        const target = makeTempFolder();
        const run = await runPlanted(route, {
          probe: "pwd",
          folderMode: "path",
          folderPath: target,
        });
        expect(run.exitCode).toBe(0);
        expect(run.stdout).toBe(`${realpathSync(target)}\n`);
        expect(run.cliCwd).toBe(run.workFolder);
        expect(process.cwd()).toBe(beforeCwd);
      },
      timeout,
    );

    test(
      `${route}: symlink workingFolder runs the program in its target folder`,
      async () => {
        const beforeCwd = process.cwd();
        const root = makeTempFolder();
        const target = join(root, "real-target");
        const link = join(root, "link-target");
        await mkdir(target);
        await symlink(target, link);
        const run = await runPlanted(route, {
          probe: "pwd",
          folderMode: "path",
          folderPath: link,
        });
        expect(run.exitCode).toBe(0);
        expect(run.stdout).toBe(`${realpathSync(target)}\n`);
        expect(run.cliCwd).toBe(run.workFolder);
        expect(process.cwd()).toBe(beforeCwd);
      },
      timeout,
    );

    test(
      `${route}: omitted fields and both undefined keep startup environment and CLI folder`,
      async () => {
        for (const mode of ["omitted", "undefined"] as const) {
          const envRun = await runPlanted(route, {
            probe: "env",
            envMode: mode,
            folderMode: mode,
          });
          expect(envRun.exitCode).toBe(0);
          expect(envLines(envRun.stdout)).toContain("PLANTED=1");

          const pwdRun = await runPlanted(route, {
            probe: "pwd",
            envMode: mode,
            folderMode: mode,
          });
          expect(pwdRun.exitCode).toBe(0);
          expect(pwdRun.stdout).toBe(`${pwdRun.workFolder}\n`);
        }
      },
      timeout,
    );

    test(
      `${route}: workingFolder alone still inherits the startup environment`,
      async () => {
        const target = makeTempFolder();
        const envRun = await runPlanted(route, {
          probe: "env",
          folderMode: "path",
          folderPath: target,
        });
        expect(envRun.exitCode).toBe(0);
        expect(envLines(envRun.stdout)).toContain("PLANTED=1");

        const pwdRun = await runPlanted(route, {
          probe: "pwd",
          folderMode: "path",
          folderPath: target,
        });
        expect(pwdRun.exitCode).toBe(0);
        expect(pwdRun.stdout).toBe(`${realpathSync(target)}\n`);
      },
      timeout,
    );

    test(
      `${route}: environment alone still starts in the CLI folder`,
      async () => {
        const pwdRun = await runPlanted(route, {
          probe: "pwd",
          envMode: "exact",
        });
        expect(pwdRun.exitCode).toBe(0);
        expect(pwdRun.stdout).toBe(`${pwdRun.workFolder}\n`);

        const envRun = await runPlanted(route, {
          probe: "env",
          envMode: "exact",
        });
        expect(envRun.exitCode).toBe(0);
        expect(envLines(envRun.stdout)).toEqual(["A=1", "B=", "C=x=y"]);
      },
      timeout,
    );
  }
});

describe("a started program's exact environment and working folder in-process", () => {
  function attach() {
    const attached = programsAddon().attach({
      runId: "env-folder-run",
      commandIdentity: "rc.env-folder",
      summary: `In-process test of program environment and folder. ${callerProgramDisclosure}`,
      signal: new AbortController().signal,
      now: () => performance.now(),
    });
    attachedNow.push(attached);
    return attached.capability;
  }

  const noop = command({
    identity: "pe-inprocess.noop",
    route: ["noop"],
    summary: "No-op command for path boundary.",
    input: emptyInput,
    capabilities: {},
    run: (_input, context) =>
      Promise.resolve(
        context.result(
          {
            commandIdentity: "pe-inprocess.noop",
            causeCode: "SUCCESS_UNCHANGED",
          },
          { message: "ok", data: {}, effects: unchanged },
        ),
      ),
  });

  const probeContract = contractFor({
    cli: "pe-inprocess",
    commands: [noop],
    installedAddons: [],
  });

  const baseBounds = {
    timeoutMilliseconds: 5_000,
    outputLimitBytes: 16_384,
    shutdownMilliseconds: 500,
  } as const;

  test(
    "in-process inspect applies exact environment and workingFolder",
    async () => {
      const target = makeTempFolder();
      const beforeCwd = process.cwd();
      const envRequest: ProgramRequest = {
        executable: probeContract.boundary.path("/usr/bin/env"),
        args: [],
        environment: { A: "1", B: "", C: "x=y" },
        ...baseBounds,
      };
      const envResult = await attach().inspect(envRequest);
      if (envResult.kind !== "ran")
        throw new Error(`Program did not start: ${envResult.code}`);
      expect(envResult.exitCode).toBe(0);
      expect(envLines(envResult.stdout)).toEqual(["A=1", "B=", "C=x=y"]);

      const pwdRequest: ProgramRequest = {
        executable: probeContract.boundary.path("/bin/pwd"),
        args: ["-P"],
        workingFolder: probeContract.boundary.path(target),
        ...baseBounds,
      };
      const pwdResult = await attach().inspect(pwdRequest);
      if (pwdResult.kind !== "ran")
        throw new Error(`Program did not start: ${pwdResult.code}`);
      expect(pwdResult.exitCode).toBe(0);
      expect(pwdResult.stdout).toBe(`${realpathSync(target)}\n`);
      expect(process.cwd()).toBe(beforeCwd);
    },
    timeout,
  );
});

type Admission = { admitted: number; release: () => void };

function attachForRoute(route: Route, admission: Admission) {
  const attached = programsAddon().attach({
    runId: "env-refusal-run",
    commandIdentity: "rc.env-refusal",
    summary: `Refusal test of program environment and folder. ${callerProgramDisclosure}`,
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
    runId: "env-refusal-run",
    effect: "e.env-refusal",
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

function ownExtraErrorData(error: unknown): string {
  return errorSnapshot(error).serializedError;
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

function multibyteTotalEnv(extraByte: boolean): Record<string, string> {
  const chunk = "✓".repeat(43_686);
  const entries: Record<string, string> = {};
  for (let index = 0; index < 4; index += 1) {
    const pad = index === 0 && extraByte ? "aab" : "aa";
    entries[`K${String(index)}`] = `${chunk}${pad}`;
  }
  return entries;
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

type LeakScanSurface = {
  readonly data?: Readonly<Record<string, unknown>>;
  readonly error?: unknown;
  readonly details?: unknown;
  readonly stateDir?: string;
  readonly diagRoot?: string;
};

function textOf(value: unknown): string {
  return typeof value === "string" ? value : JSON.stringify(value ?? null);
}

function expectNoEnvironmentLeak(
  surface: LeakScanSurface,
  secrets: readonly string[],
): void {
  const outputs: string[] = [];
  if (surface.data !== undefined) {
    outputs.push(
      textOf(surface.data.details),
      textOf(surface.data.rawDetails),
      textOf(surface.data.message),
      textOf(surface.data.serializedError),
      textOf(surface.data.extraProperties),
    );
  }
  if (surface.error !== undefined) {
    const snapshot = errorSnapshot(surface.error);
    outputs.push(
      snapshot.message,
      snapshot.serializedError,
      JSON.stringify(snapshot.extraProperties),
    );
  }
  if (surface.details !== undefined)
    outputs.push(JSON.stringify(surface.details));
  if (surface.stateDir !== undefined) {
    const stateScan = everyFileText(surface.stateDir);
    expect(stateScan.files.length).toBeGreaterThan(0);
    outputs.push(stateScan.content);
  }
  if (surface.diagRoot !== undefined) {
    const diagScan = everyFileText(surface.diagRoot);
    expect(diagScan.files.length).toBeGreaterThan(0);
    outputs.push(diagScan.content);
  }
  for (const text of outputs) {
    for (const secret of secrets) expect(text).not.toContain(secret);
  }
}

async function runPlantedProbe(
  route: Route,
  options: {
    readonly probe: "env" | "pwd" | "true" | "sleep";
    readonly envMode?:
      | "omitted"
      | "undefined"
      | "exact"
      | "null-proto"
      | "empty"
      | "bad-key"
      | "getter"
      | "over-entry"
      | "secret"
      | "mutate-after";
    readonly folderMode?:
      | "omitted"
      | "undefined"
      | "path"
      | "relative"
      | "nul"
      | "vanish";
    readonly folderPath?: string;
    readonly secretKey?: string;
    readonly secretValue?: string;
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
  const argv: string[] = [route, "--probe", options.probe, "--json"];
  if (options.envMode !== undefined) argv.push("--env-mode", options.envMode);
  if (options.folderMode !== undefined)
    argv.push("--folder-mode", options.folderMode);
  if (options.folderPath !== undefined)
    argv.push("--folder-path", options.folderPath);
  if (options.secretKey !== undefined)
    argv.push("--secret-key", options.secretKey);
  if (options.secretValue !== undefined)
    argv.push("--secret-value", options.secretValue);

  const snapshotDir = makeTempFolder();
  const snapshotFile = join(snapshotDir, "snapshot.json");
  argv.push("--snapshot-file", snapshotFile);

  const diagRoot = options.diagRoot ?? makeTempFolder();
  const observed = await exitWithin(
    await launch({
      argv,
      script: probeCli,
      env: { PLANTED: "1", XDG_STATE_HOME: diagRoot },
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

describe("malformed environment and workingFolder refusals and bounds on every route", () => {
  for (const route of routes) {
    test(
      `${route}: refuses non-string, relative, missing, file, NUL and mode 0600 workingFolder before start or admission`,
      async () => {
        const root = makeTempFolder();
        const file = join(root, "not-a-folder");
        await writeFile(file, "content");
        const locked = await makeLockedFolder();

        const cases: readonly [unknown, string][] = [
          [42, workingFolderPathRefusal],
          ["relative/folder", workingFolderPathRefusal],
          [`${root}\0bad`, workingFolderPathRefusal],
          [join(root, "missing-folder"), workingFolderAccessRefusal],
          [file, workingFolderAccessRefusal],
          [locked, workingFolderAccessRefusal],
        ];
        for (const [workingFolder, expected] of cases) {
          const outcome = await expectRefused(
            route,
            baseTrueRequest({ workingFolder }),
          );
          expect(outcome.message).toBe(expected);
          expect(outcome.admitted).toBe(0);
          expect(outcome.message).not.toContain(root);
        }
      },
      timeout,
    );

    test(
      `${route}: refuses non-plain, inherited, getter, setter, non-enumerable and symbol-keyed environments`,
      async () => {
        const inherited: unknown = Object.create({ INHERITED_KEY: "1" });
        const withGetter = {
          get SECRET_GETTER() {
            return "1";
          },
        };
        const withSetter = {
          set SECRET_SETTER(_value: string) {
            return;
          },
        };
        const withNonEnum = Object.defineProperty({}, "HIDDEN_KEY", {
          value: "1",
          enumerable: false,
        });
        const withSymbol = { [Symbol("sym")]: "1" };

        const cases: readonly unknown[] = [
          null,
          ["A=1"],
          "A=1",
          99,
          inherited,
          withGetter,
          withSetter,
          withNonEnum,
          withSymbol,
        ];
        for (const environment of cases) {
          const outcome = await expectRefused(
            route,
            baseTrueRequest({ environment }),
          );
          expect(outcome.message).toBe(environmentObjectRefusal);
          expect(outcome.admitted).toBe(0);
        }
      },
      timeout,
    );

    test(
      `${route}: refuses revoked Proxy and throwing Proxy traps with fixed message, zero admissions and no secret leak`,
      async () => {
        const secretKey = `PROXY_K_${crypto.randomUUID().replace(/-/g, "")}`;
        const secretValue = `PROXY_V_${crypto.randomUUID().replace(/-/g, "")}`;
        const secrets = [secretKey, secretValue];
        const revoked = Proxy.revocable({ [secretKey]: secretValue }, {});
        revoked.revoke();
        const throwingGetProto = new Proxy(
          {},
          {
            getPrototypeOf() {
              throw new Error(`leak ${secretKey}=${secretValue}`);
            },
          },
        );
        const throwingOwnKeys = new Proxy(
          {},
          {
            ownKeys() {
              throw new Error(`leak ${secretKey}=${secretValue}`);
            },
          },
        );
        const throwingDescriptor = new Proxy(
          { A: "1" },
          {
            getOwnPropertyDescriptor() {
              throw new Error(`leak ${secretKey}=${secretValue}`);
            },
          },
        );
        const cases: readonly unknown[] = [
          revoked.proxy,
          throwingGetProto,
          throwingOwnKeys,
          throwingDescriptor,
        ];
        for (const environment of cases) {
          const outcome = await expectRefused(
            route,
            baseTrueRequest({ environment }),
          );
          expect(outcome.message).toBe(environmentObjectRefusal);
          expect(outcome.admitted).toBe(0);
          expect(
            outcome.error instanceof Error &&
              Object.hasOwn(outcome.error, "cause"),
          ).toBe(false);
          expectNoEnvironmentLeak({ error: outcome.error }, secrets);
        }
      },
      timeout,
    );

    test(
      `${route}: refuses empty key, key with '=', NUL in key or value, and non-string value`,
      async () => {
        const cases: readonly Record<string, unknown>[] = [
          { "": "1" },
          { "BAD=KEY": "1" },
          { "BAD\0KEY": "1" },
          { GOOD_KEY: "bad\0val" },
          { GOOD_KEY: 123 },
        ];
        for (const environment of cases) {
          const outcome = await expectRefused(
            route,
            baseTrueRequest({ environment }),
          );
          expect(outcome.message).toBe(environmentEntryRefusal);
          expect(outcome.admitted).toBe(0);
          expect(outcome.message).not.toContain("BAD");
          expect(outcome.message).not.toContain("GOOD_KEY");
        }
      },
      timeout,
    );

    test(
      `${route}: enforces 131071-byte entry bound and 524288-byte UTF-8 total bound`,
      async () => {
        const overEntry = await expectRefused(
          route,
          baseTrueRequest({ environment: { A: "v".repeat(131_070) } }),
        );
        expect(overEntry.message).toBe(environmentEntryLimitRefusal);
        expect(overEntry.admitted).toBe(0);

        const overTotal = await expectRefused(
          route,
          baseTrueRequest({ environment: multibyteTotalEnv(true) }),
        );
        expect(overTotal.message).toBe(environmentTotalLimitRefusal);
        expect(overTotal.admitted).toBe(0);

        const atEntry = await startRoute(
          route,
          baseTrueRequest({ environment: { A: "v".repeat(131_069) } }),
        );
        expect(Reflect.get(Object(atEntry.result), "exitCode")).toBe(0);

        const atTotal = await startRoute(
          route,
          baseTrueRequest({ environment: multibyteTotalEnv(false) }),
        );
        expect(Reflect.get(Object(atTotal.result), "exitCode")).toBe(0);
      },
      timeout,
    );

    test(
      `${route}: planted CLI refuses malformed key, getter, over-entry and relative folder with fixed messages`,
      async () => {
        const secretKey = `CLI_KEY_${crypto.randomUUID().replace(/-/g, "")}`;
        const secretValue = `CLI_VAL_${crypto.randomUUID().replace(/-/g, "")}`;
        const cases: readonly [
          {
            readonly envMode?: "bad-key" | "getter" | "over-entry";
            readonly folderMode?: "relative";
          },
          string,
        ][] = [
          [{ envMode: "bad-key" }, environmentEntryRefusal],
          [{ envMode: "getter" }, environmentObjectRefusal],
          [{ envMode: "over-entry" }, environmentEntryLimitRefusal],
          [{ folderMode: "relative" }, workingFolderPathRefusal],
        ];
        for (const [opts, expected] of cases) {
          const run = await runPlantedProbe(route, {
            probe: "true",
            ...opts,
            secretKey,
            secretValue,
            expectedCode: route === "domain" ? 3 : 0,
          });
          try {
            expect(run.data.refused).toBe(true);
            expect(run.data.message).toBe(expected);
            expect(run.data.extraProperties).toEqual([]);
            if (route === "domain") {
              expect(run.causeCode).not.toBe("SUCCESS_COMPLETED");
              expect(run.data.admitted).toBe(false);
            }
            expect(String(run.data.message)).not.toContain(secretKey);
            expect(String(run.data.message)).not.toContain(secretValue);
            expect(String(run.data.serializedError)).not.toContain(secretKey);
            expect(String(run.data.serializedError)).not.toContain(secretValue);
          } finally {
            await run.cleanupRun();
          }
        }
      },
      timeout,
    );
  }
});

describe("read-once synchronous copy of environment and workingFolder", () => {
  test(
    "domain: changing environment object or replacing request fields while admission is held changes nothing the program sees",
    async () => {
      const folderA = makeTempFolder();
      const folderB = makeTempFolder();
      const env: Record<string, string> = { A: "1" };
      const envRequest: Record<string, unknown> = {
        executable: "/usr/bin/env",
        args: [],
        environment: env,
        workingFolder: folderA,
        timeoutMilliseconds: 5_000,
        outputLimitBytes: 16_384,
        shutdownMilliseconds: 500,
      };
      const admissionEnv: Admission = { admitted: 0, release: () => undefined };
      const pendingEnv = attachForRoute("domain", admissionEnv)(envRequest);
      expect(admissionEnv.admitted).toBe(1);
      env.A = "mutated";
      envRequest.environment = { A: "replaced" };
      envRequest.workingFolder = folderB;
      admissionEnv.release();
      const envResult = await pendingEnv;
      expect(
        envLines(String(Reflect.get(Object(envResult), "stdout"))),
      ).toEqual(["A=1"]);

      const pwdRequest: Record<string, unknown> = {
        executable: "/bin/pwd",
        args: ["-P"],
        workingFolder: folderA,
        timeoutMilliseconds: 5_000,
        outputLimitBytes: 16_384,
        shutdownMilliseconds: 500,
      };
      const admissionPwd: Admission = { admitted: 0, release: () => undefined };
      const pendingPwd = attachForRoute("domain", admissionPwd)(pwdRequest);
      expect(admissionPwd.admitted).toBe(1);
      pwdRequest.workingFolder = folderB;
      admissionPwd.release();
      const pwdResult = await pendingPwd;
      expect(Reflect.get(Object(pwdResult), "stdout")).toBe(
        `${realpathSync(folderA)}\n`,
      );
    },
    timeout,
  );

  for (const route of ["inspect", "supplied"] as const) {
    test(
      `${route}: mutating environment right after start returns changes nothing the program sees`,
      async () => {
        const folder = makeTempFolder();
        const env: Record<string, string> = { A: "1" };
        const admission: Admission = { admitted: 0, release: () => undefined };
        const pending = attachForRoute(
          route,
          admission,
        )({
          executable: "/usr/bin/env",
          args: [],
          environment: env,
          workingFolder: folder,
          timeoutMilliseconds: 5_000,
          outputLimitBytes: 16_384,
          shutdownMilliseconds: 500,
        });
        env.A = "mutated";
        const result = await pending;
        expect(envLines(String(Reflect.get(Object(result), "stdout")))).toEqual(
          ["A=1"],
        );

        const planted = await runPlantedProbe(route, {
          probe: "env",
          envMode: "mutate-after",
          folderMode: "path",
          folderPath: folder,
        });
        try {
          expect(planted.data.refused).toBe(false);
          expect(envLines(String(planted.data.stdout))).toEqual(["A=1"]);
        } finally {
          await planted.cleanupRun();
        }
      },
      timeout,
    );
  }

  for (const route of routes) {
    test(
      `${route}: counting getters on request show exactly one read per field`,
      async () => {
        const folder = makeTempFolder();
        let envReads = 0;
        let folderReads = 0;
        const request = {
          executable: "/usr/bin/true",
          args: [],
          timeoutMilliseconds: 5_000,
          outputLimitBytes: 16_384,
          shutdownMilliseconds: 500,
          get environment() {
            envReads += 1;
            return { A: "1" };
          },
          get workingFolder() {
            folderReads += 1;
            return folder;
          },
        };
        const { result } = await startRoute(route, request);
        expect(Reflect.get(Object(result), "exitCode")).toBe(0);
        expect(envReads).toBe(1);
        expect(folderReads).toBe(1);
      },
      timeout,
    );
  }
});

describe("no environment key or value leaks on success, refusal, spawn failure or timeout", () => {
  test(
    "diagnostics, state journal, refusal errors and programDetails contain neither key nor value",
    async () => {
      const secretKey = `LEAK_K_${crypto.randomUUID().replace(/-/g, "")}`;
      const secretValue = `LEAK_V_${crypto.randomUUID().replace(/-/g, "")}`;
      const secrets = [secretKey, secretValue];
      const diagRoot = makeTempFolder();

      const successRun = await runPlantedProbe("domain", {
        probe: "true",
        envMode: "secret",
        secretKey,
        secretValue,
        diagRoot,
      });
      try {
        expect(successRun.data.refused).toBe(false);
        expect(successRun.data.exitCode).toBe(0);
        expectNoEnvironmentLeak(
          { data: successRun.data, stateDir: successRun.stateDir, diagRoot },
          secrets,
        );
      } finally {
        await successRun.cleanupRun();
      }

      const refusalRun = await runPlantedProbe("domain", {
        probe: "true",
        envMode: "bad-key",
        secretKey,
        secretValue,
        diagRoot,
        expectedCode: 3,
      });
      try {
        expect(refusalRun.causeCode).not.toBe("SUCCESS_COMPLETED");
        expect(refusalRun.data.refused).toBe(true);
        expect(refusalRun.data.admitted).toBe(false);
        expect(refusalRun.data.message).toBe(environmentEntryRefusal);
        expect(refusalRun.data.extraProperties).toEqual([]);
        expectNoEnvironmentLeak(
          { data: refusalRun.data, stateDir: refusalRun.stateDir, diagRoot },
          secrets,
        );
      } finally {
        await refusalRun.cleanupRun();
      }

      const timeoutRun = await runPlantedProbe("domain", {
        probe: "sleep",
        envMode: "secret",
        secretKey,
        secretValue,
        diagRoot,
      });
      try {
        expect(timeoutRun.data.refused).toBe(false);
        const detailsObj = timeoutRun.data.details;
        expect(record(detailsObj)).toBe(true);
        if (record(detailsObj)) expect(detailsObj.timedOut).toBe(true);
        expectNoEnvironmentLeak(
          { data: timeoutRun.data, stateDir: timeoutRun.stateDir, diagRoot },
          secrets,
        );
      } finally {
        await timeoutRun.cleanupRun();
      }

      const vanished = makeTempFolder();
      const vanishRun = await runPlantedProbe("domain", {
        probe: "true",
        envMode: "secret",
        folderMode: "vanish",
        folderPath: vanished,
        secretKey,
        secretValue,
        diagRoot,
        expectedCode: 3,
      });
      try {
        expect(vanishRun.causeCode).not.toBe("SUCCESS_COMPLETED");
        expect(vanishRun.data.refused).toBe(true);
        expect(vanishRun.data.admitted).toBe(true);
        expect(vanishRun.data.folderExistedAtSpawn).toBe(false);
        expect(existsSync(vanished)).toBe(false);
        expect(vanishRun.data.message).not.toBe(workingFolderAccessRefusal);
        expect(vanishRun.data.message).not.toBe(workingFolderPathRefusal);
        expectNoEnvironmentLeak(
          { data: vanishRun.data, stateDir: vanishRun.stateDir, diagRoot },
          secrets,
        );
      } finally {
        await vanishRun.cleanupRun();
      }

      const heldVanishFolder = makeTempFolder();
      const heldVanishAdmission: Admission = {
        admitted: 0,
        release: () => undefined,
      };
      const pendingVanish = attachForRoute(
        "domain",
        heldVanishAdmission,
      )(
        baseTrueRequest({
          environment: { [secretKey]: secretValue },
          workingFolder: heldVanishFolder,
        }),
      );
      expect(heldVanishAdmission.admitted).toBe(1);
      await rm(heldVanishFolder, { recursive: true, force: true });
      expect(existsSync(heldVanishFolder)).toBe(false);
      heldVanishAdmission.release();
      const heldVanishOutcome = await pendingVanish.then(
        () => ({ started: true as const, error: undefined }),
        (error: unknown) => ({ started: false as const, error }),
      );
      expect(heldVanishOutcome.started).toBe(false);
      const heldVanishMessage =
        heldVanishOutcome.error instanceof Error
          ? heldVanishOutcome.error.message
          : String(heldVanishOutcome.error);
      expect(heldVanishMessage).not.toBe(workingFolderAccessRefusal);
      expect(heldVanishMessage).not.toBe(workingFolderPathRefusal);
      expectNoEnvironmentLeak({ error: heldVanishOutcome.error }, secrets);

      const inProcessRefusal = await expectRefused(
        "inspect",
        baseTrueRequest({
          environment: {
            [secretKey]: secretValue,
            [`${secretKey}=`]: secretValue,
          },
        }),
      );
      expect(inProcessRefusal.message).toBe(environmentEntryRefusal);
      expectNoEnvironmentLeak({ error: inProcessRefusal.error }, secrets);

      const inProcessTimeout = await startRoute("inspect", {
        executable: "/bin/sleep",
        args: ["5"],
        environment: { [secretKey]: secretValue },
        timeoutMilliseconds: 50,
        outputLimitBytes: 16_384,
        shutdownMilliseconds: 500,
      });
      const resultObj = inProcessTimeout.result;
      const details: unknown =
        typeof resultObj === "object" && resultObj !== null
          ? Reflect.apply(programDetails, undefined, [resultObj])
          : undefined;
      expect(record(details)).toBe(true);
      if (record(details)) expect(details.timedOut).toBe(true);
      expectNoEnvironmentLeak({ details }, secrets);
    },
    timeout,
  );

  test("errorSnapshot captures an own __proto__ property on an error as data", () => {
    const secretKey = `PROTO_K_${crypto.randomUUID().replace(/-/g, "")}`;
    const secretValue = `PROTO_V_${crypto.randomUUID().replace(/-/g, "")}`;
    const error = new Error("fixed refusal");
    Object.defineProperty(error, "__proto__", {
      value: { [secretKey]: secretValue },
      enumerable: true,
      configurable: true,
    });
    const snapshot = errorSnapshot(error);
    expect(snapshot.extraProperties).toContain("__proto__");
    expect(snapshot.serializedError).toContain(secretKey);
    expect(snapshot.serializedError).toContain(secretValue);
  });
});

const generatedSeed = 0x2350_2026;

function createRng(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    return (state >>> 0) / 0x1_0000_0000;
  };
}

function pick<T>(rng: () => number, items: readonly T[]): T {
  const index = Math.floor(rng() * items.length);
  const chosen = items[index];
  if (chosen === undefined) throw new Error("Empty pick list.");
  return chosen;
}

type GeneratedEnv = {
  readonly value: unknown;
  readonly tokens: readonly string[];
  readonly refusal: string | undefined;
};

type GeneratedFolder = {
  readonly value: unknown;
  readonly refusal: string | undefined;
};

function generateEnvCase(rng: () => number, index: number): GeneratedEnv {
  const tag = `G${String(index)}_${Math.floor(rng() * 1_000_000)}`;
  const kind = index % 15;
  if (kind === 0) return { value: undefined, tokens: [], refusal: undefined };
  if (kind === 1) return { value: {}, tokens: [], refusal: undefined };
  if (kind === 2) {
    const key = `K_${tag}_${pick(rng, ["A", "✓", "é", "🔥"])}`;
    const val = `V_${tag}_${pick(rng, ["", "x=y", "✓🔥", "plain"])}`;
    return {
      value: { [key]: val },
      tokens: [key, val],
      refusal: undefined,
    };
  }
  if (kind === 3) {
    const obj: Record<string, string> = {};
    Object.setPrototypeOf(obj, null);
    const key = `NP_${tag}`;
    const val = `NV_${tag}=z`;
    obj[key] = val;
    return { value: obj, tokens: [key, val], refusal: undefined };
  }
  if (kind === 4)
    return {
      value: pick(rng, [null, ["A=1"], "A=1", 7]),
      tokens: [],
      refusal: environmentObjectRefusal,
    };
  if (kind === 5)
    return {
      value: Object.create({ [`INH_${tag}`]: `VAL_${tag}` }),
      tokens: [`INH_${tag}`, `VAL_${tag}`],
      refusal: environmentObjectRefusal,
    };
  if (kind === 6)
    return {
      value: {
        get [`GET_${tag}`]() {
          return `VAL_${tag}`;
        },
      },
      tokens: [`GET_${tag}`, `VAL_${tag}`],
      refusal: environmentObjectRefusal,
    };
  if (kind === 7)
    return {
      value: Object.defineProperty({}, `NONENUM_${tag}`, {
        value: `VAL_${tag}`,
        enumerable: false,
      }),
      tokens: [`NONENUM_${tag}`, `VAL_${tag}`],
      refusal: environmentObjectRefusal,
    };
  if (kind === 8)
    return {
      value: { [Symbol(`SYM_${tag}`)]: `VAL_${tag}` },
      tokens: [`SYM_${tag}`, `VAL_${tag}`],
      refusal: environmentObjectRefusal,
    };
  if (kind === 9)
    return {
      value: { "": `VAL_${tag}` },
      tokens: [`VAL_${tag}`],
      refusal: environmentEntryRefusal,
    };
  if (kind === 10)
    return {
      value: { [`EQ_${tag}=X`]: `VAL_${tag}` },
      tokens: [`EQ_${tag}=X`, `VAL_${tag}`],
      refusal: environmentEntryRefusal,
    };
  if (kind === 11)
    return {
      value: { [`NUL_${tag}\0`]: `VAL_${tag}` },
      tokens: [`NUL_${tag}`, `VAL_${tag}`],
      refusal: environmentEntryRefusal,
    };
  if (kind === 12)
    return {
      value: { [`KEY_${tag}`]: `VAL_${tag}\0` },
      tokens: [`KEY_${tag}`, `VAL_${tag}`],
      refusal: environmentEntryRefusal,
    };
  if (kind === 13)
    return {
      value: { A: "v".repeat(131_070) },
      tokens: [],
      refusal: environmentEntryLimitRefusal,
    };
  return {
    value: multibyteTotalEnv(true),
    tokens: [],
    refusal: environmentTotalLimitRefusal,
  };
}

function generateFolderCase(
  index: number,
  fixtures: {
    readonly validDir: string;
    readonly linkDir: string;
    readonly missingDir: string;
    readonly file: string;
    readonly lockedDir: string;
  },
): GeneratedFolder {
  const kind = index % 9;
  if (kind === 0) return { value: undefined, refusal: undefined };
  if (kind === 1) return { value: fixtures.validDir, refusal: undefined };
  if (kind === 2) return { value: fixtures.linkDir, refusal: undefined };
  if (kind === 3)
    return { value: "rel/path", refusal: workingFolderPathRefusal };
  if (kind === 4)
    return {
      value: `${fixtures.validDir}\0x`,
      refusal: workingFolderPathRefusal,
    };
  if (kind === 5) return { value: 123, refusal: workingFolderPathRefusal };
  if (kind === 6)
    return { value: fixtures.missingDir, refusal: workingFolderAccessRefusal };
  if (kind === 7)
    return { value: fixtures.file, refusal: workingFolderAccessRefusal };
  return { value: fixtures.lockedDir, refusal: workingFolderAccessRefusal };
}

describe(`generated environment and workingFolder property checks (seed 0x${generatedSeed.toString(16)})`, () => {
  test("all generated valid and invalid shapes match the specification rules on every route", async () => {
    const root = makeTempFolder();
    const validDir = join(root, "valid");
    const linkDir = join(root, "link");
    const file = join(root, "regular-file");
    await mkdir(validDir);
    await symlink(validDir, linkDir);
    await writeFile(file, "data");
    const lockedDir = await makeLockedFolder();
    const fixtures = {
      validDir,
      linkDir,
      missingDir: join(root, "absent"),
      file,
      lockedDir,
    };
    const rng = createRng(generatedSeed);
    const caseCount = 45;
    for (let index = 0; index < caseCount; index += 1) {
      const envCase = generateEnvCase(rng, index);
      const folderCase = generateFolderCase(index, fixtures);
      const expectedRefusal = folderCase.refusal ?? envCase.refusal;
      const request = baseTrueRequest({
        timeoutMilliseconds: 2_000,
        ...(envCase.value !== undefined ? { environment: envCase.value } : {}),
        ...(folderCase.value !== undefined
          ? { workingFolder: folderCase.value }
          : {}),
      });
      for (const route of routes) {
        if (expectedRefusal === undefined) {
          const started = await startRoute(route, request);
          expect(Reflect.get(Object(started.result), "exitCode")).toBe(0);
        } else {
          const refused = await expectRefused(route, request);
          expect(refused.message).toBe(expectedRefusal);
          expect(refused.admitted).toBe(0);
          const extra = ownExtraErrorData(refused.error);
          for (const token of envCase.tokens) {
            if (token.length < 4) continue;
            expect(refused.message).not.toContain(token);
            expect(extra).not.toContain(token);
          }
        }
      }
    }
  }, 120_000);
});
