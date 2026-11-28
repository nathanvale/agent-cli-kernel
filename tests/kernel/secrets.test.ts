import { describe, expect, test } from "bun:test";
import { mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import {
  secretValues,
  type SecretSources,
} from "../../kernel/src/shared/secrets.ts";
import { ownedFolders } from "../support/fixture-files.ts";

const folder = ownedFolders();

function openDescriptorCount(): number {
  return readdirSync("/dev/fd").length;
}

describe("secretValues", () => {
  test("ignores inherited environment on input", () => {
    const input: {
      environment: Readonly<Record<string, string | undefined>>;
      secrets: SecretSources;
    } = {
      environment: {},
      secrets: { environment: ["API_KEY"] },
    };
    Reflect.deleteProperty(input, "environment");
    Object.setPrototypeOf(input, {
      environment: { API_KEY: "prototype-env-secret" },
    });

    expect(secretValues(input)).toEqual([]);
  });

  test("ignores inherited argv on input", () => {
    const input: {
      readonly environment: Readonly<Record<string, string | undefined>>;
      readonly argv?: readonly string[];
      readonly secrets?: SecretSources;
    } = {
      environment: {},
      secrets: { options: ["--token"] },
    };
    Object.setPrototypeOf(input, {
      argv: ["--token", "prototype-arg-secret"],
    });

    expect(secretValues(input)).toEqual([]);
  });

  test("ignores inherited secrets on input", () => {
    const input: {
      readonly environment: Readonly<Record<string, string | undefined>>;
      readonly argv?: readonly string[];
      readonly secrets?: SecretSources;
    } = {
      environment: { OWN_KEY: "own-secret" },
      argv: ["--token", "arg-secret"],
    };
    Object.setPrototypeOf(input, {
      secrets: { options: ["--token"], environment: ["OWN_KEY"] },
    });

    expect(secretValues(input)).toEqual([]);
  });

  test("ignores inherited fileOptions on secrets", () => {
    const base = folder("secrets-inherited-file-options-");
    const secretFile = join(base, "secret.txt");
    writeFileSync(secretFile, "file-secret-value");

    const inheritedSecrets: SecretSources = {};
    Object.setPrototypeOf(inheritedSecrets, {
      fileOptions: ["--secret-file"],
    });

    expect(
      secretValues({
        environment: {},
        argv: ["--secret-file", secretFile],
        secrets: inheritedSecrets,
      }),
    ).toEqual([]);
  });

  test("ignores inherited options on secrets", () => {
    const inheritedSecrets: SecretSources = {};
    Object.setPrototypeOf(inheritedSecrets, {
      options: ["--token"],
    });

    expect(
      secretValues({
        environment: {},
        argv: ["--token", "arg-secret"],
        secrets: inheritedSecrets,
      }),
    ).toEqual([]);
  });

  test("ignores inherited environment on secrets", () => {
    const inheritedSecrets: SecretSources = {};
    Object.setPrototypeOf(inheritedSecrets, {
      environment: ["OWN_KEY"],
    });

    expect(
      secretValues({
        environment: { OWN_KEY: "own-secret" },
        secrets: inheritedSecrets,
      }),
    ).toEqual([]);
  });

  test("returns empty when input environment is absent", () => {
    const input: {
      environment: Readonly<Record<string, string | undefined>>;
      secrets: SecretSources;
    } = {
      environment: {},
      secrets: { environment: ["API_KEY"] },
    };
    Reflect.deleteProperty(input, "environment");

    expect(secretValues(input)).toEqual([]);
  });

  test("ignores non-array secret name lists", () => {
    const secrets: SecretSources = {};
    Object.defineProperty(secrets, "options", {
      enumerable: true,
      value: { 0: "--token", length: 1 },
    });

    expect(
      secretValues({
        environment: {},
        argv: ["--token", "arg-secret"],
        secrets,
      }),
    ).toEqual([]);
  });

  test("ignores inherited indices in sparse secret name lists", () => {
    const proto: Record<number, string> = { 0: "--token" };
    Object.setPrototypeOf(proto, Array.prototype);
    const options: string[] = [];
    options.length = 1;
    Object.setPrototypeOf(options, proto);

    expect(
      secretValues({
        environment: {},
        argv: ["--token", "arg-secret"],
        secrets: { options },
      }),
    ).toEqual([]);
  });

  test("ignores non-string entries in secret name lists", () => {
    const secrets: SecretSources = {};
    Object.defineProperty(secrets, "environment", {
      enumerable: true,
      value: [123],
    });

    expect(
      secretValues({
        environment: { "123": "numeric-key-secret" },
        secrets,
      }),
    ).toEqual([]);
  });

  test("reads each secret name list element once", () => {
    let optionsReads = 0;
    const options = new Proxy(["--token"], {
      get(target, property, receiver): unknown {
        if (property === "0") {
          optionsReads += 1;
          return optionsReads === 1 ? "--token" : "--decoy";
        }
        return Reflect.get(target, property, receiver);
      },
    });

    const found = secretValues({
      environment: {},
      argv: ["--token", "arg-secret", "--decoy", "decoy-secret"],
      secrets: { options },
    });

    expect(found).toEqual(["arg-secret"]);
    expect(optionsReads).toBe(1);
  });

  test("ignores non-array argv", () => {
    const input: {
      readonly environment: Readonly<Record<string, string | undefined>>;
      readonly argv?: readonly string[];
      readonly secrets?: SecretSources;
    } = {
      environment: {},
      secrets: { options: ["--token"] },
    };
    Object.defineProperty(input, "argv", {
      enumerable: true,
      value: { 0: "--token", 1: "arg-secret", length: 2 },
    });

    expect(secretValues(input)).toEqual([]);
  });

  test("ignores inherited indices in sparse argv", () => {
    const proto: Record<number, string> = { 1: "prototype-arg-secret" };
    Object.setPrototypeOf(proto, Array.prototype);
    const argv: string[] = ["--token"];
    argv.length = 2;
    Object.setPrototypeOf(argv, proto);

    expect(
      secretValues({
        environment: {},
        argv,
        secrets: { options: ["--token"] },
      }),
    ).toEqual([]);
  });

  test("ignores non-string entries in argv", () => {
    const argv: string[] = ["--token"];
    argv.length = 2;
    Object.defineProperty(argv, 1, {
      enumerable: true,
      configurable: true,
      writable: true,
      value: ["not-a-string"],
    });

    expect(
      secretValues({
        environment: {},
        argv,
        secrets: { options: ["--token"] },
      }),
    ).toEqual([]);
  });

  test("reads each argv element once", () => {
    const argvReads: Record<string, number> = {};
    let argvTokenReads = 0;
    const rawArgv = ["--token", "FIRST-READ-SECRET", "--other", "value"];
    const argv = new Proxy(rawArgv, {
      get(target, property, receiver): unknown {
        if (typeof property === "string" && /^\d+$/.test(property)) {
          argvReads[property] = (argvReads[property] ?? 0) + 1;
          if (property === "1") {
            argvTokenReads += 1;
            return argvTokenReads === 1
              ? "FIRST-READ-SECRET"
              : "SECOND-READ-DECOY";
          }
        }
        return Reflect.get(target, property, receiver);
      },
    });

    const found = secretValues({
      environment: {},
      argv,
      secrets: {
        options: ["--token"],
        fileOptions: ["--secret-file"],
      },
    });

    expect(found).toEqual(["FIRST-READ-SECRET"]);
    expect(argvReads).toEqual({ "0": 1, "1": 1, "2": 1, "3": 1 });
  });

  test("deduplicates fileOptions names", () => {
    const base = folder("secrets-dedupe-file-options-");
    const secretFile = join(base, "secret.txt");
    writeFileSync(secretFile, "file-secret-value\n");

    expect(
      secretValues({
        environment: {},
        argv: ["--secret-file", secretFile],
        secrets: { fileOptions: ["--secret-file", "--secret-file"] },
      }),
    ).toEqual(["file-secret-value\n", "file-secret-value"]);
  });

  test("deduplicates option names", () => {
    expect(
      secretValues({
        environment: {},
        argv: ["--token", "arg-secret"],
        secrets: { options: ["--token", "--token"] },
      }),
    ).toEqual(["arg-secret"]);
  });

  test("deduplicates environment names and reads each entry once", () => {
    let envReads = 0;
    const environment: Record<string, string | undefined> = {};
    Object.defineProperty(environment, "API_KEY", {
      enumerable: true,
      get() {
        envReads += 1;
        return envReads === 1 ? "FIRST-ENV-SECRET" : "SECOND-ENV-DECOY";
      },
    });

    const found = secretValues({
      environment,
      secrets: { environment: ["API_KEY", "API_KEY"] },
    });

    expect(found).toEqual(["FIRST-ENV-SECRET"]);
    expect(envReads).toBe(1);
  });

  test("ignores inherited properties on environment", () => {
    const inheritedEnvironment: Record<string, string | undefined> = {};
    Object.setPrototypeOf(inheritedEnvironment, {
      INHERITED_KEY: "prototype-secret",
    });
    expect(
      secretValues({
        environment: inheritedEnvironment,
        secrets: { environment: ["INHERITED_KEY"] },
      }),
    ).toEqual([]);
  });

  test("ignores non-string environment values", () => {
    const environment: Record<string, string | undefined> = {
      REAL_SECRET: "actual-secret",
    };
    Object.defineProperty(environment, "NON_STRING", {
      enumerable: true,
      value: ["not-a-string"],
    });

    expect(
      secretValues({
        environment,
        secrets: { environment: ["NON_STRING", "REAL_SECRET"] },
      }),
    ).toEqual(["actual-secret"]);
  });

  test("closes file descriptors on normal and error fileSecret paths", () => {
    const base = folder("secrets-fd-");
    const validFile = join(base, "secret.txt");
    const oversizeFile = join(base, "oversize.txt");
    const directoryPath = join(base, "not-a-file");
    writeFileSync(validFile, "file-secret-value\n");
    writeFileSync(oversizeFile, "x".repeat(65_537));
    mkdirSync(directoryPath);

    const iterations = 16;

    const beforeNormal = openDescriptorCount();
    for (let index = 0; index < iterations; index += 1) {
      expect(
        secretValues({
          environment: {},
          argv: ["--secret-file", validFile],
          secrets: { fileOptions: ["--secret-file"] },
        }),
      ).toEqual(["file-secret-value\n", "file-secret-value"]);
    }
    expect(openDescriptorCount()).toBe(beforeNormal);

    const beforeError = openDescriptorCount();
    for (let index = 0; index < iterations; index += 1) {
      expect(
        secretValues({
          environment: {},
          argv: ["--secret-file", oversizeFile],
          secrets: { fileOptions: ["--secret-file"] },
        }),
      ).toBeUndefined();
      expect(
        secretValues({
          environment: {},
          argv: ["--secret-file", directoryPath],
          secrets: { fileOptions: ["--secret-file"] },
        }),
      ).toBeUndefined();
    }
    expect(openDescriptorCount()).toBe(beforeError);
  });
});
