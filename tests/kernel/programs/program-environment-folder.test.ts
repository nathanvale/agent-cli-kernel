import { existsSync, realpathSync } from "node:fs";
import { mkdir, rm, symlink } from "node:fs/promises";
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

const probeBound = 10_000;
const timeout = 50_000;
const probeCli = join(
  import.meta.dir,
  "fixtures/program-environment-folder-cli.ts",
);
const routes = ["inspect", "supplied", "domain"] as const;
type Route = (typeof routes)[number];

const folders: string[] = [];
const attachedNow: { readonly killNow: () => void }[] = [];

beforeAll(() => {
  requireTools();
  for (const tool of ["/usr/bin/env", "/bin/pwd"])
    if (!existsSync(tool))
      throw new Error(`UNPROVED on this host: missing ${tool}.`);
});

afterEach(async () => {
  for (const attached of attachedNow.splice(0)) attached.killNow();
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});

function makeTempFolder(): string {
  const folder = testFolder("kernel-programs-env-");
  folders.push(folder);
  return folder;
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

  const observed = await exitWithin(
    await launch({
      argv,
      script: probeCli,
      env: { PLANTED: "1" },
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
      expect(envResult.exitCode).toBe(0);
      expect(envLines(envResult.stdout)).toEqual(["A=1", "B=", "C=x=y"]);

      const pwdRequest: ProgramRequest = {
        executable: probeContract.boundary.path("/bin/pwd"),
        args: ["-P"],
        workingFolder: probeContract.boundary.path(target),
        ...baseBounds,
      };
      const pwdResult = await attach().inspect(pwdRequest);
      expect(pwdResult.exitCode).toBe(0);
      expect(pwdResult.stdout).toBe(`${realpathSync(target)}\n`);
      expect(process.cwd()).toBe(beforeCwd);
    },
    timeout,
  );
});
