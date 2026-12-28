import { appendFileSync, existsSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  checkFileLock,
  takeFileLock,
} from "../../../kernel/src/shared/file-lock-entry.ts";
import { startChild } from "../../../scripts/process-runner.ts";
import { watchLedger } from "../../support/process.ts";
import { signalIfPresent } from "../../support/signal.ts";

const selfPath = import.meta.path;
const isCompiled = selfPath.includes("$bunfs");

function selfCommand(args: readonly string[]): string[] {
  return isCompiled
    ? [process.execPath, ...args]
    : [process.execPath, selfPath, ...args];
}

function keepAlive(): void {
  setInterval(() => {}, 1_000_000);
}

function recordLine(path: string, value: string): void {
  appendFileSync(path, `${value}\n`, "utf8");
}

function findSystemBinary(name: string): string {
  const resolved = Bun.which(name);
  if (resolved === null)
    throw new Error(`Required system binary not found on PATH: ${name}`);
  return resolved;
}

function runHold(lockPath: string, ledgerPath: string): void {
  const result = takeFileLock(lockPath);
  const tag =
    result.status === "unusable" ? `unusable:${result.cause}` : result.status;
  recordLine(ledgerPath, tag);
  if (result.status !== "taken") return;
  keepAlive();
}

async function runCommand(
  cmdLockPath: string,
  progLockPath: string,
  ledgerPath: string,
): Promise<void> {
  const result = takeFileLock(cmdLockPath);
  if (result.status !== "taken") {
    recordLine(ledgerPath, JSON.stringify({ cmd: result.status }));
    process.exitCode = 1;
    return;
  }
  const progLedger = `${ledgerPath}.prog`;
  const child = startChild(selfCommand(["hold", progLockPath, progLedger]), {
    ownGroup: true,
    limitMilliseconds: 20_000,
    graceMilliseconds: 0,
  });
  recordLine(
    ledgerPath,
    JSON.stringify({ cmd: "taken", prog: "starting", progPid: child.pid }),
  );
  const watch = watchLedger(progLedger, "taken", 10_000);
  try {
    await watch.reached;
  } catch (error) {
    child.stop();
    await child.finished;
    throw error;
  } finally {
    watch.stop();
  }
  recordLine(ledgerPath, "ready");
  keepAlive();
}

async function runSpawnLoop(
  lockPath: string,
  ledgerPath: string,
  childPidFile: string,
): Promise<void> {
  const result = takeFileLock(lockPath);
  if (result.status !== "taken") {
    recordLine(ledgerPath, `failed:${result.status}`);
    process.exitCode = 1;
    return;
  }
  const sleeper = startChild([findSystemBinary("sleep"), "30"], {
    ownGroup: true,
    limitMilliseconds: 35_000,
    graceMilliseconds: 0,
  });
  writeFileSync(childPidFile, String(sleeper.pid), "utf8");
  recordLine(ledgerPath, "taken");
  const trueBinary = findSystemBinary("true");
  for (let index = 0; index < 1_000; index++) {
    const shortChild = startChild([trueBinary], {
      ownGroup: false,
      limitMilliseconds: 5_000,
      graceMilliseconds: 0,
    });
    if (index < 6) recordLine(ledgerPath, `spawn:${index}`);
    await shortChild.finished;
  }
}

function runChecker(
  lockPath: string,
  readyLedger: string,
  stopFile: string,
): void {
  const seen: Record<string, number> = {};
  let checks = 0;
  recordLine(readyLedger, "ready");
  while (!existsSync(stopFile)) {
    const result = checkFileLock(lockPath);
    const key =
      result.status === "unusable" ? `unusable:${result.cause}` : result.status;
    seen[key] = (seen[key] ?? 0) + 1;
    checks++;
  }
  process.stdout.write(`${JSON.stringify({ checks, seen })}\n`);
}

async function runCompiledRound(workDir: string): Promise<void> {
  const lockPath = join(workDir, "compiled.lock");
  const ledgerPath = join(workDir, "compiled.ledger");
  const holder = startChild(selfCommand(["hold", lockPath, ledgerPath]), {
    ownGroup: true,
    limitMilliseconds: 15_000,
    graceMilliseconds: 0,
  });
  try {
    const watch = watchLedger(ledgerPath, "taken", 10_000);
    await watch.reached;
    const heldCheck = checkFileLock(lockPath);
    const heldTake = takeFileLock(lockPath);
    signalIfPresent(holder.pid, "SIGKILL");
    await holder.finished;
    const freeCheck = checkFileLock(lockPath);
    const retaken = takeFileLock(lockPath);
    const stillBefore = retaken.status === "taken" && retaken.lock.stillHeld();
    if (retaken.status === "taken") retaken.lock.release();
    const stillAfter = retaken.status === "taken" && retaken.lock.stillHeld();
    const finalCheck = checkFileLock(lockPath);
    process.stdout.write(
      `${JSON.stringify({
        isCompiled,
        heldCheck: heldCheck.status,
        heldTake: heldTake.status,
        freeCheck: freeCheck.status,
        retaken: retaken.status,
        stillBefore,
        stillAfter,
        finalCheck: finalCheck.status,
      })}\n`,
    );
  } finally {
    holder.stop();
    await holder.finished;
  }
}

const [, , role = "", arg1 = "", arg2 = "", arg3 = ""] = process.argv;

if (role === "hold") runHold(arg1, arg2);
else if (role === "command") await runCommand(arg1, arg2, arg3);
else if (role === "spawn-loop") await runSpawnLoop(arg1, arg2, arg3);
else if (role === "checker") runChecker(arg1, arg2, arg3);
else if (role === "compiled-round") await runCompiledRound(arg1);
else {
  process.stderr.write(`Unknown worker role: ${role}\n`);
  process.exitCode = 2;
}
