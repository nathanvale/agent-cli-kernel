import { appendFileSync } from "node:fs";
import { spawnBounded } from "../../kernel-repair/swarm-process.ts";

const ledger = process.argv[2] ?? "group-ledger";
appendFileSync(ledger, `pid ${String(process.pid)}\n`);
void spawnBounded(
  [
    "/bin/sh",
    "-c",
    'echo "grandchild $$" >>"$0"; echo ready >>"$0"; exec /bin/sleep 30',
    ledger,
  ],
  { boundMilliseconds: 30_000 },
);
setTimeout(() => process.exit(0), 30_000);
