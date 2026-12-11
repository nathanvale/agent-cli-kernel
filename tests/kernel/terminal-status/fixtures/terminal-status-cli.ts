import { programsAddon } from "../../../../kernel/src/addons/programs/index.ts";
import { runProcess } from "../../../../kernel/src/kernel/index.ts";
import {
  decliningApproval,
  tallyContract,
} from "../terminal-status-contract.ts";

await runProcess(tallyContract({ kind: "success" }), {
  addons: { programs: programsAddon(), approval: decliningApproval },
})(process.argv.slice(2));
