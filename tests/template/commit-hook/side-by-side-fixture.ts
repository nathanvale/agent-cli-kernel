import { readFileSync } from "node:fs";
import { processGroupOf } from "../../support/process.ts";
import { signalIfPresent } from "../../support/signal.ts";

export function recordPid(pid: "$!" | "$$"): string {
  return `echo "pid ${pid} $(perl -e 'print getpgrp(0)')" >> "$LEDGER"`;
}

export function stopRecorded({ ledger }: { readonly ledger: string }): {
  pids: number;
  alive: number[];
} {
  const recorded = [
    ...readFileSync(ledger, "utf8").matchAll(/^pid (\d+) (\d+)$/gm),
  ].map(([, pid, group]) => [Number(pid), Number(group)] as const);
  return {
    pids: recorded.length,
    alive: recorded
      .filter(
        ([pid, group]) =>
          processGroupOf(pid) === group && signalIfPresent(pid, "SIGKILL"),
      )
      .map(([pid]) => pid),
  };
}
