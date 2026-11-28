import {
  command,
  commonCauses,
  contractFor,
  runProcess,
} from "agent-cli-kernel";

const emptyInput = {
  arguments: [],
  options: [],
  constraints: [],
  deadlineSupported: true,
  additionalArguments: false,
  additionalOptions: false,
} as const;

const unchanged = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

const status = command({
  identity: "probe.status",
  route: ["status"],
  summary: "Report probe status.",
  input: emptyInput,
  capabilities: {},
  run: (_input, context) =>
    context.result(
      {
        commandIdentity: "probe.status",
        causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
      },
      {
        message: "Probe is ready.",
        data: { ready: true },
        effects: unchanged,
      },
    ),
});

export const processResultContract = contractFor({
  cli: "probe",
  commands: [status],
});

if (import.meta.main)
  await runProcess(processResultContract)(process.argv.slice(2));
