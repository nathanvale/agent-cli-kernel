import { written } from "../../../../skills/verify-cli/verify.ts";

await written({ stream: "stdout", text: `${"x".repeat(4_000_000)}\n` });
await written({ stream: "stderr", text: "after the closed pipe\n" });
process.exit(3);
