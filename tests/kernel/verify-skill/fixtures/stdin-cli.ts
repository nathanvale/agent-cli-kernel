import { processRunner } from "../../../../skills/verify-cli/process-runner.ts";

const ran = await processRunner(process.env).spawn(
  [
    "-e",
    "const seen = require('node:fs').fstatSync(0); process.stdout.write(seen.isFIFO() ? 'pipe' : seen.isCharacterDevice() ? 'device' : 'other');",
  ],
  process.cwd(),
  10_000,
);
process.stdout.write(ran.stdout);
