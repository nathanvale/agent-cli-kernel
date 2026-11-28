import type { StateAddonDescriptor } from "../../../kernel/src/kernel/state-seam.ts";
import { createStateAddon } from "../../../kernel/src/kernel/state-seam.ts";
export {
  emptyInput,
  stationDefaults as stationWords,
  unchangedEffects as unchanged,
} from "../../../kernel/src/kernel/index.ts";
export const repairWords = {
  discovery: "Correct the invocation using this command's discovery.",
  inspect:
    "Inspect the command, its input and independently observable resource before a new run.",
} as const;
export const refusedHandoff = {
  outcome: "refused",
  transactionState: "unchanged",
  failureClass: "domain",
  exitCode: 3,
  retryable: false,
  guidance: "handoff",
} as const;

export function inertState(cli: string): StateAddonDescriptor {
  return createStateAddon((issuer) => ({
    ifNoResult: issuer.ifNoResult({
      kind: "command",
      command: `${cli}.pending`,
      args: [],
    }),
    attach() {
      throw new Error("This case never attaches state.");
    },
  }));
}
