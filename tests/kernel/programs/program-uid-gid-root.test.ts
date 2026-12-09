import { existsSync } from "node:fs";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import {
  callerProgramDisclosure,
  programsAddon,
} from "../../../kernel/src/addons/programs/index.ts";
import { errorCode } from "../../../kernel/src/shared/error-code.ts";
import { requireTools } from "../lifecycle/harness.ts";

const timeout = 30_000;
const routes = ["inspect", "supplied", "domain"] as const;
type Route = (typeof routes)[number];
const targetUid = 1000;
const targetGid = 1000;

const attachedNow: { readonly killNow: () => void }[] = [];

beforeAll(() => {
  requireTools();
  if (!existsSync("/usr/bin/id"))
    throw new Error("UNPROVED on this host: missing /usr/bin/id.");
});

afterEach(() => {
  for (const attached of attachedNow.splice(0)) attached.killNow();
});

type Admission = { admitted: number; release: () => void };

function attachForRoute(route: Route, admission: Admission) {
  const attached = programsAddon().attach({
    runId: "uid-gid-root-run",
    commandIdentity: "rc.uid-gid-root",
    summary: `Root privilege drop test. ${callerProgramDisclosure}`,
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
    runId: "uid-gid-root-run",
    effect: "e.uid-gid-root",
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

async function runId(
  route: Route,
  flag: "-u" | "-g" | "-G",
  uid: number,
  gid: number,
): Promise<{ readonly exitCode: unknown; readonly stdout: unknown }> {
  const admission: Admission = { admitted: 0, release: () => undefined };
  const caller = attachForRoute(route, admission);
  const pending = caller({
    executable: "/usr/bin/id",
    args: [flag],
    uid,
    gid,
    timeoutMilliseconds: 5_000,
    outputLimitBytes: 16_384,
    shutdownMilliseconds: 500,
  });
  if (route === "domain") {
    expect(admission.admitted).toBe(1);
    admission.release();
  }
  const result = await pending;
  return {
    exitCode: Reflect.get(Object(result), "exitCode"),
    stdout: Reflect.get(Object(result), "stdout"),
  };
}

const isRoot = process.getuid !== undefined && process.getuid() === 0;

describe("root privilege and supplementary group drop via programsAddon", () => {
  if (isRoot) {
    for (const route of routes) {
      test(
        `${route}: root caller drops uid, gid and supplementary group 0 to 1000`,
        async () => {
          const uidResult = await runId(route, "-u", targetUid, targetGid);
          expect(uidResult.exitCode).toBe(0);
          expect(uidResult.stdout).toBe(`${String(targetUid)}\n`);

          const gidResult = await runId(route, "-g", targetUid, targetGid);
          expect(gidResult.exitCode).toBe(0);
          expect(gidResult.stdout).toBe(`${String(targetGid)}\n`);

          const groupsResult = await runId(route, "-G", targetUid, targetGid);
          expect(groupsResult.exitCode).toBe(0);
          expect(groupsResult.stdout).toBe(`${String(targetGid)}\n`);
        },
        timeout,
      );
    }
  } else {
    test(
      `root privilege drop UNPROVED on non-root (${process.platform}): fail-closed control only`,
      async () => {
        const getuid = process.getuid;
        const getgid = process.getgid;
        if (getuid === undefined || getgid === undefined) {
          expect(process.platform).not.toBe("linux");
          return;
        }
        const ownUid = getuid();
        const ownGid = getgid();
        expect(ownUid).not.toBe(0);
        const admission: Admission = { admitted: 0, release: () => undefined };
        const caller = attachForRoute("inspect", admission);
        const outcome = await caller({
          executable: "/usr/bin/id",
          args: ["-u"],
          uid: ownUid + 1,
          gid: ownGid + 1,
          timeoutMilliseconds: 5_000,
          outputLimitBytes: 16_384,
          shutdownMilliseconds: 500,
        }).then(
          () => ({ started: true as const, error: undefined }),
          (error: unknown) => ({ started: false as const, error }),
        );
        expect(outcome.started).toBe(false);
        expect(errorCode(outcome.error)).toBe("EPERM");
      },
      timeout,
    );
  }
});
