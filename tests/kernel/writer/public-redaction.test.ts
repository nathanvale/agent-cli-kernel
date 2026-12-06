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
        "redact: Refused for token [REDACTED]. [DOMAIN_LEAK_REFUSED]\n",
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
      const serialized = JSON.stringify(result.envelope);
      for (const secret of secrets) {
        expect(serialized).not.toContain(secret);
        const escaped = JSON.stringify(secret).slice(1, -1);
        expect(serialized).not.toContain(escaped);
      }
      assertScalarsPreserved(payload, result.envelope.result.data);
    }
  });
});
