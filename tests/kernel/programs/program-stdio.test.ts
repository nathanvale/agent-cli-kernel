import { existsSync, readFileSync, realpathSync } from "node:fs";
import { rm } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  callerProgramDisclosure,
  programDetails,
  programsAddon,
} from "../../../kernel/src/addons/programs/index.ts";
import type {
  ProgramExit,
  ProgramRequest,
  RunControl,
} from "../../../kernel/src/kernel/index.ts";
import { path } from "../../../kernel/src/kernel/validation/brands.ts";
import { signalGroupIfPresent } from "../../support/signal.ts";
import { testFolder } from "../../support/test-folder.ts";
import {
  goneWithin,
  processGroup,
  requireTools,
} from "../lifecycle/harness.ts";
import { until } from "../lifecycle/recording-host.ts";
import { errorSnapshot } from "./fixtures/error-snapshot.ts";

const timeout = 30_000;
const routes = ["inspect", "supplied", "domain"] as const;
type Route = (typeof routes)[number];

const stdioRefusal =
  'A program\'s stdio must be "buffered" or "inherit"; pass one of them or leave it out.';
const inheritInputRefusal =
  "A program with inherited stdio takes no input; drop the input or use buffered stdio.";
const inheritRunRefusal =
  'Only a raw passthrough command run as a process starts a program with inherited stdio; declare stdio: "raw-passthrough" on the command or use buffered stdio.';
const inheritOnceRefusal =
  "A raw passthrough run starts one program with inherited stdio; start any other program with buffered stdio.";

const folders: string[] = [];
const groups: number[] = [];
const attachedNow: { readonly killNow: () => void }[] = [];

beforeAll(() => {
  requireTools();
});

afterEach(async () => {
  for (const attached of attachedNow.splice(0)) attached.killNow();
  for (const group of groups.splice(0)) signalGroupIfPresent(group, "SIGKILL");
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});

function makeTempFolder(): string {
  const folder = testFolder("kernel-programs-stdio-");
  folders.push(folder);
  return folder;
}

type Admission = { admitted: number };
type Passthrough = "offered" | "claimed-already" | "absent";

function attach(passthrough: Passthrough, abort = new AbortController()) {
  const exits: ProgramExit[] = [];
  let claims = 0;
  const inheritStdio: RunControl["inheritStdio"] = () => {
    claims += 1;
    return passthrough === "offered" && claims === 1
      ? (exit) => exits.push(exit)
      : undefined;
  };
  const attached = programsAddon().attach({
    runId: "stdio-run",
    commandIdentity: "rc.stdio",
    summary: `Stdio test. ${callerProgramDisclosure}`,
    signal: abort.signal,
    now: () => performance.now(),
    ...(passthrough === "absent" ? {} : { inheritStdio }),
  });
  attachedNow.push(attached);
  return { attached, exits, abort, claims: () => claims };
}

function starter(
  route: Route,
  attached: ReturnType<typeof attach>["attached"],
  admission: Admission,
) {
  if (route !== "domain")
    return (request: unknown): Promise<unknown> =>
      Promise.resolve(
        Reflect.apply(attached.capability[route], attached.capability, [
          request,
        ]),
      );
  const effect = {
    runId: "stdio-run",
    effect: "e.stdio",
    admitStart: (
      _run: string,
      _effect: string,
      start: () => Promise<unknown>,
    ) => {
      admission.admitted += 1;
      return start();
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

function shell(
  script: string,
  overrides: Readonly<Record<string, unknown>> = {},
): Record<string, unknown> {
  return { ...inherited(script), stdio: undefined, ...overrides };
}

function inherited(
  script: string,
  timeoutMilliseconds = 10_000,
): ProgramRequest {
  return {
    executable: path("/bin/sh"),
    args: ["-c", script],
    stdio: "inherit",
    timeoutMilliseconds,
    outputLimitBytes: 16_384,
    shutdownMilliseconds: 300,
  };
}

async function refusal(
  route: Route,
  passthrough: Passthrough,
  request: unknown,
) {
  const admission: Admission = { admitted: 0 };
  const run = attach(passthrough);
  const outcome = await starter(
    route,
    run.attached,
    admission,
  )(request).then(
    () => ({ started: true as const, error: undefined }),
    (error: unknown) => ({ started: false as const, error }),
  );
  if (outcome.started)
    throw new Error(`Expected a refusal on ${route}, but the program started.`);
  return {
    message: outcome.error instanceof Error ? outcome.error.message : "",
    extraProperties: errorSnapshot(outcome.error).extraProperties,
    admitted: admission.admitted,
    claims: run.claims(),
  };
}

function field(value: unknown, key: string): unknown {
  return Reflect.get(Object(value), key);
}

async function started(
  route: Route,
  passthrough: Passthrough,
  request: unknown,
) {
  const admission: Admission = { admitted: 0 };
  const run = attach(passthrough);
  const result = await starter(route, run.attached, admission)(request);
  const details: unknown = Reflect.apply(programDetails, undefined, [result]);
  return { result, details, exits: run.exits };
}

describe("a program request's stdio is checked before any program or admission", () => {
  for (const route of routes) {
    test(
      `${route}: refuses each value that is not "buffered" or "inherit"`,
      async () => {
        for (const stdio of [
          "pipe",
          "ignore",
          "INHERIT",
          "inherit ",
          "",
          null,
          0,
          true,
          {},
          ["inherit"],
        ]) {
          const refused = await refusal(
            route,
            "offered",
            shell("exit 0", { stdio }),
          );
          expect(refused.message).toBe(stdioRefusal);
          expect(refused.extraProperties).toEqual([]);
          expect(refused.admitted).toBe(0);
          expect(refused.claims).toBe(0);
        }
      },
      timeout,
    );

    test(
      `${route}: refuses inherited stdio together with an input`,
      async () => {
        for (const input of [new Uint8Array([1, 2]), new Uint8Array(0)]) {
          const refused = await refusal(
            route,
            "offered",
            shell("exit 0", { stdio: "inherit", input }),
          );
          expect(refused.message).toBe(inheritInputRefusal);
          expect(refused.extraProperties).toEqual([]);
          expect(refused.admitted).toBe(0);
          expect(refused.claims).toBe(0);
        }
      },
      timeout,
    );

    test(
      `${route}: buffered stdio still takes an input`,
      async () => {
        const { result } = await started(
          route,
          "offered",
          shell("/bin/cat", {
            stdio: "buffered",
            input: new TextEncoder().encode("in"),
          }),
        );
        expect(field(result, "stdout")).toBe("in");
      },
      timeout,
    );

    test(
      `${route}: inherited stdio with an undefined input starts`,
      async () => {
        const { result } = await started(
          route,
          "offered",
          shell("exit 3", { stdio: "inherit", input: undefined }),
        );
        expect(field(result, "exitCode")).toBe(3);
      },
      timeout,
    );

    test(
      `${route}: refuses inherited stdio on a run that is not raw passthrough`,
      async () => {
        const folder = makeTempFolder();
        const mark = join(folder, "started");
        const refused = await refusal(
          route,
          "absent",
          shell(`: > '${mark}'`, { stdio: "inherit" }),
        );
        expect(refused.message).toBe(inheritRunRefusal);
        expect(refused.extraProperties).toEqual([]);
        expect(refused.admitted).toBe(0);
        expect(existsSync(mark)).toBe(false);
      },
      timeout,
    );

    test(
      `${route}: refuses a second program with inherited stdio and starts nothing`,
      async () => {
        const folder = makeTempFolder();
        const mark = join(folder, "started");
        const refused = await refusal(
          route,
          "claimed-already",
          shell(`: > '${mark}'`, { stdio: "inherit" }),
        );
        expect(refused.message).toBe(inheritOnceRefusal);
        expect(refused.extraProperties).toEqual([]);
        expect(refused.claims).toBe(1);
        expect(existsSync(mark)).toBe(false);
      },
      timeout,
    );

    test(
      `${route}: omitted, undefined and "buffered" stdio capture output and close stdin alike`,
      async () => {
        for (const overrides of [
          {},
          { stdio: undefined },
          { stdio: "buffered" },
        ]) {
          for (const passthrough of ["offered", "absent"] as const) {
            const run = await started(
              route,
              passthrough,
              shell("/bin/cat; echo out; echo err >&2; exit 4", overrides),
            );
            expect(run.result).toEqual({
              kind: "ran",
              stdout: "out\n",
              stderr: "err\n",
              exitCode: 4,
              terminationConfirmed: true,
              outputTruncated: false,
            });
            expect(run.exits).toEqual([]);
          }
        }
      },
      timeout,
    );

    test(
      `${route}: reads stdio once and ignores a later change`,
      async () => {
        let reads = 0;
        let stdio = "inherit";
        const request = {
          ...shell("exit 6"),
          get stdio() {
            reads += 1;
            return stdio;
          },
        };
        const admission: Admission = { admitted: 0 };
        const run = attach("offered");
        const pending = starter(route, run.attached, admission)(request);
        stdio = "pipe";
        expect(reads).toBe(1);
        expect(field(await pending, "exitCode")).toBe(6);
        expect(reads).toBe(1);
        expect(run.exits).toEqual([{ kind: "exited", code: 6 }]);
      },
      timeout,
    );
  }
});

describe("a program started with inherited stdio", () => {
  for (const route of routes) {
    test(
      `${route}: returns empty output, the exact exit code and reports the exit`,
      async () => {
        const run = await started(
          route,
          "offered",
          shell("exit 7", { stdio: "inherit" }),
        );
        expect(run.result).toEqual({
          kind: "ran",
          stdout: "",
          stderr: "",
          exitCode: 7,
          terminationConfirmed: true,
          outputTruncated: false,
        });
        expect(run.exits).toEqual([{ kind: "exited", code: 7 }]);
        expect(run.details).toMatchObject({
          timedOut: false,
          signal: null,
          stdoutTruncated: false,
          stderrTruncated: false,
          attempts: [],
          groupEmpty: true,
        });
      },
      timeout,
    );

    test(
      `${route}: a program killed by a signal returns a null exit code and reports the signal`,
      async () => {
        for (const signal of ["SIGTERM", "SIGKILL"] as const) {
          const run = await started(
            route,
            "offered",
            shell(`kill -${signal.slice(3)} $$`, { stdio: "inherit" }),
          );
          expect(field(run.result, "exitCode")).toBeNull();
          expect(field(run.details, "signal")).toBe(signal);
          expect(run.exits).toEqual([{ kind: "signalled", signal }]);
        }
      },
      timeout,
    );
  }

  test(
    "keeps the exact environment, working folder, uid and gid",
    async () => {
      const getuid = process.getuid;
      const getgid = process.getgid;
      if (getuid === undefined || getgid === undefined)
        throw new Error(`UNPROVED on ${process.platform}: no getuid/getgid.`);
      if (getuid() === 0)
        throw new Error("UNPROVED as root: requires a non-root uid and gid.");
      const folder = makeTempFolder();
      const report = join(folder, "report");
      const run = await started(
        "inspect",
        "offered",
        shell(
          'pwd -P > "$REPORT"; /usr/bin/id -u >> "$REPORT"; /usr/bin/id -g >> "$REPORT"; echo "mark=$MARK home=${HOME-unset}" >> "$REPORT"',
          {
            stdio: "inherit",
            environment: { REPORT: report, MARK: "kept" },
            workingFolder: folder,
            uid: getuid(),
            gid: getgid(),
          },
        ),
      );
      expect(field(run.result, "exitCode")).toBe(0);
      expect(readFileSync(report, "utf8").split("\n")).toEqual([
        realpathSync(folder),
        String(getuid()),
        String(getgid()),
        "mark=kept home=unset",
        "",
      ]);
    },
    timeout,
  );
});

const ignoringGroup = (ledger: string) =>
  `trap '' TERM; (trap '' TERM; exec /bin/sleep 60) & echo "leader $$" >> '${ledger}'; echo "member $!" >> '${ledger}'; wait`;

function ledgered(ledger: string, word: string): number | undefined {
  if (!existsSync(ledger)) return undefined;
  const line = readFileSync(ledger, "utf8")
    .split("\n")
    .find((entry) => entry.startsWith(`${word} `));
  const pid = Number(line?.split(" ")[1]);
  return Number.isSafeInteger(pid) && pid > 0 ? pid : undefined;
}

async function ownGroup(ledger: string) {
  if (!(await until(() => ledgered(ledger, "member") !== undefined, 10)))
    throw new Error("UNPROVED: the program never ledgered its group.");
  const leader = ledgered(ledger, "leader");
  const member = ledgered(ledger, "member");
  if (leader === undefined || member === undefined)
    throw new Error("UNPROVED: the program ledgered no pids.");
  groups.push(leader);
  return { leader, member };
}

describe("a SIGTERM-ignoring group started with inherited stdio", () => {
  test(
    "leads its own process group and is stopped by SIGTERM then SIGKILL at its timeout",
    async () => {
      const ledger = join(makeTempFolder(), "ledger");
      const run = attach("offered");
      const pending = run.attached.capability.inspect(
        inherited(ignoringGroup(ledger), 1_500),
      );
      const { leader, member } = await ownGroup(ledger);
      expect(processGroup(leader)).toBe(leader);
      expect(processGroup(member)).toBe(leader);
      const result = await pending;
      const details = programDetails(result);
      expect(result).toEqual({
        kind: "ran",
        stdout: "",
        stderr: "",
        exitCode: null,
        terminationConfirmed: true,
        outputTruncated: false,
      });
      expect(details?.pid).toBe(leader);
      expect(details?.timedOut).toBe(true);
      expect(details?.signal).toBe("SIGKILL");
      expect(details?.attempts.map((attempt) => attempt.signal)).toEqual([
        "SIGTERM",
        "SIGKILL",
      ]);
      expect(run.exits).toEqual([{ kind: "signalled", signal: "SIGKILL" }]);
      expect(await goneWithin(member, 2_000)).toBe(true);
    },
    timeout,
  );

  test(
    "is stopped by SIGTERM then SIGKILL when the run settles after an abort",
    async () => {
      const ledger = join(makeTempFolder(), "ledger");
      const run = attach("offered");
      const pending = run.attached.capability.inspect(
        inherited(ignoringGroup(ledger)),
      );
      const { leader, member } = await ownGroup(ledger);
      expect(processGroup(leader)).toBe(leader);
      run.abort.abort();
      expect(await run.attached.settle(300)).toBe(true);
      const result = await pending;
      if (result.kind !== "ran")
        throw new Error(`Program did not start: ${result.code}`);
      expect(result.exitCode).toBeNull();
      expect(result.terminationConfirmed).toBe(true);
      expect(
        programDetails(result)?.attempts.map((attempt) => attempt.signal),
      ).toEqual(["SIGTERM", "SIGKILL"]);
      expect(await goneWithin(leader, 2_000)).toBe(true);
      expect(await goneWithin(member, 2_000)).toBe(true);
    },
    timeout,
  );
});
