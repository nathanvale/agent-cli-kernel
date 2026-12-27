import { afterAll } from "bun:test";

const lateFailureWaitMilliseconds = 1_000;
const realSetTimeout = globalThis.setTimeout;

async function guardLateFailures(): Promise<void> {
  const settled = Promise.withResolvers<void>();
  realSetTimeout(settled.resolve, lateFailureWaitMilliseconds);
  await settled.promise;
  const exitCode = process.exitCode;
  if (exitCode !== undefined && exitCode !== null && exitCode !== 0)
    throw new Error(
      `Late failure guard: a test left process.exitCode set to ${String(exitCode)}. Repair: avoid setting process.exitCode in tests; fail with an assertion or throw instead.`,
    );
}

afterAll(guardLateFailures, { timeout: lateFailureWaitMilliseconds + 1_000 });
