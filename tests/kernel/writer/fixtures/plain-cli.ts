import { runProcess } from "../../../../kernel/src/kernel/index.ts";
import { plainCli } from "../plain-commands.ts";

const [renderer = "", ...argv] = process.argv.slice(2);
const { contract, setup } = plainCli(renderer === "with");
await runProcess(contract, setup)(argv);
