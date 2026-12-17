import { runProcess } from "../../../../kernel/src/kernel/index.ts";
import { plainRepairContract } from "../plain-repair-commands.ts";

await runProcess(plainRepairContract(), {})(process.argv.slice(2));
