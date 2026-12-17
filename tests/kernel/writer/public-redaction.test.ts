import { describe, expect, test } from "bun:test";
import { readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { runInProcess } from "../../../kernel/src/kernel/index.ts";
import type { JsonValue } from "../../../kernel/src/kernel/index.ts";
import { record } from "../../../kernel/src/kernel/validation/primitives.ts";
import {
  processWatchdog,
  spawnBounded,
} from "../kernel-repair/swarm-process.ts";
import { testFolder } from "../../support/test-folder.ts";
import {
  publicRedactionContract,
  publicRedactionSetup,
  summarySecretMarker,
} from "./public-redaction-commands.ts";

const entry = new URL("fixtures/public-redaction-cli.ts", import.meta.url)
  .pathname;
const contract = publicRedactionContract({});

async function runCli(
  argv: readonly string[],
  envOverrides: Readonly<Record<string, string | undefined>> = {},
) {
  return spawnBounded([process.execPath, entry, ...argv], {
    env: { ...process.env, ...envOverrides },
  });
}

function parseValidatedEnvelope(stdout: string) {
  const parsed: unknown = JSON.parse(stdout);
  return contract.validate(parsed);
}

function readLeafAtDepth(value: unknown, depth: number): unknown {
  let current: unknown = value;
  for (let level = 0; level < depth; level += 1) {
    if (!Array.isArray(current) || current.length !== 1) return undefined;
    current = current[0];
  }
  return current;
}

describe("public redaction on message and data", () => {
  test(
    "AC-01: --token is redacted in message, nested data strings and data key, with numbers, booleans and null unchanged",
    async () => {
      const token = "sk-PUBLIC-REDACTION-AC01";
      const run = await runCli(["leak", "--token", token, "--json"]);
      expect(run.exit).toBe(0);
      expect(run.stderr).toBe("");
      expect(run.stdout).not.toContain(token);
      const validated = await parseValidatedEnvelope(run.stdout);
      expect(validated.ok).toBe(true);
      if (!validated.ok) return;
      expect(validated.value.message).toBe("Used token [REDACTED]");
      expect(validated.value.result.data).toEqual({
        token: "[REDACTED]",
        password: "[REDACTED]",
        nested: {
          deep: "prefix-[REDACTED]-suffix",
          list: ["[REDACTED]", 42, true, false, null],
        },
        "key-[REDACTED]": "val-[REDACTED]",
        count: 42,
        active: true,
        inactive: false,
        empty: null,
      });
    },
    processWatchdog(1),
  );

  test(
    "AC-02: without --json, stdout and stderr never hold the token on success or domain refusal",
    async () => {
      const token = "sk-PUBLIC-REDACTION-AC02";
      const success = await runCli(["leak", "--token", token]);
      expect(success.exit).toBe(0);
      expect(success.stderr).toBe("");
      expect(success.stdout).not.toContain(token);
      expect(success.stdout).toContain("Used token [REDACTED]");
      expect(success.stdout).toContain('"key-[REDACTED]": "val-[REDACTED]"');
      expect(success.stdout).toContain('"count": 42');

      const refused = await runCli(["leak", "--token", token, "--refuse"]);
      expect(refused.exit).toBe(3);
      expect(refused.stdout).toBe("");
      expect(refused.stderr).not.toContain(token);
      expect(refused.stderr).toBe(
        "redact: Refused for token [REDACTED]. [DOMAIN_LEAK_REFUSED]\nRepair: Run without --refuse.\n",
      );
    },
    processWatchdog(2),
  );

  test(
    "AC-03: secrets from environment and file-option sources are redacted",
    async () => {
      const envSecret = "ENV_SECRET_AC03_VALUE";
      const envRun = await runCli(["leak", "--json"], {
        PUBLIC_REDACTION_SECRET: envSecret,
      });
      expect(envRun.exit).toBe(0);
      expect(envRun.stderr).toBe("");
      expect(envRun.stdout).not.toContain(envSecret);
      const envChecked = await parseValidatedEnvelope(envRun.stdout);
      expect(envChecked.ok).toBe(true);
      if (envChecked.ok) {
        expect(envChecked.value.message).toBe("Used token [REDACTED]");
        expect(envChecked.value.result.data).toEqual({
          token: "[REDACTED]",
          password: "[REDACTED]",
          nested: {
            deep: "prefix-[REDACTED]-suffix",
            list: ["[REDACTED]", 42, true, false, null],
          },
          "key-[REDACTED]": "val-[REDACTED]",
          count: 42,
          active: true,
          inactive: false,
          empty: null,
        });
      }

      const folder = testFolder("ack-182-secret-file-");
      try {
        const fileSecret = "FILE_SECRET_AC03_VALUE";
        const secretPath = join(folder, "secret.txt");
        writeFileSync(secretPath, `${fileSecret}\n`, "utf8");
        const fileRun = await runCli([
          "leak",
          "--secret-file",
          secretPath,
          "--json",
        ]);
        expect(fileRun.exit).toBe(0);
        expect(fileRun.stderr).toBe("");
        expect(fileRun.stdout).not.toContain(fileSecret);
        const fileChecked = await parseValidatedEnvelope(fileRun.stdout);
        expect(fileChecked.ok).toBe(true);
        if (fileChecked.ok) {
          expect(fileChecked.value.message).toBe("Used token [REDACTED]");
        }
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
    processWatchdog(2),
  );

  test(
    "AC-05: data nested 62 levels is redacted and written",
    async () => {
      const token = "sk-DEEP-62-LEVEL-TOKEN";
      const run = await runCli([
        "leak",
        "--token",
        token,
        "--depth",
        "62",
        "--json",
      ]);
      expect(run.exit).toBe(0);
      expect(run.stderr).toBe("");
      expect(run.stdout).not.toContain(token);
      const checked = await parseValidatedEnvelope(run.stdout);
      expect(checked.ok).toBe(true);
      if (!checked.ok) return;
      expect(checked.value.message).toBe("Depth 62 with [REDACTED].");
      expect(readLeafAtDepth(checked.value.result.data, 62)).toBe("[REDACTED]");
    },
    processWatchdog(1),
  );

  test(
    "AC-05: an unreadable secret file gives the internal fallback, exit 1, with no secret",
    async () => {
      const folder = testFolder("ack-182-unreadable-");
      try {
        const missingPath = join(folder, "missing-secret.txt");
        const envSecret = "ENV_FALLBACK_NO_LEAK";
        const run = await runCli(
          ["leak", "--secret-file", missingPath, "--json"],
          { PUBLIC_REDACTION_SECRET: envSecret },
        );
        expect(run.exit).toBe(1);
        expect(run.stderr).toBe("");
        expect(run.stdout).not.toContain(envSecret);
        expect(run.stdout).not.toContain("unreadable-secret-fallback");
        const checked = await parseValidatedEnvelope(run.stdout);
        expect(checked.ok).toBe(true);
        if (!checked.ok) return;
        expect(checked.value.result.causeCode).toBe(
          "INTERNAL_RESULT_UNCHANGED",
        );
        expect(checked.value.result.data).toBeNull();
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
    processWatchdog(1),
  );

  test(
    "AC-05: a secret file over 65,536 bytes gives the internal fallback, exit 1, with no secret",
    async () => {
      const folder = testFolder("ack-182-oversize-");
      try {
        const oversizePath = join(folder, "oversize.txt");
        const secretBody = "S".repeat(65_537);
        writeFileSync(oversizePath, secretBody, "utf8");
        const run = await runCli([
          "leak",
          "--secret-file",
          oversizePath,
          "--json",
        ]);
        expect(run.exit).toBe(1);
        expect(run.stderr).toBe("");
        expect(run.stdout).not.toContain("SSSSSSSS");
        const checked = await parseValidatedEnvelope(run.stdout);
        expect(checked.ok).toBe(true);
        if (!checked.ok) return;
        expect(checked.value.result.causeCode).toBe(
          "INTERNAL_RESULT_UNCHANGED",
        );
        expect(checked.value.result.data).toBeNull();
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
    processWatchdog(1),
  );

  test(
    "AC-04: --help --json and --discover-all --json leave command summary unchanged even when it matches an environment secret",
    async () => {
      const env = { PUBLIC_REDACTION_SECRET: summarySecretMarker };
      const helpRun = await runCli(["--help", "--json"], env);
      expect(helpRun.exit).toBe(0);
      expect(helpRun.stderr).toBe("");
      expect(helpRun.stdout).toContain(
        `Summarize ${summarySecretMarker} status.`,
      );
      const helpChecked = await parseValidatedEnvelope(helpRun.stdout);
      expect(helpChecked.ok).toBe(true);

      const discoverRun = await runCli(["--discover-all", "--json"], env);
      expect(discoverRun.exit).toBe(0);
      expect(discoverRun.stderr).toBe("");
      expect(discoverRun.stdout).toContain(
        `Summarize ${summarySecretMarker} status.`,
      );
      const discoverChecked = await parseValidatedEnvelope(discoverRun.stdout);
      expect(discoverChecked.ok).toBe(true);
    },
    processWatchdog(2),
  );

  test(
    "AC-06: with no publicRedaction, output is unchanged and echoes the token",
    async () => {
      const token = "sk-NO-REDACTION-CONTROL";
      const run = await runCli(["leak", "--token", token, "--json"], {
        PUBLIC_REDACTION: "off",
      });
      expect(run.exit).toBe(0);
      expect(run.stderr).toBe("");
      expect(run.stdout).toContain(`Used token ${token}`);
      const checked = await parseValidatedEnvelope(run.stdout);
      expect(checked.ok).toBe(true);
    },
    processWatchdog(1),
  );

  test("sparse argv with an empty slot still redacts declared option secrets", async () => {
    const token = "sk-PROBE-LEAK";
    const cliContract = publicRedactionContract({});
    const normalArgv = ["leak", "--token", token];
    const normalSetup = publicRedactionSetup({
      environment: {},
      argv: normalArgv,
      enabled: true,
    });
    const normal = await runInProcess(cliContract, normalSetup)(normalArgv);
    expect(normal.kind).toBe("envelope");
    if (normal.kind !== "envelope") return;
    expect(normal.exitCode).toBe(0);
    expect(JSON.stringify(normal.envelope)).not.toContain(token);
    expect(normal.envelope.message).toBe("Used token [REDACTED]");

    const sparseArgv = ["leak", "--token", token];
    sparseArgv.length = 4;
    const sparseSetup = publicRedactionSetup({
      environment: {},
      argv: sparseArgv,
      enabled: true,
    });
    const sparse = await runInProcess(cliContract, sparseSetup)(sparseArgv);
    expect(sparse.kind).toBe("envelope");
    if (sparse.kind !== "envelope") return;
    expect(sparse.exitCode).toBe(0);
    const validated = await cliContract.validate(sparse.envelope);
    expect(validated.ok).toBe(true);
    const serialized = JSON.stringify(sparse.envelope);
    expect(serialized).not.toContain(token);
    expect(sparse.envelope.message).toBe("Used token [REDACTED]");
    const data = sparse.envelope.result.data;
    expect(record(data) ? data.token : undefined).toBe("[REDACTED]");
  });
});

describe("AC-07: audit prototypes", () => {
  test(
    "NEON-mini leak: --token sk-SUPERSECRET-999 --json never leaks in message or data",
    async () => {
      const token = "sk-SUPERSECRET-999";
      const run = await runCli(["leak", "--token", token, "--json"]);
      expect(run.exit).toBe(0);
      expect(run.stderr).toBe("");
      expect(run.stdout).not.toContain(token);
      const checked = await parseValidatedEnvelope(run.stdout);
      expect(checked.ok).toBe(true);
      if (!checked.ok) return;
      expect(checked.value.message).toBe("Used token [REDACTED]");
      const data = checked.value.result.data;
      expect(record(data) ? data.token : undefined).toBe("[REDACTED]");
    },
    processWatchdog(1),
  );

  test(
    "NEON-laptop M1: --token SECRET_TOKEN_XYZ_987 --json never leaks in message, data.token or data.password",
    async () => {
      const token = "SECRET_TOKEN_XYZ_987";
      const run = await runCli(["leak", "--token", token, "--json"]);
      expect(run.exit).toBe(0);
      expect(run.stderr).toBe("");
      expect(run.stdout).not.toContain(token);
      const checked = await parseValidatedEnvelope(run.stdout);
      expect(checked.ok).toBe(true);
      if (!checked.ok) return;
      expect(checked.value.message).toBe("Used token [REDACTED]");
      const data = checked.value.result.data;
      expect(record(data) ? data.token : undefined).toBe("[REDACTED]");
      expect(record(data) ? data.password : undefined).toBe("[REDACTED]");
    },
    processWatchdog(1),
  );

  test(
    "SOL-1 secret: declared secret never leaks in message or data.password",
    async () => {
      const secret = "audit-fake-secret";
      const run = await runCli(["leak", "--json"], {
        PUBLIC_REDACTION_SECRET: secret,
      });
      expect(run.exit).toBe(0);
      expect(run.stderr).toBe("");
      expect(run.stdout).not.toContain(secret);
      const checked = await parseValidatedEnvelope(run.stdout);
      expect(checked.ok).toBe(true);
      if (!checked.ok) return;
      expect(checked.value.message).toBe("Used token [REDACTED]");
      const data = checked.value.result.data;
      expect(record(data) ? data.password : undefined).toBe("[REDACTED]");
    },
    processWatchdog(1),
  );

  test(
    "SOL-1 diag-secret and SOL-2 P1: public envelope and private diagnostics log both hold [REDACTED]",
    async () => {
      const folder = testFolder("ack-182-diag-secret-");
      try {
        for (const secret of ["audit-fake-secret", "AUDIT_SYNTHETIC_SECRET"]) {
          const run = await runCli(["diag-leak", "--json"], {
            PUBLIC_REDACTION_SECRET: secret,
            XDG_STATE_HOME: folder,
          });
          expect(run.exit).toBe(0);
          expect(run.stderr).toBe("");
          expect(run.stdout).not.toContain(secret);
          const checked = await parseValidatedEnvelope(run.stdout);
          expect(checked.ok).toBe(true);
          if (!checked.ok) continue;
          expect(checked.value.message).toBe("[REDACTED]");
          expect(checked.value.result.data).toEqual({
            password: "[REDACTED]",
          });
          const status = checked.value.diagnostics;
          expect(status?.status).toBe("available");
          if (status?.status !== "available") continue;
          expect(typeof status.file).toBe("string");
          if (typeof status.file !== "string") continue;
          const logText = readFileSync(status.file, "utf8");
          expect(logText).toContain("[REDACTED]");
          expect(logText).not.toContain(secret);
        }
      } finally {
        rmSync(folder, { recursive: true, force: true });
      }
    },
    processWatchdog(2),
  );
});

function createGenerator(seed: number) {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state;
  };
}

function generateScalar(nextInt: () => number, secret: string): JsonValue {
  const scalars: readonly JsonValue[] = [
    `before-${secret}-mid-${secret}-after`,
    (nextInt() % 1000) - 500,
    nextInt() % 2 === 0,
    null,
    "plain-text-without-secret",
  ];
  return scalars[nextInt() % scalars.length] ?? null;
}

function generatePayload(
  nextInt: () => number,
  secrets: readonly string[],
  depth: number,
): JsonValue {
  const secret = secrets[nextInt() % secrets.length] ?? "SECRET";
  if (depth <= 0) return generateScalar(nextInt, secret);
  const branch = nextInt() % 3;
  if (branch === 0) return generateScalar(nextInt, secret);
  if (branch === 1) {
    const length = 1 + (nextInt() % 4);
    return Array.from({ length }, () =>
      generatePayload(nextInt, secrets, depth - 1),
    );
  }
  const count = 1 + (nextInt() % 4);
  const entries: Record<string, JsonValue> = {};
  for (let index = 0; index < count; index += 1) {
    const key =
      index % 2 === 0
        ? `k-${String(index)}-${secret}`
        : `plain-${String(index)}`;
    entries[key] = generatePayload(nextInt, secrets, depth - 1);
  }
  return entries;
}

function assertRecordScalars(
  original: Readonly<Record<string, unknown>>,
  redacted: unknown,
): void {
  expect(record(redacted)).toBe(true);
  if (!record(redacted)) return;
  for (const [key, value] of Object.entries(original))
    if (Object.hasOwn(redacted, key))
      assertScalarsPreserved(value, redacted[key]);
}

function assertScalarsPreserved(original: unknown, redacted: unknown): void {
  if (Array.isArray(original)) {
    expect(Array.isArray(redacted) ? redacted.length : -1).toBe(
      original.length,
    );
    if (Array.isArray(redacted))
      original.forEach((item, index) =>
        assertScalarsPreserved(item, redacted[index]),
      );
    return;
  }
  if (record(original)) {
    assertRecordScalars(original, redacted);
    return;
  }
  if (typeof original !== "string") expect(redacted).toBe(original);
}

type FollowMode = "success" | "refuse" | "handoff";

function assertNoSecretForms(
  serialized: string,
  secrets: readonly string[],
): void {
  for (const secret of secrets) {
    expect(serialized).not.toContain(secret);
    const escaped = JSON.stringify(secret).slice(1, -1);
    expect(serialized).not.toContain(escaped);
  }
}

type GuidanceEnvelopeResult = {
  readonly commandIdentity: string;
  readonly idempotencyKey?: string;
  readonly bindings?: Readonly<Record<string, string>>;
  readonly repairAction: string | null;
  readonly next?:
    | {
        readonly kind: "command";
        readonly command: string;
        readonly args: readonly string[];
      }
    | { readonly kind: "instruction"; readonly text: string }
    | { readonly kind: "retry" }
    | { readonly kind: "done" };
  readonly handoff?: {
    readonly owner: string;
    readonly reason: string;
    readonly resource?: { readonly kind: string; readonly id: string };
    readonly inspect: readonly (
      | {
          readonly kind: "command";
          readonly command: string;
          readonly args: readonly string[];
        }
      | { readonly kind: "instruction"; readonly text: string }
    )[];
  };
};

function assertSuccessGuidance(result: GuidanceEnvelopeResult): void {
  expect(result.bindings?.target).toContain("[REDACTED]");
  expect(result.next?.kind).toBe("command");
  if (result.next?.kind === "command") {
    expect(result.next.command).toBe("redact.inspect-token");
    expect(result.next.args[1]).toContain("[REDACTED]");
  }
}

function assertRefusalGuidance(result: GuidanceEnvelopeResult): void {
  expect(result.repairAction).toContain("[REDACTED]");
  expect(result.next?.kind).toBe("instruction");
  if (result.next?.kind === "instruction")
    expect(result.next.text).toContain("[REDACTED]");
}

function assertHandoffInspect(
  inspect: NonNullable<GuidanceEnvelopeResult["handoff"]>["inspect"],
): void {
  const [firstInspect, secondInspect] = inspect;
  expect(firstInspect?.kind).toBe("command");
  if (firstInspect?.kind === "command") {
    expect(firstInspect.command).toBe("redact.inspect-token");
    expect(firstInspect.args[1]).toContain("[REDACTED]");
  }
  expect(secondInspect?.kind).toBe("instruction");
  if (secondInspect?.kind === "instruction")
    expect(secondInspect.text).toContain("[REDACTED]");
}

function assertHandoffGuidance(result: GuidanceEnvelopeResult): void {
  expect(result.repairAction).toContain("[REDACTED]");
  expect(result.bindings?.target).toContain("[REDACTED]");
  const { handoff } = result;
  expect(handoff).toBeDefined();
  if (!handoff) return;
  expect(handoff.owner).toBe("operator");
  expect(handoff.reason).toContain("[REDACTED]");
  expect(handoff.resource?.kind).toContain("[REDACTED]");
  expect(handoff.resource?.id).toContain("[REDACTED]");
  assertHandoffInspect(handoff.inspect);
}

function assertGuidanceRedacted(
  mode: FollowMode,
  result: GuidanceEnvelopeResult,
): void {
  expect(result.commandIdentity).toBe("redact.follow");
  expect(result.idempotencyKey).toContain("[REDACTED]");
  if (mode === "success") assertSuccessGuidance(result);
  else if (mode === "refuse") assertRefusalGuidance(result);
  else assertHandoffGuidance(result);
}

describe("property-style class test for nested JSON shapes and secret forms", () => {
  test("every generated payload redacts all secret forms in keys and strings while preserving scalars", async () => {
    const nextInt = createGenerator(1822026);
    const secretSets: readonly (readonly string[])[] = [
      ["tok-alpha-99"],
      ["tok-long-prefix-secret", "tok-long"],
      ['quote"and\\slash\nline'],
    ];
    for (let trial = 0; trial < 24; trial += 1) {
      const secrets = secretSets[trial % secretSets.length] ?? ["tok-alpha-99"];
      const primary = secrets[0] ?? "tok-alpha-99";
      const secondary = secrets[1];
      const payload = generatePayload(nextInt, secrets, 3);
      const env: Record<string, string | undefined> = secondary
        ? { PUBLIC_REDACTION_SECRET: secondary }
        : {};
      const cliContract = publicRedactionContract(env);
      const argv = [
        "leak",
        "--token",
        primary,
        "--shape",
        JSON.stringify(payload),
      ];
      const setup = publicRedactionSetup({
        environment: env,
        argv,
        enabled: true,
      });
      const result = await runInProcess(cliContract, setup)(argv);
      expect(result.kind).toBe("envelope");
      if (result.kind !== "envelope") continue;
      expect(result.exitCode).toBe(0);
      const validated = await cliContract.validate(result.envelope);
      expect(validated.ok).toBe(true);
      assertNoSecretForms(JSON.stringify(result.envelope), secrets);
      assertScalarsPreserved(payload, result.envelope.result.data);
    }
  });

  test("every generated guidance shape redacts bindings, idempotencyKey and rendered guidance across secret forms", async () => {
    const nextInt = createGenerator(1832026);
    const modes: readonly FollowMode[] = ["success", "refuse", "handoff"];
    const secretSets: readonly (readonly string[])[] = [
      ["tok-alpha-99"],
      ["tok-long-prefix-secret", "tok-long"],
      ['tok_quote"slash\\end'],
    ];
    for (let trial = 0; trial < 18; trial += 1) {
      const mode = modes[trial % modes.length] ?? "success";
      const secrets = secretSets[
        Math.floor(trial / modes.length) % secretSets.length
      ] ?? ["tok-alpha-99"];
      const primary = secrets[0] ?? "tok-alpha-99";
      const secondary = secrets[1];
      const prefix =
        secondary !== undefined
          ? `p${String(nextInt() % 100)}-${secondary}`
          : `p${String(nextInt() % 100)}`;
      const env: Record<string, string | undefined> = secondary
        ? { PUBLIC_REDACTION_SECRET: secondary }
        : {};
      const cliContract = publicRedactionContract(env);
      const argv = [
        "follow",
        "--token",
        primary,
        "--mode",
        mode,
        "--prefix",
        prefix,
      ];
      const setup = publicRedactionSetup({
        environment: env,
        argv,
        enabled: true,
      });
      const result = await runInProcess(cliContract, setup)(argv);
      expect(result.kind).toBe("envelope");
      if (result.kind !== "envelope") continue;
      expect(result.exitCode).toBe(mode === "success" ? 0 : 3);
      const validated = await cliContract.validate(result.envelope);
      expect(validated.ok).toBe(true);
      assertNoSecretForms(JSON.stringify(result.envelope), secrets);
      assertGuidanceRedacted(mode, result.envelope.result);
    }
  });
});

describe("public redaction on bindings, idempotencyKey, rendered guidance and usage refusals", () => {
  test(
    "AC-01: success redacts result.bindings, result.idempotencyKey and next command-step argument from {binding.target}",
    async () => {
      const token = "sk-PUBLIC-REDACTION-BINDING";
      const run = await runCli(["follow", "--token", token, "--json"]);
      expect(run.exit).toBe(0);
      expect(run.stderr).toBe("");
      expect(run.stdout).not.toContain(token);
      const validated = await parseValidatedEnvelope(run.stdout);
      expect(validated.ok).toBe(true);
      if (!validated.ok) return;
      expect(validated.value.message).toBe("Followed token [REDACTED].");
      expect(validated.value.result.bindings).toEqual({
        target: "[REDACTED]",
      });
      expect(validated.value.result.idempotencyKey).toBe("[REDACTED]");
      expect(validated.value.result.repairAction).toBeNull();
      expect(validated.value.result.next).toEqual({
        kind: "command",
        command: "redact.inspect-token",
        args: ["--id", "[REDACTED]"],
      });
      expect(validated.value.result.data).toEqual({
        token: "[REDACTED]",
        nested: { deep: "prefix-[REDACTED]-suffix" },
        "key-[REDACTED]": "val-[REDACTED]",
        count: 42,
      });
    },
    processWatchdog(1),
  );

  test(
    "AC-01: domain refusal redacts result.idempotencyKey, repairAction and next instruction from {idempotencyKey}",
    async () => {
      const token = "sk-PUBLIC-REDACTION-REFUSAL";
      const run = await runCli([
        "follow",
        "--token",
        token,
        "--mode",
        "refuse",
        "--json",
      ]);
      expect(run.exit).toBe(3);
      expect(run.stderr).toBe("");
      expect(run.stdout).not.toContain(token);
      const validated = await parseValidatedEnvelope(run.stdout);
      expect(validated.ok).toBe(true);
      if (!validated.ok) return;
      expect(validated.value.result.causeCode).toBe("DOMAIN_LEAK_REFUSED");
      expect(validated.value.result.idempotencyKey).toBe("[REDACTED]");
      expect(validated.value.result.repairAction).toBe(
        "Retry with idempotency key [REDACTED].",
      );
      expect(validated.value.result.next).toEqual({
        kind: "instruction",
        text: "Inspect key [REDACTED] before retrying.",
      });
    },
    processWatchdog(1),
  );

  test(
    "handoff redacts result.bindings, result.idempotencyKey, repairAction, reason, resource and inspect steps",
    async () => {
      const token = "sk-PUBLIC-REDACTION-HANDOFF";
      const run = await runCli([
        "follow",
        "--token",
        token,
        "--mode",
        "handoff",
        "--json",
      ]);
      expect(run.exit).toBe(3);
      expect(run.stderr).toBe("");
      expect(run.stdout).not.toContain(token);
      const validated = await parseValidatedEnvelope(run.stdout);
      expect(validated.ok).toBe(true);
      if (!validated.ok) return;
      expect(validated.value.result.causeCode).toBe("DOMAIN_HANDOFF_REFUSED");
      expect(validated.value.result.bindings).toEqual({
        target: "[REDACTED]",
      });
      expect(validated.value.result.idempotencyKey).toBe("[REDACTED]");
      expect(validated.value.result.repairAction).toBe(
        "Hand off key [REDACTED] for operator review.",
      );
      expect(validated.value.result.handoff).toEqual({
        owner: "operator",
        reason: "Operator review needed for [REDACTED].",
        resource: {
          kind: "token-[REDACTED]",
          id: "[REDACTED]",
        },
        inspect: [
          {
            kind: "command",
            command: "redact.inspect-token",
            args: ["--id", "[REDACTED]"],
          },
          {
            kind: "instruction",
            text: "Check audit key [REDACTED].",
          },
        ],
      });
    },
    processWatchdog(1),
  );

  test(
    "AC-04: usage refusal echoing an option token equal to a declared secret prints [REDACTED]",
    async () => {
      const secretOption = "--secret-option-ac04";
      const control = await runCli(["leak", secretOption, "--json"], {
        PUBLIC_REDACTION_SECRET: secretOption,
        PUBLIC_REDACTION: "off",
      });
      expect(control.exit).toBe(2);
      expect(control.stdout).toContain(secretOption);

      const jsonRun = await runCli(["leak", secretOption, "--json"], {
        PUBLIC_REDACTION_SECRET: secretOption,
      });
      expect(jsonRun.exit).toBe(2);
      expect(jsonRun.stderr).toBe("");
      expect(jsonRun.stdout).not.toContain(secretOption);
      const validated = await parseValidatedEnvelope(jsonRun.stdout);
      expect(validated.ok).toBe(true);
      if (!validated.ok) return;
      expect(validated.value.result.causeCode).toBe("USAGE_INVALID_INVOCATION");
      expect(validated.value.message).toBe(
        "The invocation uses [REDACTED], an option this command does not declare.",
      );

      const plainRun = await runCli(["leak", secretOption], {
        PUBLIC_REDACTION_SECRET: secretOption,
      });
      expect(plainRun.exit).toBe(2);
      expect(plainRun.stdout).toBe("");
      expect(plainRun.stderr).not.toContain(secretOption);
      expect(plainRun.stderr).toBe(
        "redact: The invocation uses [REDACTED], an option this command does not declare. [USAGE_INVALID_INVOCATION]\nRepair: Correct the invocation using this command's discovery.\n",
      );
    },
    processWatchdog(3),
  );

  test(
    "AC-05: a next step whose target refuses [REDACTED] gives the internal fallback, exit 1, with no secret",
    async () => {
      const token = "tok-strict-ac05";
      const control = await runCli(
        ["follow-strict", "--token", token, "--json"],
        {
          PUBLIC_REDACTION: "off",
        },
      );
      expect(control.exit).toBe(0);
      expect(control.stderr).toBe("");
      expect(control.stdout).toContain(token);
      const controlValidated = await parseValidatedEnvelope(control.stdout);
      expect(controlValidated.ok).toBe(true);

      const jsonRun = await runCli([
        "follow-strict",
        "--token",
        token,
        "--json",
      ]);
      expect(jsonRun.exit).toBe(1);
      expect(jsonRun.stderr).toBe("");
      expect(jsonRun.stdout).not.toContain(token);
      const validated = await parseValidatedEnvelope(jsonRun.stdout);
      expect(validated.ok).toBe(true);
      if (!validated.ok) return;
      expect(validated.value.result.causeCode).toBe(
        "INTERNAL_RESULT_UNCHANGED",
      );
      expect(validated.value.result.data).toBeNull();

      const plainRun = await runCli(["follow-strict", "--token", token]);
      expect(plainRun.exit).toBe(1);
      expect(plainRun.stdout).toBe("");
      expect(plainRun.stderr).not.toContain(token);
      expect(plainRun.stderr).toContain("[INTERNAL_RESULT_UNCHANGED]");
    },
    processWatchdog(3),
  );
});
