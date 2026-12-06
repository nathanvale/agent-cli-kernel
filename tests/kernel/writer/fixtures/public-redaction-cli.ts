import { runProcess } from "../../../../kernel/src/kernel/index.ts";
import {
  publicRedactionContract,
  publicRedactionSetup,
} from "../public-redaction-commands.ts";

const argv = process.argv.slice(2);
const enabled = process.env.PUBLIC_REDACTION !== "off";
const contract = publicRedactionContract(process.env);
const setup = publicRedactionSetup({
  environment: process.env,
  argv,
  enabled,
});
await runProcess(contract, setup)(argv);
