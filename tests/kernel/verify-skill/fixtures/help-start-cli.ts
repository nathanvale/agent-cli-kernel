import {
  command,
  commonCauses,
  contractFor,
  emptyInput,
  runProcess,
  unchangedEffects,
} from "agent-cli-kernel";

const list = command({
  identity: "helper-target.list",
  route: ["list"],
  summary: "List entries.",
  input: emptyInput,
  capabilities: {},
  run: (_input, context) =>
    context.result(
      {
        commandIdentity: "helper-target.list",
        causeCode: "SUCCESS_UNCHANGED",
      },
      {
        message: "Listed.",
        data: { entries: [] },
        effects: unchangedEffects,
      },
    ),
});

await runProcess(
  contractFor({
    cli: "helper-target",
    help: {
      summary: "Manage helper target entries with deterministic output.",
      agentStart: {
        note: "Read the shipped skill before running changing commands.",
        commands: [
          {
            command: "helper-target --discover --json",
            summary: "Inspect every command and its effect class.",
          },
          {
            command: "helper-target list --json",
            summary: "List entries as one machine-readable envelope.",
          },
        ],
      },
    },
    commands: [list],
    causes: commonCauses,
    installedAddons: [],
  }),
)(process.argv.slice(2));
