import { cpSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { expect, test } from "bun:test";
import {
  command,
  commonCauses,
  contractFor,
  emptyInput,
  runInProcess,
  station,
  stationDefaults,
  unchangedEffects,
  versionReader,
} from "../../kernel/src/kernel/index.ts";
import type {
  MinorFields,
  ValidateEnvelopeOptions,
} from "../../kernel/src/kernel/index.ts";
import {
  envelopeBaseMinor,
  resultBaseMinor,
} from "../../kernel/src/kernel/validation/version.ts";
import { testFolder } from "../support/test-folder.ts";
import {
  processWatchdog,
  spawnBounded,
} from "./kernel-repair/swarm-process.ts";

function makeReadDeclaration() {
  const readStation = station(commonCauses, {
    ...stationDefaults,
    commandIdentity: "specimen.read",
    causeCode: "SUCCESS_UNCHANGED",
    trigger: "Read completed.",
    repairAction: null,
    guidance: { next: { kind: "done" } },
    independentObservable: "Read output.",
  });
  const readCommand = command({
    identity: "specimen.read",
    route: ["read"],
    summary: "Read specimen state.",
    input: emptyInput,
    capabilities: {},
    stations: [readStation],
    run: (_input, context) =>
      context.result(readStation, {
        message: "Read complete.",
        data: { value: "ok" },
        effects: unchangedEffects,
      }),
  });
  return { readCommand, readStation };
}

function makeValidatorContract() {
  const { readCommand } = makeReadDeclaration();
  return contractFor({ cli: "specimen", commands: [readCommand] });
}

function baseEnvelope(contractVersion: string) {
  return {
    contractVersion,
    message: "Read complete.",
    availablePaths: [],
    result: {
      runId: "run-1",
      commandIdentity: "specimen.read",
      outcome: "success",
      effectClass: "inspect",
      transactionState: "unchanged",
      causeCode: "SUCCESS_UNCHANGED",
      failureClass: null,
      exitCode: 0,
      data: { value: "ok" },
      retryable: false,
      repairAction: null,
      effects: {
        completed: [],
        remaining: [],
        uncertain: [],
        inventoryComplete: true,
      },
      next: { kind: "done" },
    },
  };
}

test("validator accepts newer minor versions with optional additions across the minor class", async () => {
  const validator = makeValidatorContract();
  const minors = [1, 2, 3, 7, 10, 42, 100];
  for (const minor of minors) {
    const version = `3.${String(minor)}.0`;
    const envelope = {
      ...baseEnvelope(version),
      futureEnvelopeField: { minor, note: "optional" },
      result: {
        ...baseEnvelope(version).result,
        futureResultField: `tag-${String(minor)}`,
      },
    };
    const checked = await validator.validate(envelope);
    expect(checked.ok).toBe(true);
    if (checked.ok) {
      expect(checked.value.contractVersion).toBe(version);
      expect(checked.value.result.commandIdentity).toBe("specimen.read");
      expect(checked.value.result.data).toEqual({ value: "ok" });
    }
  }
});

test("validator still strictly checks known 3.0.0 fields on a newer minor version", async () => {
  const validator = makeValidatorContract();
  const validNewer = {
    ...baseEnvelope("3.1.0"),
    futureEnvelopeField: "ignored",
    result: {
      ...baseEnvelope("3.1.0").result,
      futureResultField: "ignored",
    },
  };
  expect((await validator.validate(validNewer)).ok).toBe(true);

  const missingMessage: Record<string, unknown> = {
    contractVersion: "3.1.0",
    availablePaths: [],
    result: validNewer.result,
    futureEnvelopeField: "ignored",
  };
  const missingMessageResult = await validator.validate(missingMessage);
  expect(missingMessageResult).toEqual({
    ok: false,
    path: "$",
    reason: "invalid envelope shape or correlation",
  });

  const invalidKnownCases: readonly (readonly [unknown, string, string])[] = [
    [
      { ...validNewer, message: "" },
      "$",
      "invalid envelope shape or correlation",
    ],
    [
      { ...validNewer, availablePaths: ["specimen.undeclared"] },
      "availablePaths",
      "undeclared identity",
    ],
    [
      { ...validNewer, result: { ...validNewer.result, exitCode: 75 } },
      "$",
      "invalid envelope shape or correlation",
    ],
    [
      {
        ...validNewer,
        result: { ...validNewer.result, transactionState: "unknown" },
      },
      "$",
      "invalid envelope shape or correlation",
    ],
    [
      {
        ...validNewer,
        result: { ...validNewer.result, commandIdentity: "specimen.unknown" },
      },
      "result",
      "undeclared command, station or effect class",
    ],
    [
      { ...validNewer, futureEnvelopeField: new Date() },
      "$",
      "not plain bounded JSON",
    ],
  ];
  for (const [bad, path, reason] of invalidKnownCases)
    expect(await validator.validate(bad)).toEqual({ ok: false, path, reason });
});

test("validator declines unknown extra fields on 3.0.0 envelopes and results", async () => {
  const validator = makeValidatorContract();
  expect((await validator.validate(baseEnvelope("3.0.0"))).ok).toBe(true);
  expect(
    await validator.validate({
      ...baseEnvelope("3.0.0"),
      unexpectedEnvelopeField: true,
    }),
  ).toEqual({
    ok: false,
    path: "$",
    reason: "invalid envelope shape or correlation",
  });
  expect(
    await validator.validate({
      ...baseEnvelope("3.0.0"),
      result: {
        ...baseEnvelope("3.0.0").result,
        unexpectedResultField: true,
      },
    }),
  ).toEqual({
    ok: false,
    path: "$",
    reason: "invalid envelope shape or correlation",
  });
});

test("validator declines other major versions and malformed versions across the version class", async () => {
  const validator = makeValidatorContract();
  const otherMajors = [0, 1, 2, 4, 5, 9, 10];
  for (const major of otherMajors) {
    for (const minor of [0, 1, 5]) {
      const version = `${String(major)}.${String(minor)}.0`;
      expect(await validator.validate(baseEnvelope(version))).toEqual({
        ok: false,
        path: "contractVersion",
        reason: "other-major",
      });
    }
  }

  const malformedVersions: readonly unknown[] = [
    "3.0.1",
    "3.1.1",
    "3.0",
    "3",
    "v3.0.0",
    "03.0.0",
    "3.01.0",
    "",
    null,
    undefined,
    300,
    {},
  ];
  for (const badVersion of malformedVersions) {
    expect(
      await validator.validate({
        ...baseEnvelope("3.0.0"),
        contractVersion: badVersion,
      }),
    ).toEqual({
      ok: false,
      path: "contractVersion",
      reason: "malformed",
    });
  }
});

test("versionReader names the incompatible version when a newer minor adds a required field", () => {
  const base: MinorFields = {
    minor: 0,
    fields: { message: { required: true, meaning: "Observed result." } },
    commonCauses: ["SUCCESS_UNCHANGED"],
  };
  const incompatible: MinorFields = {
    minor: 1,
    fields: {
      ...base.fields,
      mustUnderstand: { required: true, meaning: "Required in 3.1.0." },
    },
    commonCauses: base.commonCauses,
  };
  expect(() => versionReader([base, incompatible])).toThrow(
    /3\.1\.0.*mustUnderstand/,
  );
});

test("contract.validate accepts compatible minorTables and declines required additions naming the version", async () => {
  const validator = makeValidatorContract();

  const optionalEnvelopeMinor1: MinorFields = {
    minor: 1,
    fields: {
      ...envelopeBaseMinor.fields,
      hint: { required: false, meaning: "Optional caller hint." },
    },
    commonCauses: envelopeBaseMinor.commonCauses,
  };
  const optionalResultMinor1: MinorFields = {
    minor: 1,
    fields: {
      ...resultBaseMinor.fields,
      traceId: { required: false, meaning: "Optional trace identifier." },
    },
    commonCauses: resultBaseMinor.commonCauses,
  };

  const compatibleOptions: ValidateEnvelopeOptions = {
    minorTables: [envelopeBaseMinor, optionalEnvelopeMinor1],
    resultMinorTables: [resultBaseMinor, optionalResultMinor1],
  };
  const accepted = await validator.validate(
    {
      ...baseEnvelope("3.1.0"),
      hint: "optional-value",
      result: { ...baseEnvelope("3.1.0").result, traceId: "trace-1" },
    },
    compatibleOptions,
  );
  expect(accepted.ok).toBe(true);
  if (accepted.ok) expect(accepted.value.contractVersion).toBe("3.1.0");

  const undeclaredInKnownMinor = await validator.validate(
    {
      ...baseEnvelope("3.1.0"),
      notInMinor1: "rejected",
    },
    {
      minorTables: [envelopeBaseMinor, optionalEnvelopeMinor1],
    },
  );
  expect(undeclaredInKnownMinor).toEqual({
    ok: false,
    path: "$",
    reason: "invalid envelope shape or correlation",
  });

  const undeclaredInKnownResultMinor = await validator.validate(
    {
      ...baseEnvelope("3.1.0"),
      result: {
        ...baseEnvelope("3.1.0").result,
        notInResultMinor1: "rejected",
      },
    },
    {
      resultMinorTables: [resultBaseMinor, optionalResultMinor1],
    },
  );
  expect(undeclaredInKnownResultMinor).toEqual({
    ok: false,
    path: "$",
    reason: "invalid envelope shape or correlation",
  });

  const baseUnaffectedByIncompatibleMinor1 = await validator.validate(
    baseEnvelope("3.0.0"),
    {
      minorTables: [
        envelopeBaseMinor,
        {
          minor: 1,
          fields: {
            ...envelopeBaseMinor.fields,
            mustUnderstand: {
              required: true,
              meaning: "Required field unknown to 3.0.0.",
            },
          },
          commonCauses: envelopeBaseMinor.commonCauses,
        },
      ],
    },
  );
  expect(baseUnaffectedByIncompatibleMinor1.ok).toBe(true);
  expect(Object.isFrozen(envelopeBaseMinor)).toBe(true);
  expect(Object.isFrozen(resultBaseMinor)).toBe(true);

  const requiredEnvelopeMinor1: MinorFields = {
    minor: 1,
    fields: {
      ...envelopeBaseMinor.fields,
      mustUnderstand: {
        required: true,
        meaning: "Required field unknown to 3.0.0.",
      },
    },
    commonCauses: envelopeBaseMinor.commonCauses,
  };
  const declinedEnvelope = await validator.validate(
    { ...baseEnvelope("3.1.0"), mustUnderstand: "value" },
    {
      minorTables: [envelopeBaseMinor, requiredEnvelopeMinor1],
    },
  );
  expect(declinedEnvelope.ok).toBe(false);
  if (!declinedEnvelope.ok) {
    expect(declinedEnvelope.path).toBe("contractVersion");
    expect(declinedEnvelope.reason).toContain("3.1.0");
    expect(declinedEnvelope.reason).toContain("mustUnderstand");
  }

  const requiredResultMinor1: MinorFields = {
    minor: 1,
    fields: {
      ...resultBaseMinor.fields,
      requiredToken: {
        required: true,
        meaning: "Required result field unknown to 3.0.0.",
      },
    },
    commonCauses: resultBaseMinor.commonCauses,
  };
  const declinedResult = await validator.validate(
    {
      ...baseEnvelope("3.1.0"),
      result: { ...baseEnvelope("3.1.0").result, requiredToken: "tok" },
    },
    {
      resultMinorTables: [resultBaseMinor, requiredResultMinor1],
    },
  );
  expect(declinedResult.ok).toBe(false);
  if (!declinedResult.ok) {
    expect(declinedResult.path).toBe("contractVersion");
    expect(declinedResult.reason).toContain("3.1.0");
    expect(declinedResult.reason).toContain("requiredToken");
  }
});

test("newer minor ignores prototype-named extra keys safely", async () => {
  const validator = makeValidatorContract();
  const raw = JSON.stringify(baseEnvelope("3.1.0")).replace(
    /\}$/,
    ',"__proto__":1,"toString":"x","constructor":"y"}',
  );
  const parsed: unknown = JSON.parse(raw);
  const checked = await validator.validate(parsed);
  expect(checked.ok).toBe(true);
  if (checked.ok) {
    expect(checked.value.contractVersion).toBe("3.1.0");
    expect(Object.hasOwn(checked.value, "__proto__")).toBe(false);
    expect(Object.hasOwn(checked.value, "toString")).toBe(false);
  }
});

function patchCopiedKernelToMinor1(copiedKernel: string): void {
  const versionPath = join(copiedKernel, "src/kernel/validation/version.ts");
  const versionSource = readFileSync(versionPath, "utf8");
  const patchedVersion = versionSource
    .replace(
      'export const contractVersion = "3.0.0";',
      'export const contractVersion = "3.1.0";',
    )
    .replace(
      '    diagnostics: {\n      required: false,\n      meaning: "Optional diagnostics accounting summary.",\n    },',
      '    diagnostics: {\n      required: false,\n      meaning: "Optional diagnostics accounting summary.",\n    },\n    minorAnnotation: {\n      required: false,\n      meaning: "Optional 3.1.0 envelope annotation.",\n    },',
    );
  if (patchedVersion === versionSource)
    throw new Error("Failed to patch version.ts in copied 3.1.0 kernel.");
  writeFileSync(versionPath, patchedVersion);

  const resultPath = join(copiedKernel, "src/kernel/validation/result.ts");
  const resultSource = readFileSync(resultPath, "utf8");
  const patchedResult = resultSource.replace(
    '["diagnostics"]',
    '["diagnostics", "minorAnnotation"]',
  );
  if (patchedResult === resultSource)
    throw new Error("Failed to patch result.ts in copied 3.1.0 kernel.");
  writeFileSync(resultPath, patchedResult);

  const indexPath = join(copiedKernel, "src/kernel/index.ts");
  const indexSource = readFileSync(indexPath, "utf8");
  const patchedIndex = indexSource.replace(
    "      return await validate({\n        contractVersion,\n        message,\n        availablePaths,",
    '      return await validate({\n        contractVersion,\n        message,\n        availablePaths,\n        minorAnnotation: "from-3.1.0-cli",',
  );
  if (patchedIndex === indexSource)
    throw new Error("Failed to patch index.ts in copied 3.1.0 kernel.");
  writeFileSync(indexPath, patchedIndex);
}

test(
  "cross-version proof: CLI on a separate 3.1.0 kernel copy validates on the 3.0.0 validator",
  async () => {
    const emitter = makeValidatorContract();
    const validator = makeValidatorContract();
    const ownRun = await runInProcess(emitter)(["read", "--json"]);
    expect(ownRun.kind).toBe("envelope");
    if (ownRun.kind !== "envelope") throw new Error("Expected envelope run.");
    expect(ownRun.exitCode).toBe(0);
    const ownParsed: unknown = JSON.parse(JSON.stringify(ownRun.envelope));
    const ownChecked = await validator.validate(ownParsed);
    expect(ownChecked.ok).toBe(true);
    if (!ownChecked.ok)
      throw new Error("Expected own 3.0.0 result to validate.");
    expect(ownChecked.value.contractVersion).toBe("3.0.0");

    const workDir = testFolder("contract-minor-version-");
    try {
      const sourceKernel = resolve(import.meta.dir, "../../kernel");
      const copiedKernel = join(workDir, "kernel");
      cpSync(sourceKernel, copiedKernel, { recursive: true });
      patchCopiedKernelToMinor1(copiedKernel);

      const cliScript = join(workDir, "cli-3-1-0.ts");
      writeFileSync(
        cliScript,
        [
          'import { command, commonCauses, contractFor, emptyInput, runProcess, station, stationDefaults, unchangedEffects } from "./kernel/src/kernel/index.ts";',
          "const readStation = station(commonCauses, {",
          "  ...stationDefaults,",
          '  commandIdentity: "specimen.read",',
          '  causeCode: "SUCCESS_UNCHANGED",',
          '  trigger: "Read completed.",',
          "  repairAction: null,",
          '  guidance: { next: { kind: "done" } },',
          '  independentObservable: "Read output.",',
          "});",
          "const readCommand = command({",
          '  identity: "specimen.read",',
          '  route: ["read"],',
          '  summary: "Read specimen state.",',
          "  input: emptyInput,",
          "  capabilities: {},",
          "  stations: [readStation],",
          "  run: (_input, context) =>",
          "    context.result(readStation, {",
          '      message: "Read complete.",',
          '      data: { value: "ok" },',
          "      effects: unchangedEffects,",
          "    }),",
          "});",
          'const contract = contractFor({ cli: "specimen", commands: [readCommand] });',
          "await runProcess(contract)(process.argv.slice(2));",
          "",
        ].join("\n"),
      );

      const spawned = await spawnBounded(
        [process.execPath, cliScript, "read", "--json"],
        {
          cwd: workDir,
          env: { ...process.env },
        },
      );
      expect(spawned.signal).toBeUndefined();
      expect(spawned.stderr).toBe("");
      expect(spawned.exit).toBe(0);

      const rawEnvelope: unknown = JSON.parse(spawned.stdout);
      expect(
        typeof rawEnvelope === "object" &&
          rawEnvelope !== null &&
          Reflect.get(rawEnvelope, "contractVersion"),
      ).toBe("3.1.0");
      expect(
        typeof rawEnvelope === "object" &&
          rawEnvelope !== null &&
          Reflect.get(rawEnvelope, "minorAnnotation"),
      ).toBe("from-3.1.0-cli");

      const crossChecked = await validator.validate(rawEnvelope);
      expect(crossChecked.ok).toBe(true);
      if (crossChecked.ok) {
        expect(crossChecked.value.contractVersion).toBe("3.1.0");
        expect(crossChecked.value.result.data).toEqual({ value: "ok" });
        expect(Object.hasOwn(crossChecked.value, "minorAnnotation")).toBe(
          false,
        );
      }
    } finally {
      rmSync(workDir, { recursive: true, force: true });
    }
  },
  processWatchdog(1),
);
