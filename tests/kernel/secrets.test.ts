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
  test("reads untrusted argv, option lists, and environment entries at most once", () => {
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

    let fileOptionsReads = 0;
    const fileOptions = new Proxy(["--secret-file"], {
      get(target, property, receiver): unknown {
        if (property === "0") {
          fileOptionsReads += 1;
          return fileOptionsReads === 1 ? "--secret-file" : "--other-file";
        }
        return Reflect.get(target, property, receiver);
      },
    });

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
      argv,
      secrets: {
        options,
        fileOptions,
        environment: ["API_KEY", "API_KEY"],
      },
    });

    expect(found).toEqual(["FIRST-READ-SECRET", "FIRST-ENV-SECRET"]);
    expect(argvReads).toEqual({ "0": 1, "1": 1, "2": 1, "3": 1 });
    expect(optionsReads).toBe(1);
    expect(fileOptionsReads).toBe(1);
    expect(envReads).toBe(1);
  });

  test("ignores inherited properties on input and secrets", () => {
    const inheritedSecrets: SecretSources = {};
    Object.setPrototypeOf(inheritedSecrets, {
      options: ["--token"],
      environment: ["OWN_KEY"],
    });
    expect(
      secretValues({
        environment: { OWN_KEY: "own-secret" },
        argv: ["--token", "arg-secret"],
        secrets: inheritedSecrets,
      }),
    ).toEqual([]);

    const inheritedInput: {
      readonly environment: Readonly<Record<string, string | undefined>>;
      readonly argv?: readonly string[];
      readonly secrets?: SecretSources;
    } = { environment: { OWN_KEY: "own-secret" } };
    Object.setPrototypeOf(inheritedInput, {
      argv: ["--token", "arg-secret"],
      secrets: { options: ["--token"], environment: ["OWN_KEY"] },
    });
    expect(secretValues(inheritedInput)).toEqual([]);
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
