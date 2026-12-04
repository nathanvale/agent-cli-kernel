import { existsSync } from "node:fs";
import { availableParallelism, constants, loadavg } from "node:os";
import { join, resolve } from "node:path";
import { resolveToolchain } from "../src/toolchain-resolution.ts";
import {
  startChild,
  stepLimitMilliseconds,
  withoutRepositoryLocation,
} from "./process-runner.ts";

const stepLimitVariable = "DOCTOR_STEP_SECONDS";
const defaultFallowSeconds = 30;
const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
export type StopSignal = (typeof signals)[number];
export type Active = { stop?: () => void; stoppedBy?: StopSignal };

export type Finding = {
  status: "ok" | "FAIL" | "WARN";
  check: string;
  detail: string;
};

const install = "bun install --frozen-lockfile";

async function pinnedBun(root: string): Promise<string | undefined> {
  try {
    const manifest = (await Bun.file(join(root, "package.json")).json()) as {
      packageManager?: unknown;
    };
    return /^bun@([^+]+)/.exec(String(manifest.packageManager))?.[1];
  } catch {
    return undefined;
  }
}

async function bunVersion(root: string): Promise<Finding> {
  const pinned = await pinnedBun(root);
  if (pinned === undefined)
    return {
      status: "FAIL",
      check: "bun",
      detail:
        'package.json has no toolchain pin. Repair: add "packageManager": "bun@<version>" to package.json.',
    };
  if (pinned === Bun.version)
    return {
      status: "ok",
      check: "bun",
      detail: `Bun ${Bun.version} matches the toolchain pin.`,
    };
  return {
    status: "FAIL",
    check: "bun",
    detail: `found Bun ${Bun.version}, pinned ${pinned}. Repair: run each command as mise exec bun@${pinned} -- <command>. If mise reports bun@${pinned} missing, run mise install bun@${pinned} first. In a hosted check, set bun-version: ${pinned} on setup-bun.`,
  };
}

function toolchain(root: string): Finding {
  if (!existsSync(join(root, "node_modules")))
    return {
      status: "FAIL",
      check: "toolchain",
      detail: `node_modules is missing. Repair: ${install}.`,
    };
  try {
    resolveToolchain(root);
    return {
      status: "ok",
      check: "toolchain",
      detail:
        "node_modules resolves the accepted lint, compiler and semantic backends.",
    };
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const reason = message.split("\n")[0]?.replace(/\.?$/, ".");
    return {
      status: "FAIL",
      check: "toolchain",
      detail: `${reason} Repair: ${install}.`,
    };
  }
}

export type FallowCheck = {
  id: string;
  status: string;
  message: string;
  repair: string | undefined;
};

export type FallowReport = { status: string; checks: FallowCheck[] };

function text(value: unknown): string | undefined {
  return typeof value === "string" ? value : undefined;
}

export function fallowCheck(value: unknown): FallowCheck | undefined {
  if (typeof value !== "object" || value === null) return undefined;
  const id = text(Reflect.get(value, "id"));
  const status = text(Reflect.get(value, "status"));
  const message = text(Reflect.get(value, "message"));
  if (id === undefined || status === undefined || message === undefined)
    return undefined;
  const remediation: unknown = Reflect.get(value, "remediation");
  const repair =
    typeof remediation === "object" && remediation !== null
      ? text(Reflect.get(remediation, "command"))
      : undefined;
  return { id, status, message, repair };
}

export function fallowReport(output: string): FallowReport | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const status = text(Reflect.get(parsed, "status"));
  const listed: unknown = Reflect.get(parsed, "checks");
  if (status === undefined || !Array.isArray(listed)) return undefined;
  const checks = listed.map(fallowCheck);
  if (checks.some((check) => check === undefined)) return undefined;
  return { status, checks: checks.filter((check) => check !== undefined) };
}

function haltIfStopped(active?: Active): void {
  if (active?.stoppedBy !== undefined)
    throw new Error(
      `Stopped by ${active.stoppedBy} while running fallow doctor.`,
    );
}

export async function fallowReadiness(
  root: string,
  limitMilliseconds = stepLimitMilliseconds(
    process.env,
    stepLimitVariable,
    defaultFallowSeconds,
  ),
  active?: Active,
): Promise<Finding> {
  haltIfStopped(active);
  const fallow = join(root, "node_modules/.bin/fallow");
  if (!existsSync(fallow))
    return {
      status: "FAIL",
      check: "fallow",
      detail: `node_modules/.bin/fallow is missing. Repair: ${install}.`,
    };
  const child = startChild([fallow, "doctor", "--format", "json", "--quiet"], {
    cwd: root,
    env: withoutRepositoryLocation(process.env),
    limitMilliseconds,
  });
  if (active !== undefined) active.stop = child.stop;
  let result;
  try {
    result = await child.finished;
  } finally {
    if (active !== undefined) delete active.stop;
  }
  haltIfStopped(active);
  if (result.timedOut)
    return {
      status: "FAIL",
      check: "fallow",
      detail: `fallow doctor did not finish within ${limitMilliseconds / 1000} s. Repair: run node_modules/.bin/fallow doctor to see where it hangs, or raise ${stepLimitVariable}.`,
    };
  const report = fallowReport(result.stdout);
  if (report === undefined)
    return {
      status: "FAIL",
      check: "fallow",
      detail: `fallow doctor exited ${result.exitCode} without a readiness report. Repair: ${install}, then run node_modules/.bin/fallow doctor to read its error.`,
    };
  if (report.status === "pass")
    return {
      status: "ok",
      check: "fallow",
      detail: "fallow doctor passes.",
    };
  const flagged =
    report.checks.find((check) => check.status === "fail") ??
    report.checks.find((check) => check.status === "warn");
  const message = flagged
    ? `${flagged.id}: ${flagged.message.replace(/\.?$/, ".")}`
    : `fallow doctor reported ${report.status}.`;
  const repair = flagged?.repair
    ? ` Repair: run ${flagged.repair} from the repository root.`
    : " Repair: run node_modules/.bin/fallow doctor for the details.";
  return {
    status: report.status === "fail" ? "FAIL" : "WARN",
    check: "fallow",
    detail: `${message}${repair}`,
  };
}

function hostLoad(): Finding {
  const load = loadavg()[0] ?? 0;
  const cores = availableParallelism();
  const summary = `one-minute load ${load.toFixed(1)} on ${cores} cores`;
  if (load > cores)
    return {
      status: "WARN",
      check: "load",
      detail: `${summary}. Repair: run the full suite and timing-sensitive cases where AGENTS.md (Checks) says.`,
    };
  return { status: "ok", check: "load", detail: `${summary}.` };
}

const hooksFolder = ".githooks";
const gitMilliseconds = 4_000;

type GitRead =
  | { readonly launched: false; readonly reason: string }
  | {
      readonly launched: true;
      readonly timedOut: boolean;
      readonly exitCode: number | null;
      readonly value: string;
      readonly reason: string;
    };

function gitRead(root: string, args: readonly string[]): GitRead {
  let result;
  try {
    result = Bun.spawnSync(["git", "-C", root, ...args], {
      env: withoutRepositoryLocation(process.env),
      stdout: "pipe",
      stderr: "pipe",
      timeout: gitMilliseconds,
      killSignal: "SIGKILL",
    });
  } catch (error) {
    return {
      launched: false,
      reason: error instanceof Error ? error.message : String(error),
    };
  }
  return {
    launched: true,
    timedOut: result.exitedDueToTimeout === true,
    exitCode: result.exitCode,
    value: result.stdout.toString().replace(/\n$/, ""),
    reason: result.stderr.toString().trim(),
  };
}

export const nonCheckoutRepair =
  'Repair: run the tests in a git checkout (clone the repository, or in an exported copy run git init && git add --all && git commit -m "init").';

function hooksUnread(why: string): Finding {
  return {
    status: "WARN",
    check: "hooks",
    detail: `${why}, so whether this checkout's hooks run is unknown. Repair: run git config --get core.hooksPath in the repository root to see why.`,
  };
}

export function hooks(root: string): Finding {
  if (!existsSync(join(root, hooksFolder)))
    return {
      status: "ok",
      check: "hooks",
      detail: `no ${hooksFolder} folder, so no repository hooks apply.`,
    };
  const checkout = gitRead(root, ["rev-parse", "--show-toplevel"]);
  if (!checkout.launched)
    return hooksUnread(`git could not start (${checkout.reason})`);
  if (checkout.timedOut)
    return hooksUnread(`git did not answer within ${gitMilliseconds} ms`);
  if (checkout.exitCode !== 0 && /not a git repository/.test(checkout.reason))
    return {
      status: "WARN",
      check: "hooks",
      detail: `not a git checkout, so git hooks do not apply and tests that read git will fail. ${nonCheckoutRepair}`,
    };
  if (checkout.exitCode !== 0)
    return hooksUnread(
      `git rev-parse --show-toplevel exited ${String(checkout.exitCode)} (${checkout.reason})`,
    );
  const read = gitRead(root, ["config", "--path", "--get", "core.hooksPath"]);
  if (!read.launched)
    return hooksUnread(`git could not start (${read.reason})`);
  if (read.timedOut)
    return hooksUnread(`git did not answer within ${gitMilliseconds} ms`);
  if (read.exitCode !== 0 && read.exitCode !== 1)
    return hooksUnread(
      `git config --get core.hooksPath exited ${String(read.exitCode)} (${read.reason})`,
    );
  const { value } = read;
  if (value !== "" && resolve(root, value) === resolve(root, hooksFolder))
    return {
      status: "ok",
      check: "hooks",
      detail: `core.hooksPath runs this checkout's ${hooksFolder}.`,
    };
  const detail = `core.hooksPath is ${value === "" ? "not set" : value}, so this checkout's pre-commit and pre-push hooks do not run. Repair: git config core.hooksPath ${hooksFolder}.`;
  if (process.env.CI === "true")
    return {
      status: "ok",
      check: "hooks",
      detail: `${detail} A hosted check commits nothing, so it needs none.`,
    };
  return { status: "FAIL", check: "hooks", detail };
}

const scpSshPattern = /^(?:[^/@:]+@)?([^/@:]+):(.+)$/;
const urlSchemePattern = /^([a-z][a-z0-9+.-]*):\/\//i;

function sshTarget(url: string): { host: string; path: string } | undefined {
  const schemeMatch = urlSchemePattern.exec(url);
  if (schemeMatch !== null) {
    const scheme = schemeMatch[1]?.toLowerCase();
    if (scheme !== "ssh" && scheme !== "git+ssh") return undefined;
    try {
      const parsed = new URL(url);
      if (parsed.hostname === "") return undefined;
      return {
        host: parsed.hostname,
        path: parsed.pathname.replace(/^\/+/, ""),
      };
    } catch {
      return undefined;
    }
  }
  const scpMatch = scpSshPattern.exec(url);
  if (scpMatch === null) return undefined;
  const [, host, rawPath] = scpMatch;
  if (host === undefined || rawPath === undefined) return undefined;
  return { host, path: rawPath.replace(/^\/+/, "") };
}

function transportLabel(url: string): string {
  const scheme = urlSchemePattern.exec(url)?.[1]?.toLowerCase();
  if (scheme === "https") return "HTTPS";
  if (scheme === "http") return "HTTP";
  if (scheme !== undefined) return scheme;
  return "a local path";
}

export function pushTransport(root: string): Finding {
  const read = gitRead(root, ["remote", "get-url", "--push", "origin"]);
  if (!read.launched)
    return {
      status: "WARN",
      check: "push",
      detail: `git could not start (${read.reason}), so the origin push URL could not be checked.`,
    };
  if (read.timedOut)
    return {
      status: "WARN",
      check: "push",
      detail: `git remote get-url --push origin timed out after ${gitMilliseconds} ms.`,
    };
  if (
    read.exitCode !== 0 &&
    (/No such remote 'origin'/.test(read.reason) ||
      /not a git repository/.test(read.reason))
  )
    return {
      status: "ok",
      check: "push",
      detail: "no origin push URL to check.",
    };
  if (read.exitCode !== 0)
    return {
      status: "WARN",
      check: "push",
      detail: `git remote get-url --push origin exited ${String(read.exitCode)} (${read.reason}), so the origin push URL could not be checked.`,
    };
  const url = read.value.trim();
  if (url === "")
    return {
      status: "ok",
      check: "push",
      detail: "no origin push URL to check.",
    };
  const ssh = sshTarget(url);
  if (ssh !== undefined)
    return {
      status: "WARN",
      check: "push",
      detail: `origin pushes over SSH, which can drop while the pre-push fault replay runs. Repair: git remote set-url --push origin https://${ssh.host}/${ssh.path}`,
    };
  return {
    status: "ok",
    check: "push",
    detail: `origin pushes over ${transportLabel(url)}.`,
  };
}

export async function doctor(root: string, active?: Active): Promise<boolean> {
  const fallowLimit = stepLimitMilliseconds(
    process.env,
    stepLimitVariable,
    defaultFallowSeconds,
  );
  const installed = toolchain(root);
  const findings = [
    await bunVersion(root),
    installed,
    ...(installed.status === "ok"
      ? [await fallowReadiness(root, fallowLimit, active)]
      : []),
    hooks(root),
    hostLoad(),
    pushTransport(root),
  ];
  for (const { status, check, detail } of findings)
    process.stdout.write(`${status} ${check}: ${detail}\n`);
  const passed = findings.every((finding) => finding.status !== "FAIL");
  if (!passed) process.stdout.write("Done when bun run doctor passes.\n");
  return passed;
}

if (import.meta.main) {
  const active: Active = {};
  for (const signal of signals)
    process.on(signal, () => {
      active.stoppedBy ??= signal;
      process.exitCode = 128 + constants.signals[active.stoppedBy];
      active.stop?.();
    });

  try {
    process.exitCode = (await doctor(join(import.meta.dir, ".."), active))
      ? 0
      : 1;
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    process.exitCode = 2;
  }
  if (active.stoppedBy !== undefined)
    process.exitCode = 128 + constants.signals[active.stoppedBy];
}
