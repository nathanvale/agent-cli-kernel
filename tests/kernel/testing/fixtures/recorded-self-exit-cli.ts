import { writeSync } from "node:fs";
import { runProcessRecorded } from "agent-cli-kernel/testing";
import { recordedParityContract } from "./recorded-parity-cli.ts";

function listenerCounts() {
  return {
    uncaughtException: process.listenerCount("uncaughtException"),
    unhandledRejection: process.listenerCount("unhandledRejection"),
    SIGINT: process.listenerCount("SIGINT"),
    SIGTERM: process.listenerCount("SIGTERM"),
    stdoutError: process.stdout.listenerCount("error"),
    stderrError: process.stderr.listenerCount("error"),
  };
}

const tripped: string[] = [];
const realExit = process.exit.bind(process);

process.exit = function guardedExit(code?: number | string | null): never {
  tripped.push(`exit:${String(code)}`);
  writeSync(2, `process.exit was called with ${String(code)}\n`);
  return realExit(code);
};

process.stdout.write = function guardedStdoutWrite(): boolean {
  tripped.push("stdout.write");
  throw new Error("process.stdout.write was called during runProcessRecorded");
};

process.stderr.write = function guardedStderrWrite(): boolean {
  tripped.push("stderr.write");
  throw new Error("process.stderr.write was called during runProcessRecorded");
};

const exitCodeBefore = process.exitCode;
const listenersBefore = listenerCounts();

const run = runProcessRecorded(recordedParityContract);
const ok = await run(["list"], { env: { COLUMNS: "80", NO_OSC_STATUS: "1" } });
const refused = await run(["show", "--id", "missing"], {
  env: { COLUMNS: "80", NO_OSC_STATUS: "1" },
});
const withStatus = await run(["list"], {
  env: { COLUMNS: "80" },
  stderrIsTerminal: true,
});

const exitCodeAfter = process.exitCode;
const listenersAfter = listenerCounts();

writeSync(
  1,
  `${JSON.stringify({
    tripped,
    exitCodeUnchanged: exitCodeBefore === exitCodeAfter,
    exitCodeAfter: exitCodeAfter ?? null,
    listenersUnchanged:
      JSON.stringify(listenersBefore) === JSON.stringify(listenersAfter),
    okExit: ok.exitCode,
    refusedExit: refused.exitCode,
    statusHasOsc: withStatus.stderr.includes("\u001b]7501;"),
  })}\n`,
);
