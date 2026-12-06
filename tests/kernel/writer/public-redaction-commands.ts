import { readFileSync } from "node:fs";
import { diagnosticsAddon } from "../../../kernel/src/addons/diagnostics/index.ts";
import {
  command,
  commonCauses,
  contractFor,
  emptyInput,
  station,
  stationDefaults,
  unchangedEffects,
} from "../../../kernel/src/kernel/index.ts";
import type {
  JsonValue,
  RunSetup,
  SecretSources,
} from "../../../kernel/src/kernel/index.ts";
import { json } from "../../../kernel/src/kernel/validation/primitives.ts";

export const summarySecretMarker = "SUMMARY_SECRET_TOKEN";

const publicRedactionSecrets: SecretSources = {
  options: ["--token"],
  fileOptions: ["--secret-file"],
  environment: ["PUBLIC_REDACTION_SECRET"],
};

const causes = {
  ...commonCauses,
  DOMAIN_LEAK_REFUSED: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "next",
    carriesData: true,
  },
  DOMAIN_HANDOFF_REFUSED: {
    outcome: "refused",
    transactionState: "unchanged",
    failureClass: "domain",
    exitCode: 3,
    retryable: false,
    guidance: "handoff",
    carriesData: true,
  },
} as const;

function nestedArrays(depth: number, leaf: JsonValue): JsonValue {
  let value: JsonValue = [leaf];
  for (let level = 1; level < depth; level += 1) value = [value];
  return value;
}

function readSecretFromInput(
  input: Readonly<Record<string, unknown>>,
  environment: Readonly<Record<string, string | undefined>>,
): string {
  const token = input["--token"];
  if (typeof token === "string" && token.length > 0) return token;
  const filePath = input["--secret-file"];
  if (typeof filePath === "string" && filePath.length > 0) {
    try {
      return readFileSync(filePath, "utf8").trim();
    } catch {
      return "unreadable-secret-fallback";
    }
  }
  const fromEnv = environment.PUBLIC_REDACTION_SECRET;
  if (typeof fromEnv === "string" && fromEnv.length > 0) return fromEnv;
  return "no-secret-provided";
}

function parseJsonValue(text: string): JsonValue {
  const parsed: unknown = JSON.parse(text);
  return json(parsed) ? parsed : null;
}

export function publicRedactionContract(
  environment: Readonly<Record<string, string | undefined>> = process.env,
) {
  const leak = command({
    identity: "redact.leak",
    route: ["leak"],
    summary: "Echo a declared secret in message and data.",
    input: {
      arguments: [
        {
          name: "note",
          summary: "Optional note.",
          required: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 64,
            choices: null,
            pattern: null,
          },
        },
      ],
      options: [
        {
          name: "--token",
          aliases: [],
          summary: "Secret token.",
          required: false,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 4096,
            choices: null,
            pattern: null,
          },
        },
        {
          name: "--secret-file",
          aliases: [],
          summary: "Path to a file holding a secret.",
          required: false,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 4096,
            choices: null,
            pattern: null,
          },
        },
        {
          name: "--refuse",
          aliases: [],
          summary: "Return a domain refusal.",
          required: false,
          repeatable: false,
          value: null,
        },
        {
          name: "--depth",
          aliases: [],
          summary: "Nest data to this array depth.",
          required: false,
          repeatable: false,
          value: { kind: "integer", minimum: 1, maximum: 64 },
        },
        {
          name: "--shape",
          aliases: [],
          summary: "JSON payload to return as data.",
          required: false,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 4096,
            choices: null,
            pattern: null,
          },
        },
      ],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: {},
    stations: [
      station(causes, {
        ...stationDefaults,
        commandIdentity: "redact.leak",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "The command returned the payload.",
        independentObservable: "redact.leak:success",
        repairAction: null,
        guidance: { next: { kind: "done" } },
      }),
      station(causes, {
        ...stationDefaults,
        commandIdentity: "redact.leak",
        causeCode: "DOMAIN_LEAK_REFUSED",
        trigger: "The caller requested a domain refusal.",
        independentObservable: "redact.leak:refused",
        repairAction: "Run without --refuse.",
        guidance: {
          next: { kind: "instruction", text: "Run without --refuse." },
        },
      }),
    ],
    run: (input, context) => {
      const secret = readSecretFromInput(input, environment);
      if (input["--refuse"] === true)
        return context.result(
          {
            commandIdentity: "redact.leak",
            causeCode: "DOMAIN_LEAK_REFUSED",
          },
          {
            message: `Refused for token ${secret}.`,
            data: { token: secret, count: 42 },
            effects: unchangedEffects,
          },
        );
      const depth = input["--depth"];
      if (typeof depth === "number")
        return context.result(
          {
            commandIdentity: "redact.leak",
            causeCode: "SUCCESS_UNCHANGED",
          },
          {
            message: `Depth ${String(depth)} with ${secret}.`,
            data: nestedArrays(depth, secret),
            effects: unchangedEffects,
          },
        );
      const shape = input["--shape"];
      if (typeof shape === "string")
        return context.result(
          {
            commandIdentity: "redact.leak",
            causeCode: "SUCCESS_UNCHANGED",
          },
          {
            message: `Shape ${secret}.`,
            data: parseJsonValue(shape),
            effects: unchangedEffects,
          },
        );
      const data: JsonValue = {
        token: secret,
        password: secret,
        nested: {
          deep: `prefix-${secret}-suffix`,
          list: [secret, 42, true, false, null],
        },
        [`key-${secret}`]: `val-${secret}`,
        count: 42,
        active: true,
        inactive: false,
        empty: null,
      };
      return context.result(
        {
          commandIdentity: "redact.leak",
          causeCode: "SUCCESS_UNCHANGED",
        },
        {
          message: `Used token ${secret}`,
          data,
          effects: unchangedEffects,
        },
      );
    },
  });

  const diagLeak = command({
    identity: "redact.diag-leak",
    route: ["diag-leak"],
    summary: "Record a declared secret to diagnostics and return it.",
    input: {
      arguments: [],
      options: [
        {
          name: "--token",
          aliases: [],
          summary: "Secret token.",
          required: false,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 4096,
            choices: null,
            pattern: null,
          },
        },
      ],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: { diagnostics: true },
    stations: [
      station(causes, {
        ...stationDefaults,
        commandIdentity: "redact.diag-leak",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "The command recorded diagnostics and returned.",
        independentObservable: "redact.diag-leak:success",
        repairAction: null,
        guidance: { next: { kind: "done" } },
      }),
    ],
    run: (input, context) => {
      const secret = readSecretFromInput(input, environment);
      const payload = { password: secret };
      context.diagnostics.record("audit.secret", payload);
      return context.result(
        {
          commandIdentity: "redact.diag-leak",
          causeCode: "SUCCESS_UNCHANGED",
        },
        {
          message: secret,
          data: payload,
          effects: unchangedEffects,
        },
      );
    },
  });

  const summary = command({
    identity: "redact.summary",
    route: ["summary"],
    summary: `Summarize ${summarySecretMarker} status.`,
    input: emptyInput,
    capabilities: {},
    stations: [
      station(causes, {
        ...stationDefaults,
        commandIdentity: "redact.summary",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "The summary command succeeded.",
        independentObservable: "redact.summary:success",
        repairAction: null,
        guidance: { next: { kind: "done" } },
      }),
    ],
    run: (_input, context) =>
      context.result(
        {
          commandIdentity: "redact.summary",
          causeCode: "SUCCESS_UNCHANGED",
        },
        {
          message: "Summary complete.",
          data: { ok: true },
          effects: unchangedEffects,
        },
      ),
  });

  const inspectToken = command({
    identity: "redact.inspect-token",
    route: ["inspect-token"],
    summary: "Inspect a token identifier.",
    input: {
      arguments: [],
      options: [
        {
          name: "--id",
          aliases: [],
          summary: "Token identifier.",
          required: true,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 256,
            choices: null,
            pattern: null,
          },
        },
      ],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: {},
    stations: [
      station(causes, {
        ...stationDefaults,
        commandIdentity: "redact.inspect-token",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "The token identifier was inspected.",
        independentObservable: "redact.inspect-token:success",
        repairAction: null,
        guidance: { next: { kind: "done" } },
      }),
    ],
    run: (input, context) =>
      context.result(
        {
          commandIdentity: "redact.inspect-token",
          causeCode: "SUCCESS_UNCHANGED",
        },
        {
          message: "Inspected token identifier.",
          data: { id: String(input["--id"]) },
          effects: unchangedEffects,
        },
      ),
  });

  const inspectStrict = command({
    identity: "redact.inspect-strict",
    route: ["inspect-strict"],
    summary: "Inspect a strictly formatted lowercase token identifier.",
    input: {
      arguments: [],
      options: [
        {
          name: "--id",
          aliases: [],
          summary: "Strict token identifier.",
          required: true,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 64,
            choices: null,
            pattern: "^[a-z0-9-]+$",
          },
        },
      ],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: {},
    stations: [
      station(causes, {
        ...stationDefaults,
        commandIdentity: "redact.inspect-strict",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "The strict token identifier was inspected.",
        independentObservable: "redact.inspect-strict:success",
        repairAction: null,
        guidance: { next: { kind: "done" } },
      }),
    ],
    run: (input, context) =>
      context.result(
        {
          commandIdentity: "redact.inspect-strict",
          causeCode: "SUCCESS_UNCHANGED",
        },
        {
          message: "Inspected strict token identifier.",
          data: { id: String(input["--id"]) },
          effects: unchangedEffects,
        },
      ),
  });

  const follow = command({
    identity: "redact.follow",
    route: ["follow"],
    summary: "Return bindings, idempotencyKey and rendered guidance.",
    input: {
      arguments: [],
      options: [
        {
          name: "--token",
          aliases: [],
          summary: "Secret token.",
          required: false,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 4096,
            choices: null,
            pattern: null,
          },
        },
        {
          name: "--mode",
          aliases: [],
          summary: "Result mode.",
          required: false,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 32,
            choices: ["success", "refuse", "handoff"],
            pattern: null,
          },
        },
        {
          name: "--prefix",
          aliases: [],
          summary: "Optional prefix for rendered fields.",
          required: false,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 64,
            choices: null,
            pattern: null,
          },
        },
      ],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: {},
    stations: [
      station(causes, {
        ...stationDefaults,
        commandIdentity: "redact.follow",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "The command succeeded with a next command step.",
        independentObservable: "redact.follow:success",
        repairAction: null,
        guidance: {
          next: {
            kind: "command",
            command: "redact.inspect-token",
            args: ["--id", "{binding.target}"],
          },
        },
      }),
      station(causes, {
        ...stationDefaults,
        commandIdentity: "redact.follow",
        causeCode: "DOMAIN_LEAK_REFUSED",
        trigger: "The command refused with an idempotencyKey repair action.",
        independentObservable: "redact.follow:refused",
        repairAction: "Retry with idempotency key {idempotencyKey}.",
        guidance: {
          next: {
            kind: "instruction",
            text: "Inspect key {idempotencyKey} before retrying.",
          },
        },
      }),
      station(causes, {
        ...stationDefaults,
        commandIdentity: "redact.follow",
        causeCode: "DOMAIN_HANDOFF_REFUSED",
        trigger: "The command refused and handed off to an operator.",
        independentObservable: "redact.follow:handoff",
        repairAction: "Hand off key {idempotencyKey} for operator review.",
        guidance: {
          handoff: {
            owner: "operator",
            reason: "Operator review needed for {idempotencyKey}.",
            resource: {
              kind: "token-{idempotencyKey}",
              id: "{binding.target}",
            },
            inspect: [
              {
                kind: "command",
                command: "redact.inspect-token",
                args: ["--id", "{binding.target}"],
              },
              {
                kind: "instruction",
                text: "Check audit key {idempotencyKey}.",
              },
            ],
          },
        },
      }),
    ],
    run: (input, context) => {
      const secret = readSecretFromInput(input, environment);
      const prefix =
        typeof input["--prefix"] === "string" ? input["--prefix"] : "";
      const keyValue = prefix.length > 0 ? `${prefix}-${secret}` : secret;
      const mode = input["--mode"];
      if (mode === "refuse")
        return context.result(
          {
            commandIdentity: "redact.follow",
            causeCode: "DOMAIN_LEAK_REFUSED",
          },
          {
            message: `Refused for token ${secret}.`,
            data: { token: secret, count: 42 },
            idempotencyKey: keyValue,
            effects: unchangedEffects,
          },
        );
      if (mode === "handoff")
        return context.result(
          {
            commandIdentity: "redact.follow",
            causeCode: "DOMAIN_HANDOFF_REFUSED",
          },
          {
            message: `Handoff for token ${secret}.`,
            data: { token: secret },
            bindings: { target: keyValue },
            idempotencyKey: keyValue,
            effects: unchangedEffects,
          },
        );
      return context.result(
        {
          commandIdentity: "redact.follow",
          causeCode: "SUCCESS_UNCHANGED",
        },
        {
          message: `Followed token ${secret}.`,
          data: {
            token: secret,
            nested: { deep: `prefix-${secret}-suffix` },
            [`key-${secret}`]: `val-${secret}`,
            count: 42,
          },
          bindings: { target: keyValue },
          idempotencyKey: keyValue,
          effects: unchangedEffects,
        },
      );
    },
  });

  const followStrict = command({
    identity: "redact.follow-strict",
    route: ["follow-strict"],
    summary: "Return a next step whose target rejects [REDACTED].",
    input: {
      arguments: [],
      options: [
        {
          name: "--token",
          aliases: [],
          summary: "Secret token.",
          required: false,
          repeatable: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 4096,
            choices: null,
            pattern: null,
          },
        },
      ],
      constraints: [],
      deadlineSupported: false,
      additionalArguments: false,
      additionalOptions: false,
    },
    capabilities: {},
    stations: [
      station(causes, {
        ...stationDefaults,
        commandIdentity: "redact.follow-strict",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "The command succeeded with a strict next command step.",
        independentObservable: "redact.follow-strict:success",
        repairAction: null,
        guidance: {
          next: {
            kind: "command",
            command: "redact.inspect-strict",
            args: ["--id", "{binding.target}"],
          },
        },
      }),
    ],
    run: (input, context) => {
      const secret = readSecretFromInput(input, environment);
      return context.result(
        {
          commandIdentity: "redact.follow-strict",
          causeCode: "SUCCESS_UNCHANGED",
        },
        {
          message: `Strict follow for ${secret}.`,
          data: { token: secret },
          bindings: { target: secret },
          effects: unchangedEffects,
        },
      );
    },
  });

  return contractFor({
    cli: "redact",
    version: "1.0.0",
    commands: [
      leak,
      diagLeak,
      summary,
      inspectToken,
      inspectStrict,
      follow,
      followStrict,
    ],
    causes,
    installedAddons: ["diagnostics"],
  });
}

export function publicRedactionSetup(options: {
  readonly environment: Readonly<Record<string, string | undefined>>;
  readonly argv: readonly string[];
  readonly enabled: boolean;
  readonly secrets?: SecretSources;
}): RunSetup {
  const secrets = options.secrets ?? publicRedactionSecrets;
  const diagnostics = diagnosticsAddon({
    cli: "redact",
    environment: options.environment,
    argv: options.argv,
    secrets,
  });
  const base: RunSetup = { addons: { diagnostics } };
  if (!options.enabled) return base;
  return {
    ...base,
    publicRedaction: {
      environment: options.environment,
      secrets,
    },
  };
}
