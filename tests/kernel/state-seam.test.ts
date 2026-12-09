import type { CommandResult } from "../../kernel/src/kernel/index.ts";
import { expect, test } from "bun:test";
import { contractFor, command } from "../../kernel/src/kernel/index.ts";
import type { EffectTransaction } from "../../kernel/src/kernel/index.ts";
import {
  attachState,
  attachedRunCount,
  closeAtDeadline,
  createStateAddon,
  hasOpenTransaction,
  issuedProof,
  issuedSuperseded,
  knownProof,
} from "../../kernel/src/kernel/state-seam.ts";
import { deferred, until } from "./lifecycle/recording-host.ts";
import { emptyInput, unchanged } from "./kernel-repair/shapes.ts";

test("a declared installed name or arbitrary host callback cannot acquire the state issuer", () => {
  let called = false;
  expect(() => {
    Reflect.apply(contractFor, undefined, [
      {
        cli: "specimen",
        installedAddons: ["state"],
        commands() {
          called = true;
          return [];
        },
      },
    ]);
  }).toThrow("Host callbacks never receive a state issuer");
  expect(called).toBe(false);
  expect(() =>
    contractFor({ cli: "specimen", installedAddons: ["state"], commands: [] }),
  ).toThrow("descriptor created by contractFor.stateAddon");
  expect(() => {
    Reflect.apply(contractFor, undefined, [
      {
        cli: "specimen",
        installedAddons: ["state"],
        state: { name: "state" },
        commands: [],
      },
    ]);
  }).toThrow("descriptor created by contractFor.stateAddon");
});

test("a handler cannot return a cloned result or a prior invocation with reused run text", async () => {
  let previous: CommandResult<"specimen.read"> | undefined;
  let copy = false;
  const read = command({
    identity: "specimen.read",
    route: ["read"],
    summary: "Read.",
    input: emptyInput,
    capabilities: {},
    run: (_input, context) => {
      if (previous) return copy ? { ...previous } : previous;
      const result = context.result(
        { commandIdentity: "specimen.read", causeCode: "SUCCESS_UNCHANGED" },
        {
          message: "Read.",
          data: null,
          effects: unchanged,
        },
      );
      previous = result;
      return result;
    },
  });
  const contract = contractFor({ cli: "specimen", commands: [read] });
  const first = await contract.execute("specimen.read", [], "same-text");
  expect(first.ok).toBe(true);
  if (!first.ok) throw new Error("Expected initial handler result.");
  const other = contractFor({ cli: "specimen", commands: [read] });
  expect(await other.buildResult(first.value)).toMatchObject({
    ok: false,
    path: "result",
  });
  expect((await contract.buildResult(first.value)).ok).toBe(true);
  expect(
    await contract.execute("specimen.read", [], "same-text"),
  ).toMatchObject({ ok: false, path: "result" });
  copy = true;
  expect(
    await contract.execute("specimen.read", [], "same-text"),
  ).toMatchObject({ ok: false, path: "result" });
});

function recordingState() {
  const descriptor = createStateAddon((issuer) => ({
    ifNoResult: issuer.ifNoResult({
      kind: "command",
      command: "specimen.pending",
      args: [],
    }),
    attach: (runId) => ({
      transaction: async (work) => {
        await work({
          record: (effect, operation) =>
            operation(
              issuer.recordedEffect(runId, effect, (_runId, _effect, begin) =>
                begin(),
              ),
            ),
          notNeeded: () => Promise.resolve(),
        });
        throw new Error("The test transaction proves nothing.");
      },
    }),
  }));
  const attached = attachState(descriptor, "run-1", ["specimen.note"]);
  if (!attached) throw new Error("The state did not attach.");
  return { descriptor, attached };
}

function messageOf(settled: Promise<unknown>): Promise<string> {
  return settled.then(
    () => "recorded",
    (error: unknown) =>
      error instanceof Error ? error.message : "not an Error",
  );
}

const note = () => Promise.resolve("noted");
const confirmed = () => Promise.resolve(true);

test("a transaction still open after its handler returns cannot record an effect", async () => {
  const { attached } = recordingState();
  const open = deferred();
  const recorded = attached.capability.transaction(async (transaction) => {
    await open.promise;
    await transaction.record("specimen.note", note, confirmed);
  });
  attached.close();
  attached.forget();
  open.resolve();
  expect(await messageOf(recorded)).toBe(
    "The state capability closed when the handler returned.",
  );
});

async function keptRecord(
  attached: ReturnType<typeof recordingState>["attached"],
): Promise<EffectTransaction<"specimen.note">> {
  let kept: EffectTransaction<"specimen.note"> | undefined;
  expect(
    await messageOf(
      attached.capability.transaction((transaction) => {
        kept = transaction;
        return Promise.resolve();
      }),
    ),
  ).toBe("The test transaction proves nothing.");
  if (!kept) throw new Error("The transaction kept no record.");
  return kept;
}

function outsideTheRun(transaction: EffectTransaction<"specimen.note">) {
  return messageOf(
    Promise.resolve().then(() =>
      transaction.record("specimen.note", note, confirmed),
    ),
  );
}

const outsideRefusal = "A recorded effect requires the active attached run.";

test("a record inside its open run's transaction records its effect", async () => {
  const { attached } = recordingState();
  const recorded: string[] = [];
  await messageOf(
    attached.capability.transaction(async (transaction) => {
      recorded.push(await transaction.record("specimen.note", note, confirmed));
    }),
  );
  expect(recorded).toEqual(["noted"]);
});

test("a record kept past its forgotten run and called outside the run cannot record an effect", async () => {
  const { attached } = recordingState();
  const kept = await keptRecord(attached);
  attached.close();
  attached.forget();
  expect(await outsideTheRun(kept)).toBe(outsideRefusal);
});

test("a record kept past its forgotten run cannot record under the run that reused its identity", async () => {
  const { descriptor, attached } = recordingState();
  const kept = await keptRecord(attached);
  attached.close();
  attached.forget();
  expect(attachState(descriptor, "run-1", ["specimen.note"])).toBeDefined();
  expect(await outsideTheRun(kept)).toBe(outsideRefusal);
});

test("a record called outside its run's transaction cannot record an effect, even while the run is open", async () => {
  const { attached } = recordingState();
  const kept = await keptRecord(attached);
  expect(await outsideTheRun(kept)).toBe(outsideRefusal);
});

test("a refused reuse keeps the live run's proof as its trusted summary but refuses it as a result", async () => {
  const descriptor = createStateAddon((issuer) => ({
    ifNoResult: issuer.ifNoResult({
      kind: "command",
      command: "specimen.pending",
      args: [],
    }),
    attach: (runId) => ({
      transaction: async (work) => {
        await work({
          record: () => Promise.reject(new Error("Not recorded here.")),
          notNeeded: () => Promise.reject(new Error("Not recorded here.")),
        });
        return issuer.transactionProof(runId, {
          transactionState: "unchanged",
          effects: unchanged,
        });
      },
    }),
  }));
  const attached = attachState(descriptor, "run-1", ["specimen.note"]);
  if (!attached) throw new Error("The state did not attach.");
  const proof = await attached.capability.transaction(() => Promise.resolve());
  expect(issuedProof("run-1", descriptor)).toBe(proof);
  expect(knownProof(proof, "run-1", descriptor)).toBe(true);
  expect(attachState(descriptor, "run-1", ["specimen.note"])).toBeUndefined();
  expect(issuedProof("run-1", descriptor)).toBe(proof);
  expect(knownProof(proof, "run-1", descriptor)).toBe(false);
});

test("a run whose transaction is still running stays live after its handler returns, so no other run can take its identity", async () => {
  const { descriptor, attached } = recordingState();
  const open = deferred();
  const running = attached.capability.transaction(async () => {
    await open.promise;
  });
  attached.close();
  attached.forget();
  expect(attachedRunCount(descriptor)).toBe(1);
  expect(attachState(descriptor, "run-1", ["specimen.note"])).toBeUndefined();
  open.resolve();
  expect(await messageOf(running)).toBe("The test transaction proves nothing.");
  expect(await until(() => attachedRunCount(descriptor) === 0)).toBe(true);
  expect(attachState(descriptor, "run-1", ["specimen.note"])).toBeDefined();
});

test("a late callback in a forgotten run's context cannot record under the run that reused its identity", async () => {
  const { descriptor, attached } = recordingState();
  const later = deferred();
  const late: Promise<string>[] = [];
  expect(
    await messageOf(
      attached.capability.transaction((transaction) => {
        late.push(
          messageOf(
            later.promise.then(() =>
              transaction.record("specimen.note", note, confirmed),
            ),
          ),
        );
        return Promise.resolve();
      }),
    ),
  ).toBe("The test transaction proves nothing.");
  attached.close();
  attached.forget();
  expect(await until(() => attachedRunCount(descriptor) === 0)).toBe(true);
  expect(attachState(descriptor, "run-1", ["specimen.note"])).toBeDefined();
  later.resolve();
  const [callback] = late;
  if (!callback) throw new Error("The transaction scheduled no callback.");
  expect(await callback).toBe(
    "The state capability closed when the handler returned.",
  );
});

test("an attachment's forget never removes a later attachment of the same identity", () => {
  const { descriptor, attached } = recordingState();
  attached.forget();
  expect(attachedRunCount(descriptor)).toBe(0);
  const later = attachState(descriptor, "run-1", ["specimen.note"]);
  expect(later).toBeDefined();
  attached.forget();
  expect(attachedRunCount(descriptor)).toBe(1);
});

test("attachState passes the kernel command identity to the state add-on", () => {
  let seenCommand: string | undefined;
  const descriptor = createStateAddon((issuer) => ({
    ifNoResult: issuer.ifNoResult({
      kind: "command",
      command: "specimen.pending",
      args: [],
    }),
    attach: (_runId, _effects, commandIdentity) => {
      seenCommand = commandIdentity;
      return {
        transaction: () => Promise.reject(new Error("unused")),
      };
    },
  }));
  expect(
    attachState(descriptor, "run-id", ["specimen.note"], "specimen.write"),
  ).toBeDefined();
  expect(seenCommand).toBe("specimen.write");
});

test("superseded records closed operation ids immediately and requires the active attached run", async () => {
  let leakedIssuer:
    | Parameters<Parameters<typeof createStateAddon>[0]>[0]
    | undefined;
  let seenDuringWork: readonly string[] | undefined;
  const descriptor = createStateAddon((issuer) => {
    leakedIssuer = issuer;
    return {
      ifNoResult: issuer.ifNoResult({
        kind: "command",
        command: "specimen.pending",
        args: [],
      }),
      attach: (runId) => ({
        transaction: async (work) => {
          expect(() => issuer.superseded(runId, "")).toThrow(
            "Invalid superseded operation id.",
          );
          issuer.superseded(runId, "op-b");
          issuer.superseded(runId, "op-a");
          seenDuringWork = issuedSuperseded(runId, descriptor);
          await work({
            record: () => Promise.reject(new Error("Not recorded here.")),
            notNeeded: () => Promise.reject(new Error("Not recorded here.")),
          });
          return issuer.transactionProof(runId, {
            transactionState: "unchanged",
            effects: unchanged,
          });
        },
      }),
    };
  });
  const attached = attachState(descriptor, "run-sup", ["specimen.note"]);
  if (!attached) throw new Error("The state did not attach.");
  expect(() => leakedIssuer?.superseded("run-sup", "op-a")).toThrow(
    "Recording a superseded operation requires the active attached run.",
  );
  await attached.capability.transaction(() => Promise.resolve());
  expect(seenDuringWork).toEqual(["op-a", "op-b"]);
  expect(Object.isFrozen(seenDuringWork)).toBe(true);
});

function catchMessage(call: () => void): string {
  try {
    call();
    return "no-error";
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

test("superseded refuses once the attachment is closed and never runs its commit callback", async () => {
  const closedErrors: string[] = [];
  let commitCalls = 0;
  let recordedWhenFalse: readonly string[] | undefined;
  let recordedWhenTrue: readonly string[] | undefined;
  const gate = deferred();
  const descriptor = createStateAddon((issuer) => ({
    ifNoResult: issuer.ifNoResult({
      kind: "command",
      command: "specimen.pending",
      args: [],
    }),
    attach: (runId) => ({
      transaction: async (work) => {
        issuer.superseded(runId, "op-skip", () => false);
        recordedWhenFalse = issuedSuperseded(runId, descriptor);
        issuer.superseded(runId, "op-kept", () => true);
        recordedWhenTrue = issuedSuperseded(runId, descriptor);
        await gate.promise;
        closedErrors.push(
          catchMessage(() => issuer.superseded(runId, "op-late")),
          catchMessage(() =>
            issuer.superseded(runId, "op-late-commit", () => {
              commitCalls += 1;
              return true;
            }),
          ),
        );
        await work({
          record: () => Promise.reject(new Error("Not recorded here.")),
          notNeeded: () => Promise.reject(new Error("Not recorded here.")),
        });
        return issuer.transactionProof(runId, {
          transactionState: "unchanged",
          effects: unchanged,
        });
      },
    }),
  }));

  const deadlineAttached = attachState(descriptor, "run-dl", ["specimen.note"]);
  if (!deadlineAttached) throw new Error("The state did not attach.");
  const running = deadlineAttached.capability.transaction(() =>
    Promise.resolve(),
  );
  expect(closeAtDeadline("run-dl", descriptor)).toBe(true);
  gate.resolve();
  await running;
  expect(recordedWhenFalse).toBeUndefined();
  expect(recordedWhenTrue).toEqual(["op-kept"]);
  expect(commitCalls).toBe(0);
  expect(closedErrors).toEqual([
    "The state capability closed at the deadline.",
    "The state capability closed at the deadline.",
  ]);
  expect(issuedSuperseded("run-dl", descriptor)).toEqual(["op-kept"]);
  deadlineAttached.forget();
});

test("ifOpen runs a synchronous commit while open, refuses once closed, and refuses an unbranded return", async () => {
  const closedErrors: string[] = [];
  let commitCalls = 0;
  let openResult: string | undefined;
  let unbrandedError = "none";
  const gate = deferred();
  const descriptor = createStateAddon((issuer) => ({
    ifNoResult: issuer.ifNoResult({
      kind: "command",
      command: "specimen.pending",
      args: [],
    }),
    attach: (runId) => ({
      transaction: async (work) => {
        openResult = issuer.ifOpen(runId, (done) => done("committed"));
        try {
          Reflect.apply(issuer.ifOpen, issuer, [
            runId,
            () => Promise.resolve("async"),
          ]);
        } catch (error) {
          unbrandedError =
            error instanceof Error ? error.message : String(error);
        }
        await gate.promise;
        closedErrors.push(
          catchMessage(() =>
            issuer.ifOpen(runId, (done) => {
              commitCalls += 1;
              return done("late");
            }),
          ),
        );
        await work({
          record: () => Promise.reject(new Error("Not recorded here.")),
          notNeeded: () => Promise.reject(new Error("Not recorded here.")),
        });
        return issuer.transactionProof(runId, {
          transactionState: "unchanged",
          effects: unchanged,
        });
      },
    }),
  }));

  const attached = attachState(descriptor, "run-open", ["specimen.note"]);
  if (!attached) throw new Error("The state did not attach.");
  const running = attached.capability.transaction(() => Promise.resolve());
  expect(closeAtDeadline("run-open", descriptor)).toBe(true);
  gate.resolve();
  await running;
  expect(openResult).toBe("committed");
  expect(unbrandedError).toBe(
    "A durable commit must return a synchronous open write.",
  );
  expect(commitCalls).toBe(0);
  expect(closedErrors).toEqual([
    "The state capability closed at the deadline.",
  ]);
  attached.forget();
});

test("hasOpenTransaction is true synchronously during attached.transaction and clears on resolve, reject, and synchronous throw", async () => {
  const observed: boolean[] = [];
  let mode: "resolve" | "reject" | "sync-throw" = "resolve";
  const descriptor = createStateAddon((issuer) => ({
    ifNoResult: issuer.ifNoResult({
      kind: "command",
      command: "specimen.pending",
      args: [],
    }),
    attach: (runId) => ({
      transaction: (work) => {
        observed.push(hasOpenTransaction(runId));
        if (mode === "sync-throw") throw new Error("sync-transaction-throw");
        if (mode === "reject")
          return Promise.reject(new Error("async-transaction-reject"));
        return Promise.resolve(
          work({
            record: () => Promise.reject(new Error("Not recorded here.")),
            notNeeded: () => Promise.reject(new Error("Not recorded here.")),
          }),
        ).then(() =>
          issuer.transactionProof(runId, {
            transactionState: "unchanged",
            effects: unchanged,
          }),
        );
      },
    }),
  }));

  mode = "resolve";
  const resolvedRun = attachState(descriptor, "run-tx-resolve", [
    "specimen.note",
  ]);
  if (!resolvedRun) throw new Error("The state did not attach.");
  expect(hasOpenTransaction("run-tx-resolve")).toBe(false);
  await resolvedRun.capability.transaction(() => Promise.resolve());
  expect(hasOpenTransaction("run-tx-resolve")).toBe(false);
  resolvedRun.forget();

  mode = "reject";
  const rejectedRun = attachState(descriptor, "run-tx-reject", [
    "specimen.note",
  ]);
  if (!rejectedRun) throw new Error("The state did not attach.");
  expect(hasOpenTransaction("run-tx-reject")).toBe(false);
  let rejectedMessage = "";
  try {
    await rejectedRun.capability.transaction(() => Promise.resolve());
  } catch (error) {
    rejectedMessage = error instanceof Error ? error.message : String(error);
  }
  expect(rejectedMessage).toBe("async-transaction-reject");
  expect(hasOpenTransaction("run-tx-reject")).toBe(false);
  rejectedRun.forget();

  mode = "sync-throw";
  const syncThrowRun = attachState(descriptor, "run-tx-sync-throw", [
    "specimen.note",
  ]);
  if (!syncThrowRun) throw new Error("The state did not attach.");
  expect(hasOpenTransaction("run-tx-sync-throw")).toBe(false);
  expect(() =>
    syncThrowRun.capability.transaction(() => Promise.resolve()),
  ).toThrow("sync-transaction-throw");
  expect(hasOpenTransaction("run-tx-sync-throw")).toBe(false);
  syncThrowRun.forget();

  expect(observed).toEqual([true, true, true]);
});
