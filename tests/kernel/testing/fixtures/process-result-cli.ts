import {
  command,
  commonCauses,
  contractFor,
  emptyInput,
  runProcess,
  unchangedEffects,
} from "agent-cli-kernel";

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
        effects: unchangedEffects,
      },
    ),
});

export const processResultContract = contractFor({
  cli: "probe",
  commands: [status],
});

if (import.meta.main)
  await runProcess(processResultContract)(process.argv.slice(2));
