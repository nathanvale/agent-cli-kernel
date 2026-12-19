import type { ProgramResult } from "../../kernel/index.ts";
import { errorCode } from "../../shared/error-code.ts";

export function startFailureResult(
  program: string,
  error: unknown,
): ProgramResult | undefined {
  const code = errorCode(error);
  if (code === undefined) return undefined;
  return Object.freeze({
    kind: "not-started",
    program,
    code,
    message:
      error instanceof Error
        ? error.message
        : `Program ${program} could not start (${code}).`,
  });
}
