import { runProcess } from "agent-cli-kernel";
import { processResultContract } from "./process-result-cli.ts";

process.stderr.write("STRAY\n");
await runProcess(processResultContract)(process.argv.slice(2));
