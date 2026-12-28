import { describe, expect, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  copyFileSync,
  existsSync,
  fstatSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readSync,
  renameSync,
  statfsSync,
  symlinkSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { join, resolve } from "node:path";
import ts from "typescript";
import { capabilityQualificationTable } from "../../kernel/src/addons/state/capability-qualification-table.ts";
import { candidateQualification } from "../../kernel/src/addons/state/qualification.ts";
import {
  checkFileLock as checkWithSeam,
  loadPlatformFfi,
  takeFileLock as takeWithSeam,
  type CheckFileLockResult,
  type FileLockCause,
  type FileLockFfiCalls,
  type HeldFileLock,
  type TakeFileLockResult,
} from "../../kernel/src/shared/file-lock.ts";
import {
  checkFileLock,
  takeFileLock,
} from "../../kernel/src/shared/file-lock-entry.ts";
import { startChild } from "../../scripts/process-runner.ts";
import { ownedFolders } from "../support/fixture-files.ts";
import { watchLedger } from "../support/process.ts";
import { signalGroupIfPresent, signalIfPresent } from "../support/signal.ts";
import { spawnBounded } from "./kernel-repair/swarm-process.ts";

const folder = ownedFolders();
const workerPath = new URL("./fixtures/file-lock-worker.ts", import.meta.url)
  .pathname;

function privateDir(prefix: string): string {
  const base = folder(prefix);
  const dir = join(base, "private");
  mkdirSync(dir, { mode: 0o700 });
  chmodSync(dir, 0o700);
  return dir;
}

function statusTag(result: TakeFileLockResult | CheckFileLockResult): string {
  if (result.status === "taken") result.lock.release();
  return result.status === "unusable"
    ? `unusable:${result.cause}`
    : result.status;
}

function isProcessAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForFreeWithin(
  path: string,
  boundMilliseconds: number,
): Promise<{ readonly freed: boolean; readonly elapsedMs: number }> {
  const started = performance.now();
  for (;;) {
    if (checkFileLock(path).status === "free")
      return { freed: true, elapsedMs: performance.now() - started };
    if (performance.now() - started >= boundMilliseconds)
      return { freed: false, elapsedMs: performance.now() - started };
    await new Promise<void>((resolve) => setImmediate(resolve));
  }
}

async function makeFifo(path: string): Promise<void> {
  const ran = await spawnBounded(["mkfifo", "-m", "600", path]);
  if (ran.exit !== 0)
    throw new Error(`mkfifo failed (${ran.exit}): ${ran.stderr}`);
}

describe("agent-cli-kernel/file-lock public surface", () => {
  test("resolves through the package name and exposes only takeFileLock and checkFileLock", async () => {
    const exported = await import("agent-cli-kernel/file-lock");
    expect(Object.keys(exported).sort()).toEqual([
      "checkFileLock",
      "takeFileLock",
    ]);
    expect(typeof exported.takeFileLock).toBe("function");
    expect(typeof exported.checkFileLock).toBe("function");
    expect(exported.takeFileLock.length).toBe(1);
    expect(exported.checkFileLock.length).toBe(1);
  });
});

describe("file-lock hold, check, release, and kill", () => {
  test("two processes: one holds, the other is told held by take and check, and SIGKILL frees it", async () => {
    const dir = privateDir("file-lock-two-proc-");
    const lockPath = join(dir, "program.lock");
    const ledgerPath = join(dir, "holder.ledger");

    expect(checkFileLock(lockPath)).toEqual({ status: "missing" });
    expect(existsSync(lockPath)).toBe(false);

    const holder = startChild(
      [process.execPath, workerPath, "hold", lockPath, ledgerPath],
      { ownGroup: true, limitMilliseconds: 15_000, graceMilliseconds: 0 },
    );
    try {
      const watch = watchLedger(ledgerPath, "taken", 10_000);
      await watch.reached;

      expect(takeFileLock(lockPath)).toEqual({ status: "held" });
      expect(checkFileLock(lockPath)).toEqual({ status: "held" });

      signalIfPresent(holder.pid, "SIGKILL");
      await holder.finished;

      expect(checkFileLock(lockPath)).toEqual({ status: "free" });
      const retaken = takeFileLock(lockPath);
      expect(retaken.status).toBe("taken");
      if (retaken.status === "taken") {
        expect(retaken.lock.stillHeld()).toBe(true);
        retaken.lock.release();
        expect(retaken.lock.stillHeld()).toBe(false);
      }
      expect(checkFileLock(lockPath)).toEqual({ status: "free" });
    } finally {
      holder.stop();
      await holder.finished;
    }
  }, 30_000);

  test("SIGKILL frees the lock across 25 hold, kill, check, and retake rounds", async () => {
    const dir = privateDir("file-lock-kill-25-");
    const lockPath = join(dir, "loop.lock");

    for (let round = 0; round < 25; round++) {
      const ledgerPath = join(dir, `round-${round}.ledger`);
      const holder = startChild(
        [process.execPath, workerPath, "hold", lockPath, ledgerPath],
        { ownGroup: true, limitMilliseconds: 5_000, graceMilliseconds: 0 },
      );
      try {
        const watch = watchLedger(ledgerPath, "taken", 4_000);
        await watch.reached;
        signalIfPresent(holder.pid, "SIGKILL");
        await holder.finished;
        expect(checkFileLock(lockPath)).toEqual({ status: "free" });
        const retaken = takeFileLock(lockPath);
        expect(retaken.status).toBe("taken");
        if (retaken.status === "taken") retaken.lock.release();
      } finally {
        holder.stop();
        await holder.finished;
      }
    }
  }, 150_000);

  test("holder killed while starting children releases the lock within a stated bound and a surviving plain child does not keep it held (100 rounds)", async () => {
    const dir = privateDir("file-lock-spawn-kill-");
    const freeBoundMilliseconds = 1_000;
    const totalRounds = 100;
    const batchSize = 5;

    for (let base = 0; base < totalRounds; base += batchSize) {
      const settled = await Promise.allSettled(
        Array.from({ length: batchSize }, async (_, offset) => {
          const round = base + offset;
          const lockPath = join(dir, `spawn-${round}.lock`);
          const ledgerPath = join(dir, `spawn-${round}.ledger`);
          const childPidFile = join(dir, `spawn-${round}.pid`);
          const holder = startChild(
            [
              process.execPath,
              workerPath,
              "spawn-loop",
              lockPath,
              ledgerPath,
              childPidFile,
            ],
            { ownGroup: true, limitMilliseconds: 10_000, graceMilliseconds: 0 },
          );
          let plainChildPid: number | undefined;
          try {
            const targetLine =
              round % 6 === 0 ? "taken" : `spawn:${(round % 6) - 1}`;
            const watch = watchLedger(ledgerPath, targetLine, 8_000);
            await watch.reached;
            plainChildPid = Number(readFileSync(childPidFile, "utf8").trim());
            signalIfPresent(holder.pid, "SIGKILL");
            await holder.finished;

            const waited = await waitForFreeWithin(
              lockPath,
              freeBoundMilliseconds,
            );
            expect(waited.freed).toBe(true);
            expect(isProcessAlive(plainChildPid)).toBe(true);
            const retaken = takeFileLock(lockPath);
            expect(retaken.status).toBe("taken");
            if (retaken.status === "taken") retaken.lock.release();
          } finally {
            holder.stop();
            await holder.finished;
            if (plainChildPid === undefined && existsSync(childPidFile)) {
              const parsed = Number(readFileSync(childPidFile, "utf8").trim());
              if (Number.isInteger(parsed)) plainChildPid = parsed;
            }
            if (plainChildPid !== undefined && Number.isInteger(plainChildPid))
              signalGroupIfPresent(plainChildPid, "SIGKILL");
          }
        }),
      );
      const rejected = settled.find((entry) => entry.status === "rejected");
      if (rejected !== undefined) throw rejected.reason;
    }
  }, 220_000);

  test("checkers running against repeated takes never make a take fail", async () => {
    const dir = privateDir("file-lock-checkers-");
    const lockPath = join(dir, "checked.lock");
    const stopFile = join(dir, "stop");
    const initial = takeFileLock(lockPath);
    expect(initial.status).toBe("taken");
    if (initial.status === "taken") initial.lock.release();

    const checkers = Array.from({ length: 3 }, (_, index) => {
      const readyLedger = join(dir, `checker-${index}.ready`);
      const child = startChild(
        [
          process.execPath,
          workerPath,
          "checker",
          lockPath,
          readyLedger,
          stopFile,
        ],
        { ownGroup: true, limitMilliseconds: 20_000, graceMilliseconds: 0 },
      );
      return { child, readyLedger };
    });

    try {
      const watches = checkers.map(({ readyLedger }) =>
        watchLedger(readyLedger, "ready", 10_000),
      );
      try {
        const readySettled = await Promise.allSettled(
          watches.map((watch) => watch.reached),
        );
        const readyFailed = readySettled.find(
          (entry) => entry.status === "rejected",
        );
        if (readyFailed !== undefined) throw readyFailed.reason;
      } finally {
        for (const watch of watches) watch.stop();
      }

      let refused = 0;
      for (let attempt = 0; attempt < 400; attempt++) {
        const result = takeFileLock(lockPath);
        if (result.status === "taken") result.lock.release();
        else refused++;
      }
      expect(refused).toBe(0);

      writeFileSync(stopFile, "stop\n", "utf8");
      for (const { child } of checkers) {
        const finished = await child.finished;
        expect(finished.exitCode).toBe(0);
        const report: unknown = JSON.parse(finished.stdout.trim());
        const seen: unknown =
          typeof report === "object" && report !== null
            ? Reflect.get(report, "seen")
            : undefined;
        const keys =
          typeof seen === "object" && seen !== null ? Object.keys(seen) : [];
        expect(keys.length).toBeGreaterThan(0);
        expect(keys.every((key) => key === "held" || key === "free")).toBe(
          true,
        );
      }
    } finally {
      if (!existsSync(stopFile)) writeFileSync(stopFile, "stop\n", "utf8");
      for (const { child } of checkers) {
        child.stop();
        await child.finished;
      }
    }
  }, 60_000);

  test("command and started program hold separate locks and killing the command frees only its own", async () => {
    const dir = privateDir("file-lock-two-locks-");
    const cmdLock = join(dir, "cmd.lock");
    const progLock = join(dir, "prog.lock");
    const ledgerPath = join(dir, "cmd.ledger");

    const commandChild = startChild(
      [process.execPath, workerPath, "command", cmdLock, progLock, ledgerPath],
      { ownGroup: true, limitMilliseconds: 20_000, graceMilliseconds: 0 },
    );
    let progPid: number | undefined;
    try {
      const watch = watchLedger(ledgerPath, "ready", 10_000);
      try {
        await watch.reached;
      } finally {
        watch.stop();
      }
      const line = readFileSync(ledgerPath, "utf8").split("\n")[0] ?? "";
      const info: unknown = JSON.parse(line);
      const rawPid: unknown =
        typeof info === "object" && info !== null
          ? Reflect.get(info, "progPid")
          : undefined;
      expect(typeof rawPid).toBe("number");
      progPid = typeof rawPid === "number" ? rawPid : undefined;

      expect(checkFileLock(cmdLock)).toEqual({ status: "held" });
      expect(checkFileLock(progLock)).toEqual({ status: "held" });

      signalIfPresent(commandChild.pid, "SIGKILL");
      await commandChild.finished;

      expect(checkFileLock(cmdLock)).toEqual({ status: "free" });
      expect(checkFileLock(progLock)).toEqual({ status: "held" });
      expect(progPid !== undefined && isProcessAlive(progPid)).toBe(true);

      if (progPid !== undefined) {
        signalGroupIfPresent(progPid, "SIGKILL");
        const waited = await waitForFreeWithin(progLock, 2_000);
        expect(waited.freed).toBe(true);
      }
    } finally {
      commandChild.stop();
      await commandChild.finished;
      if (progPid === undefined && existsSync(ledgerPath)) {
        const firstLine = readFileSync(ledgerPath, "utf8").split("\n")[0] ?? "";
        if (firstLine !== "") {
          const parsed: unknown = JSON.parse(firstLine);
          const rawPid: unknown =
            typeof parsed === "object" && parsed !== null
              ? Reflect.get(parsed, "progPid")
              : undefined;
          if (typeof rawPid === "number") progPid = rawPid;
        }
      }
      if (progPid !== undefined) signalGroupIfPresent(progPid, "SIGKILL");
    }
  }, 30_000);

  test("second take in the same process is held and closing other descriptors does not drop the lock", async () => {
    const dir = privateDir("file-lock-same-proc-");
    const lockPath = join(dir, "same.lock");
    const first = takeFileLock(lockPath);
    expect(first.status).toBe("taken");
    if (first.status !== "taken") return;
    try {
      expect(takeFileLock(lockPath)).toEqual({ status: "held" });
      expect(checkFileLock(lockPath)).toEqual({ status: "held" });

      for (let index = 0; index < 20; index++)
        closeSync(openSync(lockPath, "r+"));

      const ledgerPath = join(dir, "other.ledger");
      const other = startChild(
        [process.execPath, workerPath, "hold", lockPath, ledgerPath],
        { ownGroup: true, limitMilliseconds: 15_000, graceMilliseconds: 0 },
      );
      try {
        const watch = watchLedger(ledgerPath, "held", 10_000);
        await watch.reached;
      } finally {
        other.stop();
        await other.finished;
      }
    } finally {
      first.lock.release();
    }
  }, 30_000);

  test("stillHeld is false after release, deletion, fresh replacement, and copied replacement", () => {
    const dir = privateDir("file-lock-still-held-");

    const releasePath = join(dir, "release.lock");
    const released = takeFileLock(releasePath);
    expect(released.status).toBe("taken");
    if (released.status === "taken") {
      expect(released.lock.stillHeld()).toBe(true);
      released.lock.release();
      expect(released.lock.stillHeld()).toBe(false);
    }

    const deletePath = join(dir, "delete.lock");
    const deleted = takeFileLock(deletePath);
    expect(deleted.status).toBe("taken");
    if (deleted.status === "taken") {
      expect(deleted.lock.stillHeld()).toBe(true);
      unlinkSync(deletePath);
      expect(deleted.lock.stillHeld()).toBe(false);
      deleted.lock.release();
    }

    const freshPath = join(dir, "fresh.lock");
    const fresh = takeFileLock(freshPath);
    expect(fresh.status).toBe("taken");
    if (fresh.status === "taken") {
      expect(fresh.lock.stillHeld()).toBe(true);
      writeFileSync(`${freshPath}.new`, "", { mode: 0o600 });
      renameSync(`${freshPath}.new`, freshPath);
      expect(fresh.lock.stillHeld()).toBe(false);
      fresh.lock.release();
    }

    const copyPath = join(dir, "copy.lock");
    const copied = takeFileLock(copyPath);
    expect(copied.status).toBe("taken");
    if (copied.status === "taken") {
      expect(copied.lock.stillHeld()).toBe(true);
      copyFileSync(copyPath, `${copyPath}.new`);
      renameSync(`${copyPath}.new`, copyPath);
      expect(copied.lock.stillHeld()).toBe(false);
      expect(checkFileLock(copyPath)).toEqual({
        status: "unusable",
        cause: "replaced",
      });
      copied.lock.release();
    }
  });

  test("release twice is safe and never closes a reused descriptor", () => {
    const dir = privateDir("file-lock-double-release-");
    const lockPath = join(dir, "double.lock");
    const probePath = join(dir, "probe.txt");
    writeFileSync(probePath, "probe", { mode: 0o600 });

    const taken = takeFileLock(lockPath);
    expect(taken.status).toBe("taken");
    if (taken.status !== "taken") return;

    taken.lock.release();
    const reusedFd = openSync(probePath, "r");
    try {
      taken.lock.release();
      expect(fstatSync(reusedFd).isFile()).toBe(true);
    } finally {
      closeSync(reusedFd);
    }
  });

  test("relative path is resolved once so stillHeld stays true after changing working folder", () => {
    const dirA = privateDir("file-lock-rel-a-");
    const dirB = privateDir("file-lock-rel-b-");
    const previousCwd = process.cwd();
    let held: HeldFileLock | undefined;
    try {
      process.chdir(dirA);
      const taken = takeFileLock("relative.lock");
      expect(taken.status).toBe("taken");
      if (taken.status !== "taken") return;
      held = taken.lock;
      process.chdir(dirB);
      expect(held.stillHeld()).toBe(true);
      held.release();
      expect(held.stillHeld()).toBe(false);
    } finally {
      held?.release();
      process.chdir(previousCwd);
    }
  });
});

describe("file-lock causes, disk rule, error handling, and generated class", () => {
  test("every cause for take and check", async () => {
    const dir = privateDir("file-lock-causes-");

    const target = join(dir, "target.lock");
    writeFileSync(target, "", { mode: 0o600 });
    const symlinkPath = join(dir, "symlink.lock");
    symlinkSync(target, symlinkPath);
    expect(statusTag(takeFileLock(symlinkPath))).toBe("unusable:link");
    expect(statusTag(checkFileLock(symlinkPath))).toBe("unusable:link");

    const hardlinkPath = join(dir, "hardlink.lock");
    linkSync(target, hardlinkPath);
    expect(statusTag(takeFileLock(hardlinkPath))).toBe("unusable:link");
    expect(statusTag(checkFileLock(hardlinkPath))).toBe("unusable:link");

    const fifoPath = join(dir, "pipe.lock");
    await makeFifo(fifoPath);
    expect(statusTag(takeFileLock(fifoPath))).toBe("unusable:not-a-plain-file");
    expect(statusTag(checkFileLock(fifoPath))).toBe(
      "unusable:not-a-plain-file",
    );
    expect(lstatSync(fifoPath).isFIFO()).toBe(true);

    const socketPath = join(dir, "sock.lock");
    const server = Bun.listen({
      unix: socketPath,
      socket: { data() {} },
    });
    try {
      chmodSync(socketPath, 0o600);
      expect(statusTag(takeFileLock(socketPath))).toBe(
        "unusable:not-a-plain-file",
      );
      expect(statusTag(checkFileLock(socketPath))).toBe(
        "unusable:not-a-plain-file",
      );
    } finally {
      server.stop(true);
    }

    const folderPath = join(dir, "folder.lock");
    mkdirSync(folderPath, { mode: 0o700 });
    expect(statusTag(takeFileLock(folderPath))).toBe(
      "unusable:not-a-plain-file",
    );
    expect(statusTag(checkFileLock(folderPath))).toBe(
      "unusable:not-a-plain-file",
    );

    const wrongModePath = join(dir, "mode.lock");
    expect(statusTag(takeFileLock(wrongModePath))).toBe("taken");
    chmodSync(wrongModePath, 0o644);
    expect(statusTag(takeFileLock(wrongModePath))).toBe("unusable:wrong-mode");
    expect(statusTag(checkFileLock(wrongModePath))).toBe("unusable:wrong-mode");

    const openFolder = join(dir, "open-folder");
    mkdirSync(openFolder, { mode: 0o755 });
    chmodSync(openFolder, 0o755);
    const openFolderLock = join(openFolder, "item.lock");
    expect(statusTag(takeFileLock(openFolderLock))).toBe(
      "unusable:folder-not-private",
    );
    expect(statusTag(checkFileLock(openFolderLock))).toBe(
      "unusable:folder-not-private",
    );

    const originalPath = join(dir, "orig.lock");
    expect(statusTag(takeFileLock(originalPath))).toBe("taken");
    const copiedPath = join(dir, "copied.lock");
    copyFileSync(originalPath, copiedPath);
    chmodSync(copiedPath, 0o600);
    expect(statusTag(takeFileLock(copiedPath))).toBe("unusable:replaced");
    expect(statusTag(checkFileLock(copiedPath))).toBe("unusable:replaced");

    const emptyPath = join(dir, "empty.lock");
    writeFileSync(emptyPath, "", { mode: 0o600 });
    expect(statusTag(checkFileLock(emptyPath))).toBe("unusable:replaced");
    expect(statusTag(takeFileLock(emptyPath))).toBe("taken");
    expect(statusTag(checkFileLock(emptyPath))).toBe("free");

    const missingFolderLock = join(dir, "missing-folder", "item.lock");
    expect(statusTag(takeFileLock(missingFolderLock))).toBe(
      "unusable:cannot-open",
    );
    expect(statusTag(checkFileLock(missingFolderLock))).toBe(
      "unusable:cannot-open",
    );

    const wrongOwnerPath = join(dir, "owner.lock");
    expect(statusTag(takeFileLock(wrongOwnerPath))).toBe("taken");
    const foreignOwnerSeam = {
      fstatFile(fd: number) {
        const stats = fstatSync(fd);
        return {
          isFile: () => stats.isFile(),
          nlink: stats.nlink,
          uid: stats.uid + 1,
          mode: stats.mode,
        };
      },
    };
    expect(statusTag(takeWithSeam(wrongOwnerPath, foreignOwnerSeam))).toBe(
      "unusable:wrong-owner",
    );
    expect(statusTag(checkWithSeam(wrongOwnerPath, foreignOwnerSeam))).toBe(
      "unusable:wrong-owner",
    );
  }, 30_000);

  test("check creates nothing and changes no bytes", () => {
    const dir = privateDir("file-lock-no-side-effect-");
    const absent = join(dir, "absent.lock");
    expect(checkFileLock(absent)).toEqual({ status: "missing" });
    expect(existsSync(absent)).toBe(false);

    const present = join(dir, "present.lock");
    const taken = takeFileLock(present);
    expect(taken.status).toBe("taken");
    if (taken.status === "taken") taken.lock.release();

    const beforeBytes = readFileSync(present);
    expect(checkFileLock(present)).toEqual({ status: "free" });
    expect(readFileSync(present)).toEqual(beforeBytes);
  });

  test("unsupported disk answers unsupported before creating any file or answering free, held, or missing", () => {
    const dir = privateDir("file-lock-disk-rule-");
    const missingPath = join(dir, "never-created.lock");
    const existingPath = join(dir, "existing.lock");
    const created = takeFileLock(existingPath);
    expect(created.status).toBe("taken");
    if (created.status === "taken") created.lock.release();

    const nfsSeam = {
      platform: "linux",
      readFilesystemType: () => 0x6969,
    };

    const takeMissing = takeWithSeam(missingPath, nfsSeam);
    expect(takeMissing).toEqual({
      status: "unsupported",
      detail: "filesystem 0x6969 is not a supported local disk",
    });
    expect(existsSync(missingPath)).toBe(false);

    const checkMissing = checkWithSeam(missingPath, nfsSeam);
    expect(checkMissing).toEqual({
      status: "unsupported",
      detail: "filesystem 0x6969 is not a supported local disk",
    });
    expect(existsSync(missingPath)).toBe(false);

    const checkExisting = checkWithSeam(existingPath, nfsSeam);
    expect(checkExisting).toEqual({
      status: "unsupported",
      detail: "filesystem 0x6969 is not a supported local disk",
    });

    const takeExisting = takeWithSeam(existingPath, nfsSeam);
    expect(takeExisting).toEqual({
      status: "unsupported",
      detail: "filesystem 0x6969 is not a supported local disk",
    });

    const unreadableSeam = {
      readFilesystemType: () => {
        const error: Error & { code?: string } = new Error("statfs failed");
        error.code = "EIO";
        throw error;
      },
    };
    expect(takeWithSeam(missingPath, unreadableSeam)).toEqual({
      status: "unsupported",
      detail: "filesystem unreadable (EIO)",
    });
    expect(existsSync(missingPath)).toBe(false);
    expect(checkWithSeam(existingPath, unreadableSeam)).toEqual({
      status: "unsupported",
      detail: "filesystem unreadable (EIO)",
    });

    const realTake = takeFileLock(existingPath);
    expect(realTake.status).toBe("taken");
    if (realTake.status === "taken") realTake.lock.release();
    expect(checkFileLock(existingPath)).toEqual({ status: "free" });
  });

  test("local disk rule matches the state add-on on Linux and macOS across all qualification literals, network types, and generated types", () => {
    const dir = privateDir("file-lock-disk-parity-");
    const missingPath = join(dir, "parity.lock");
    const firstRow = capabilityQualificationTable[0];
    if (firstRow === undefined)
      throw new Error("Expected at least one capability qualification row.");

    const qualificationPath = resolve(
      import.meta.dir,
      "../../kernel/src/addons/state/qualification.ts",
    );
    const sourceText = readFileSync(qualificationPath, "utf8");
    const sourceFile = ts.createSourceFile(
      qualificationPath,
      sourceText,
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const scannedLiterals = new Set<number>();
    const visit = (node: ts.Node): void => {
      if (ts.isNumericLiteral(node)) {
        const value = Number(node.text);
        if (Number.isInteger(value) && value >= 0) scannedLiterals.add(value);
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);

    const linuxOptions = {
      allowOverlay: true,
      readableFoldersOnly: true,
    } as const;
    const expectedLinuxLocalDiskTypes = [
      0xef53, 0x01021994, 0x2fc12fc1, 0x58465342, 0x794c7630, 0x9123683e,
      0xca451a4e, 0xf2f52010,
    ];
    const fileLockPath = resolve(
      import.meta.dir,
      "../../kernel/src/shared/file-lock.ts",
    );
    const fileLockSource = ts.createSourceFile(
      fileLockPath,
      readFileSync(fileLockPath, "utf8"),
      ts.ScriptTarget.Latest,
      true,
      ts.ScriptKind.TS,
    );
    const fileLockLinuxTypes = new Set<number>();
    const collectNumericLiterals = (node: ts.Node): void => {
      if (ts.isNumericLiteral(node)) {
        const value = Number(node.text);
        if (Number.isInteger(value) && value >= 0)
          fileLockLinuxTypes.add(value);
      }
      ts.forEachChild(node, collectNumericLiterals);
    };
    const findLinuxLocalDiskTypes = (node: ts.Node): void => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === "linuxLocalDiskTypes" &&
        node.initializer !== undefined
      ) {
        collectNumericLiterals(node.initializer);
        return;
      }
      ts.forEachChild(node, findLinuxLocalDiskTypes);
    };
    findLinuxLocalDiskTypes(fileLockSource);

    const scannedAllowedOnLinux = [...scannedLiterals].filter(
      (type) =>
        candidateQualification("scan-check", firstRow, {
          os: "linux",
          filesystem: type,
        }).localFilesystem(dir, "F_OFD_SETLK", linuxOptions).allowed,
    );
    expect([...fileLockLinuxTypes].sort((a, b) => a - b)).toEqual(
      expectedLinuxLocalDiskTypes,
    );
    expect([...scannedAllowedOnLinux].sort((a, b) => a - b)).toEqual(
      expectedLinuxLocalDiskTypes,
    );

    const networkAndShared = [
      0x6969, 0x517b, 0xfe534d42, 0xff534d42, 0x65735546, 0x01021997,
    ];
    const generated = [
      0,
      1,
      2,
      0x12345678,
      0xdeadbeef,
      0x7fffffff,
      0xffffffff,
      ...scannedAllowedOnLinux.flatMap((type) => [type - 1, type + 1]),
    ];
    const linuxCandidates = new Set<number>([
      ...scannedLiterals,
      ...fileLockLinuxTypes,
      ...expectedLinuxLocalDiskTypes,
      ...networkAndShared,
      ...generated,
    ]);

    for (const type of linuxCandidates) {
      const addon = candidateQualification("linux-parity", firstRow, {
        os: "linux",
        filesystem: type,
      }).localFilesystem(dir, "F_OFD_SETLK", linuxOptions);
      const lockCheck = checkWithSeam(missingPath, {
        platform: "linux",
        readFilesystemType: () => type,
      });
      expect({
        type: `0x${type.toString(16)}`,
        allowed: lockCheck.status !== "unsupported",
      }).toEqual({
        type: `0x${type.toString(16)}`,
        allowed: addon.allowed,
      });
      if (lockCheck.status === "unsupported")
        expect(lockCheck.detail.length).toBeGreaterThan(0);
    }

    const rootType = statfsSync("/").type;
    const darwinCandidates = new Set<number>([
      rootType,
      rootType + 1,
      Math.max(0, rootType - 1),
      ...networkAndShared,
      0xef53,
      0x794c7630,
      0,
    ]);
    for (const type of darwinCandidates) {
      const addon = candidateQualification("darwin-parity", firstRow, {
        os: "darwin",
        filesystem: type,
      }).localFilesystem(dir, "O_EXLOCK", linuxOptions);
      const lockCheck = checkWithSeam(missingPath, {
        platform: "darwin",
        readFilesystemType: (target) => (target === "/" ? rootType : type),
      });
      expect({
        type: `0x${type.toString(16)}`,
        allowed: lockCheck.status !== "unsupported",
      }).toEqual({
        type: `0x${type.toString(16)}`,
        allowed: addon.allowed,
      });
      if (lockCheck.status === "unsupported")
        expect(lockCheck.detail.length).toBeGreaterThan(0);
    }
  });

  test("library load failure, failed fcntl, and post-open read error never throw or read as free", () => {
    const dir = privateDir("file-lock-errors-");
    const lockPath = join(dir, "err.lock");
    const taken = takeFileLock(lockPath);
    expect(taken.status).toBe("taken");
    if (taken.status === "taken") taken.lock.release();

    const unloadableFfi = {
      loadFfi: () => ({ ok: false as const, detail: "dlopen refused" }),
    };
    expect(checkWithSeam(lockPath, unloadableFfi)).toEqual({
      status: "unsupported",
      detail: "dlopen refused",
    });

    const neverCreatedOnFfiFail = join(dir, "ffi-fail-never-created.lock");
    expect(
      takeWithSeam(neverCreatedOnFfiFail, {
        platform: "linux",
        readFilesystemType: () => 0xef53,
        ...unloadableFfi,
      }),
    ).toEqual({
      status: "unsupported",
      detail: "dlopen refused",
    });
    expect(existsSync(neverCreatedOnFfiFail)).toBe(false);

    const failingFcntl = {
      loadFfi: () => ({
        ok: true as const,
        calls: {
          fcntl: () => -1,
          errno: () => 5,
        },
      }),
    };
    const failedCheck = checkWithSeam(lockPath, failingFcntl);
    expect(failedCheck).toEqual({
      status: "unsupported",
      detail: "errno-5",
    });

    const failingRead = {
      readBytes: () => {
        const error: Error & { code?: string } = new Error("I/O error");
        error.code = "EIO";
        throw error;
      },
    };
    const probePath = join(dir, "fd-probe.txt");
    writeFileSync(probePath, "probe", { mode: 0o600 });
    const baselineFd = openSync(probePath, "r");
    closeSync(baselineFd);

    expect(checkWithSeam(lockPath, failingRead)).toEqual({
      status: "unusable",
      cause: "cannot-open",
      detail: "EIO",
    });
    const afterCheckFd = openSync(probePath, "r");
    closeSync(afterCheckFd);
    expect(afterCheckFd).toBe(baselineFd);

    expect(takeWithSeam(lockPath, failingRead)).toEqual({
      status: "unusable",
      cause: "cannot-open",
      detail: "EIO",
    });
    const afterTakeFd = openSync(probePath, "r");
    closeSync(afterTakeFd);
    expect(afterTakeFd).toBe(baselineFd);

    const otherPlatformPath = join(dir, "win.lock");
    expect(takeWithSeam(otherPlatformPath, { platform: "win32" })).toEqual({
      status: "unsupported",
      detail: "File locks are supported only on macOS and Linux (got win32).",
    });
    expect(existsSync(otherPlatformPath)).toBe(false);
    expect(checkWithSeam(otherPlatformPath, { platform: "win32" })).toEqual({
      status: "unsupported",
      detail: "File locks are supported only on macOS and Linux (got win32).",
    });
  });

  test("check answers held when a take locks and marks an empty file before the mark read", () => {
    const dir = privateDir("file-lock-check-order-");
    const lockPath = join(dir, "unmarked.lock");
    writeFileSync(lockPath, "", { mode: 0o600 });

    let taken: TakeFileLockResult | undefined;
    try {
      const checked = checkWithSeam(lockPath, {
        readBytes(fd, buffer) {
          taken ??= takeFileLock(lockPath);
          return readSync(fd, buffer, 0, buffer.length, 0);
        },
      });
      expect(taken?.status).toBe("taken");
      expect(checked).toEqual({ status: "held" });
      if (taken?.status === "taken") expect(taken.lock.stillHeld()).toBe(true);
    } finally {
      if (taken?.status === "taken") taken.lock.release();
    }
  });

  test("check answers unusable replaced when the file is unlinked or replaced after the lock query", () => {
    const dir = privateDir("file-lock-check-swap-");
    const loaded = loadPlatformFfi(process.platform === "darwin");
    expect(loaded.ok).toBe(true);
    if (!loaded.ok) return;

    const probePath = join(dir, "fd-probe.txt");
    writeFileSync(probePath, "probe", { mode: 0o600 });
    const baselineFd = openSync(probePath, "r");
    closeSync(baselineFd);

    const unlinkPath = join(dir, "unlink-after-query.lock");
    const initialUnlink = takeFileLock(unlinkPath);
    expect(initialUnlink.status).toBe("taken");
    if (initialUnlink.status === "taken") initialUnlink.lock.release();

    let unlinked = false;
    const unlinkCalls: FileLockFfiCalls = {
      fcntl(fd, command, buffer) {
        const result = loaded.calls.fcntl(fd, command, buffer);
        if (!unlinked) {
          unlinked = true;
          unlinkSync(unlinkPath);
        }
        return result;
      },
      errno: loaded.calls.errno,
    };
    expect(
      checkWithSeam(unlinkPath, {
        loadFfi: () => ({ ok: true, calls: unlinkCalls }),
      }),
    ).toEqual({ status: "unusable", cause: "replaced" });
    const afterUnlinkFd = openSync(probePath, "r");
    closeSync(afterUnlinkFd);
    expect(afterUnlinkFd).toBe(baselineFd);

    const replacePath = join(dir, "replace-after-query.lock");
    const initialReplace = takeFileLock(replacePath);
    expect(initialReplace.status).toBe("taken");
    if (initialReplace.status === "taken") initialReplace.lock.release();

    let replacement: TakeFileLockResult | undefined;
    try {
      const replaceCalls: FileLockFfiCalls = {
        fcntl(fd, command, buffer) {
          const result = loaded.calls.fcntl(fd, command, buffer);
          if (replacement === undefined) {
            unlinkSync(replacePath);
            replacement = takeFileLock(replacePath);
          }
          return result;
        },
        errno: loaded.calls.errno,
      };
      expect(
        checkWithSeam(replacePath, {
          loadFfi: () => ({ ok: true, calls: replaceCalls }),
        }),
      ).toEqual({ status: "unusable", cause: "replaced" });
      expect(replacement?.status).toBe("taken");
      if (replacement?.status === "taken")
        expect(replacement.lock.stillHeld()).toBe(true);
    } finally {
      if (replacement?.status === "taken") replacement.lock.release();
    }
    const afterReplaceFd = openSync(probePath, "r");
    closeSync(afterReplaceFd);
    expect(afterReplaceFd).toBe(baselineFd);
  });

  if (process.platform === "linux") {
    test("take answers unsupported on Linux when fcntl fails with an error other than EAGAIN or EACCES", () => {
      const dir = privateDir("file-lock-linux-fcntl-");
      const lockPath = join(dir, "fcntl-fail.lock");
      const probePath = join(dir, "fd-probe.txt");
      writeFileSync(probePath, "probe", { mode: 0o600 });
      const baselineFd = openSync(probePath, "r");
      closeSync(baselineFd);

      expect(
        takeWithSeam(lockPath, {
          loadFfi: () => ({
            ok: true,
            calls: {
              fcntl: () => -1,
              errno: () => 5,
            },
          }),
        }),
      ).toEqual({ status: "unsupported", detail: "errno-5" });
      const afterKnownFd = openSync(probePath, "r");
      closeSync(afterKnownFd);
      expect(afterKnownFd).toBe(baselineFd);

      expect(
        takeWithSeam(lockPath, {
          loadFfi: () => ({
            ok: true,
            calls: {
              fcntl: () => -1,
              errno: () => undefined,
            },
          }),
        }),
      ).toEqual({ status: "unsupported", detail: "errno-unknown" });
      const afterUnknownFd = openSync(probePath, "r");
      closeSync(afterUnknownFd);
      expect(afterUnknownFd).toBe(baselineFd);
    });
  } else {
    test(`take Linux fcntl error test UNPROVED on ${process.platform}: requires Linux OFD lock flags`, () => {
      expect(process.platform).not.toBe("linux");
    });
  }

  test("take answers unusable replaced when the file is unlinked or replaced before stamping", () => {
    const dir = privateDir("file-lock-take-stamp-path-");
    const probePath = join(dir, "fd-probe.txt");
    writeFileSync(probePath, "probe", { mode: 0o600 });
    const baselineFd = openSync(probePath, "r");
    closeSync(baselineFd);

    const unlinkPath = join(dir, "unlink-before-stamp.lock");
    let unlinked = false;
    expect(
      takeWithSeam(unlinkPath, {
        fstatFile(fd) {
          if (!unlinked) {
            unlinked = true;
            unlinkSync(unlinkPath);
          }
          return fstatSync(fd);
        },
      }),
    ).toEqual({ status: "unusable", cause: "replaced" });
    const afterUnlinkFd = openSync(probePath, "r");
    closeSync(afterUnlinkFd);
    expect(afterUnlinkFd).toBe(baselineFd);

    const swapPath = join(dir, "swap-before-stamp.lock");
    const freshPath = join(dir, "fresh-before-stamp.lock");
    writeFileSync(freshPath, "", { mode: 0o600 });
    let swapped = false;
    expect(
      takeWithSeam(swapPath, {
        fstatFile(fd) {
          if (!swapped) {
            swapped = true;
            renameSync(freshPath, swapPath);
          }
          return fstatSync(fd);
        },
      }),
    ).toEqual({ status: "unusable", cause: "replaced" });
    const afterSwapFd = openSync(probePath, "r");
    closeSync(afterSwapFd);
    expect(afterSwapFd).toBe(baselineFd);
  });

  test("take and check refuse a symbolic link folder and a private folder owned by another user", () => {
    const dir = privateDir("file-lock-folder-guards-");

    const realFolder = join(dir, "real-folder");
    mkdirSync(realFolder, { mode: 0o700 });
    chmodSync(realFolder, 0o700);
    const linkedFolder = join(dir, "linked-folder");
    symlinkSync(realFolder, linkedFolder);
    const linkedLock = join(linkedFolder, "item.lock");
    expect(takeFileLock(linkedLock)).toEqual({
      status: "unusable",
      cause: "folder-not-private",
    });
    expect(checkFileLock(linkedLock)).toEqual({
      status: "unusable",
      cause: "folder-not-private",
    });

    const plainFile = join(dir, "plain-file");
    writeFileSync(plainFile, "", { mode: 0o600 });
    const underFileLock = join(plainFile, "item.lock");
    expect(takeFileLock(underFileLock)).toEqual({
      status: "unusable",
      cause: "folder-not-private",
    });
    expect(checkFileLock(underFileLock)).toEqual({
      status: "unusable",
      cause: "folder-not-private",
    });

    const foreignPrivateDir =
      process.platform === "darwin"
        ? join("/", "private", "var", "root")
        : join("/", "root");
    const foreignStats = lstatSync(foreignPrivateDir);
    expect(foreignStats.isDirectory()).toBe(true);
    expect(foreignStats.uid).not.toBe(process.getuid?.());
    expect(foreignStats.mode & 0o077).toBe(0);
    const foreignLock = join(foreignPrivateDir, "item.lock");
    expect(takeFileLock(foreignLock)).toEqual({
      status: "unusable",
      cause: "folder-not-private",
    });
    expect(checkFileLock(foreignLock)).toEqual({
      status: "unusable",
      cause: "folder-not-private",
    });
  });

  test("generated class of what is at the path: take and check agree and only a plain private own-marked file is taken, held, or free", async () => {
    const dir = privateDir("file-lock-class-");

    const plainTarget = join(dir, "plain-target");
    writeFileSync(plainTarget, "target", { mode: 0o600 });
    const fifoTarget = join(dir, "fifo-target");
    await makeFifo(fifoTarget);

    const stamped = join(dir, "stamped.lock");
    expect(statusTag(takeFileLock(stamped))).toBe("taken");

    const copied = join(dir, "copied-stamp.lock");
    copyFileSync(stamped, copied);
    chmodSync(copied, 0o600);

    const empty = join(dir, "empty-file.lock");
    writeFileSync(empty, "", { mode: 0o600 });

    const foreign = join(dir, "foreign-text.lock");
    writeFileSync(foreign, "not a lock\n", { mode: 0o600 });

    const symToFile = join(dir, "sym-file.lock");
    symlinkSync(plainTarget, symToFile);

    const symDangling = join(dir, "sym-dangling.lock");
    symlinkSync(join(dir, "does-not-exist"), symDangling);

    const symToFifo = join(dir, "sym-fifo.lock");
    symlinkSync(fifoTarget, symToFifo);

    const hardLink = join(dir, "hard-link.lock");
    linkSync(plainTarget, hardLink);

    const fifo = join(dir, "class-fifo.lock");
    await makeFifo(fifo);

    const socketPath = join(dir, "class-sock.lock");
    const server = Bun.listen({ unix: socketPath, socket: { data() {} } });
    try {
      chmodSync(socketPath, 0o600);

      const subDir = join(dir, "sub-dir.lock");
      mkdirSync(subDir, { mode: 0o700 });

      const wrongModes = [0o640, 0o604, 0o644, 0o666].map((mode) => {
        const path = join(dir, `mode-${mode.toString(8)}.lock`);
        expect(statusTag(takeFileLock(path))).toBe("taken");
        chmodSync(path, mode);
        return {
          name: `mode 0${mode.toString(8)}`,
          path,
          take: "unusable:wrong-mode",
          check: "unusable:wrong-mode",
        };
      });

      const unreadable = join(dir, "mode-000.lock");
      writeFileSync(unreadable, "", { mode: 0o600 });
      chmodSync(unreadable, 0o000);

      const openFolder755 = join(dir, "open-755");
      mkdirSync(openFolder755, { mode: 0o755 });
      chmodSync(openFolder755, 0o755);

      const openFolder770 = join(dir, "open-770");
      mkdirSync(openFolder770, { mode: 0o770 });
      chmodSync(openFolder770, 0o770);

      const cases: readonly {
        readonly name: string;
        readonly path: string;
        readonly take: string;
        readonly check: string;
      }[] = [
        {
          name: "plain private stamped",
          path: stamped,
          take: "taken",
          check: "free",
        },
        {
          name: "missing path",
          path: join(dir, "brand-new.lock"),
          take: "taken",
          check: "missing",
        },
        {
          name: "empty plain file",
          path: empty,
          take: "taken",
          check: "unusable:replaced",
        },
        {
          name: "copied stamp",
          path: copied,
          take: "unusable:replaced",
          check: "unusable:replaced",
        },
        {
          name: "foreign text",
          path: foreign,
          take: "unusable:replaced",
          check: "unusable:replaced",
        },
        {
          name: "symlink to file",
          path: symToFile,
          take: "unusable:link",
          check: "unusable:link",
        },
        {
          name: "dangling symlink",
          path: symDangling,
          take: "unusable:link",
          check: "unusable:link",
        },
        {
          name: "symlink to fifo",
          path: symToFifo,
          take: "unusable:link",
          check: "unusable:link",
        },
        {
          name: "hard link",
          path: hardLink,
          take: "unusable:link",
          check: "unusable:link",
        },
        {
          name: "named pipe",
          path: fifo,
          take: "unusable:not-a-plain-file",
          check: "unusable:not-a-plain-file",
        },
        {
          name: "unix socket",
          path: socketPath,
          take: "unusable:not-a-plain-file",
          check: "unusable:not-a-plain-file",
        },
        {
          name: "directory",
          path: subDir,
          take: "unusable:not-a-plain-file",
          check: "unusable:not-a-plain-file",
        },
        ...wrongModes,
        {
          name: "mode 0000",
          path: unreadable,
          take: "unusable:cannot-open",
          check: "unusable:cannot-open",
        },
        {
          name: "folder 0755",
          path: join(openFolder755, "x.lock"),
          take: "unusable:folder-not-private",
          check: "unusable:folder-not-private",
        },
        {
          name: "folder 0770",
          path: join(openFolder770, "x.lock"),
          take: "unusable:folder-not-private",
          check: "unusable:folder-not-private",
        },
        {
          name: "missing folder",
          path: join(dir, "no-such-folder", "x.lock"),
          take: "unusable:cannot-open",
          check: "unusable:cannot-open",
        },
      ];

      for (const entry of cases) {
        const checked = statusTag(checkFileLock(entry.path));
        const taken = statusTag(takeFileLock(entry.path));
        expect({ name: entry.name, check: checked, take: taken }).toEqual({
          name: entry.name,
          check: entry.check,
          take: entry.take,
        });
      }
    } finally {
      server.stop(true);
    }
  }, 50_000);

  test("full hold, check, kill, and retake round runs from a bun build --compile binary", async () => {
    const dir = privateDir("file-lock-compiled-");
    const binaryPath = join(dir, "file-lock-compiled");
    const built = await spawnBounded([
      process.execPath,
      "build",
      workerPath,
      "--compile",
      "--outfile",
      binaryPath,
    ]);
    expect(built.exit).toBe(0);

    const ran = await spawnBounded([binaryPath, "compiled-round", dir]);
    expect(ran.exit).toBe(0);
    const report: unknown = JSON.parse(ran.stdout.trim());
    expect(report).toEqual({
      isCompiled: true,
      heldCheck: "held",
      heldTake: "held",
      freeCheck: "free",
      retaken: "taken",
      stillBefore: true,
      stillAfter: false,
      finalCheck: "free",
    });
  }, 60_000);
});

export type PublicFileLockTypes = readonly [
  FileLockCause,
  HeldFileLock,
  TakeFileLockResult,
  CheckFileLockResult,
];
