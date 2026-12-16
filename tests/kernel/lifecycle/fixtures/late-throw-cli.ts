import {
  command,
  contractFor,
  runInProcess,
} from "../../../../kernel/src/kernel/index.ts";

const none = {
  arguments: [],
  options: [],
  constraints: [],
  deadlineSupported: false,
  additionalArguments: false,
  additionalOptions: false,
} as const;
const empty = {
  completed: [],
  remaining: [],
  uncertain: [],
  inventoryComplete: true,
} as const;

const read = command({
  identity: "late.read",
  route: ["read"],
  summary: "Read late data.",
  input: none,
  capabilities: {},
  run: (_input, context) =>
    context.result(
      { commandIdentity: "late.read", causeCode: "SUCCESS_UNCHANGED" },
      { message: "Read.", data: null, effects: empty },
    ),
});

const contract = contractFor({ cli: "late", commands: [read] });
const realExit = process.exit.bind(process);
process.exit = function guardedExit(code?: number | string | null): never {
  process.stderr.write("process.exit was called\n");
  return realExit(code);
};

const late = process.argv[2] ?? "error";
const ran = await runInProcess(
  contract,
  late === "heard"
    ? {
        onCrash: (error) => {
          process.stderr.write(
            `onCrash heard ${error instanceof Error ? error.message : "a value"}\n`,
          );
        },
      }
    : {},
)(["read"]);
process.stdout.write(
  `${ran.kind} ${ran.kind === "stopped" ? ran.signal : String(ran.exitCode)}\n`,
);
setTimeout(() => {
  if (late === "rejection") void Promise.reject(new Error("late rejection"));
  else throw new Error("late error");
}, 0);
