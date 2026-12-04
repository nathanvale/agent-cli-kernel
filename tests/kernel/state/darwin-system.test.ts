import { describe, expect, test } from "bun:test";
import { statfsSync } from "node:fs";
import {
  checkedDarwinSystem,
  darwinBootSessionUuidName,
  darwinStatfsBytes,
  darwinStatfsNameBytes,
  darwinStatfsNameOffset,
  darwinStatfsTypeOffset,
  loadDarwinSystem,
  readDarwinBootIdentity,
  readDarwinStatfs,
} from "../../../kernel/src/addons/state/darwin-system.ts";
import { stoppedOwnerProblem } from "../../../kernel/src/addons/state/install.ts";
import type { Operation } from "../../../kernel/src/addons/state/store.ts";
import { machineBootIdentity } from "../../../kernel/src/addons/state/qualification.ts";

function decodeCString(bytes: Uint8Array): string {
  const nul = bytes.indexOf(0);
  return new TextDecoder().decode(nul === -1 ? bytes : bytes.subarray(0, nul));
}

function writeStatfsStruct(
  buffer: Uint8Array,
  type: number,
  name: string,
): void {
  const view = new DataView(
    buffer.buffer,
    buffer.byteOffset,
    buffer.byteLength,
  );
  view.setUint32(darwinStatfsTypeOffset, type, true);
  const encoded = new TextEncoder().encode(name);
  buffer.set(
    encoded.subarray(0, darwinStatfsNameBytes),
    darwinStatfsNameOffset,
  );
}

test("checkedDarwinSystem decodes kern.bootsessionuuid and rejects errors, empty values and out-of-range lengths", () => {
  const valid = checkedDarwinSystem("fake", {
    sysctlbyname: (name, buffer, length) => {
      expect(decodeCString(name)).toBe(darwinBootSessionUuidName);
      const bytes = new TextEncoder().encode(
        "A1B2C3D4-E5F6-7890-ABCD-EF1234567890\n\0",
      );
      buffer.set(bytes);
      length[0] = BigInt(bytes.byteLength);
      return 0;
    },
    statfs: () => -1,
  });
  expect(valid.ok).toBe(true);
  if (valid.ok)
    expect(valid.readBootIdentity()).toBe(
      "A1B2C3D4-E5F6-7890-ABCD-EF1234567890",
    );

  const failingCases: readonly (readonly [
    string,
    (name: Uint8Array, buffer: Uint8Array, length: BigUint64Array) => number,
  ])[] = [
    ["non-zero return", () => -1],
    [
      "zero length",
      (_name, _buffer, length) => {
        length[0] = 0n;
        return 0;
      },
    ],
    [
      "length exceeding buffer",
      (_name, buffer, length) => {
        length[0] = BigInt(buffer.byteLength + 1);
        return 0;
      },
    ],
    [
      "whitespace-only value",
      (_name, buffer, length) => {
        const bytes = new TextEncoder().encode("   \n\0");
        buffer.set(bytes);
        length[0] = BigInt(bytes.byteLength);
        return 0;
      },
    ],
  ];

  for (const [label, sysctlbyname] of failingCases) {
    const system = checkedDarwinSystem("fake", {
      sysctlbyname,
      statfs: () => -1,
    });
    expect({ label, ok: system.ok }).toEqual({ label, ok: true });
    if (system.ok)
      expect({ label, value: system.readBootIdentity() }).toEqual({
        label,
        value: undefined,
      });
  }
});

test("checkedDarwinSystem decodes arm64 struct statfs f_type at byte 60 and f_fstypename at byte 72", () => {
  expect(darwinStatfsBytes).toBe(2168);
  expect(darwinStatfsTypeOffset).toBe(60);
  expect(darwinStatfsNameOffset).toBe(72);
  expect(darwinStatfsNameBytes).toBe(16);

  const apfs = checkedDarwinSystem("fake", {
    sysctlbyname: () => -1,
    statfs: (path, buffer) => {
      expect(decodeCString(path)).toBe("/Users/test/state");
      expect(buffer.byteLength).toBe(darwinStatfsBytes);
      writeStatfsStruct(buffer, 24, "apfs");
      return 0;
    },
  });
  expect(apfs.ok).toBe(true);
  if (apfs.ok) {
    expect(apfs.readStatfs("/Users/test/state")).toEqual({
      type: 24,
      name: "apfs",
    });
    expect(apfs.readStatfs("")).toBeUndefined();
    expect(apfs.readStatfs("/bad\0path")).toBeUndefined();
  }

  const fullWidth = checkedDarwinSystem("fake", {
    sysctlbyname: () => -1,
    statfs: (_path, buffer) => {
      writeStatfsStruct(buffer, 0x1234, "abcdefghijklmnop");
      return 0;
    },
  });
  if (fullWidth.ok)
    expect(fullWidth.readStatfs("/")).toEqual({
      type: 0x1234,
      name: "abcdefghijklmnop",
    });

  const emptyName = checkedDarwinSystem("fake", {
    sysctlbyname: () => -1,
    statfs: (_path, buffer) => {
      writeStatfsStruct(buffer, 24, "");
      return 0;
    },
  });
  if (emptyName.ok) expect(emptyName.readStatfs("/")).toBeUndefined();

  const failed = checkedDarwinSystem("fake", {
    sysctlbyname: () => -1,
    statfs: (_path, buffer) => {
      writeStatfsStruct(buffer, 24, "apfs");
      return -1;
    },
  });
  if (failed.ok) expect(failed.readStatfs("/")).toBeUndefined();
});

test("loadDarwinSystem reports a load failure without throwing for a missing library", () => {
  const missing = loadDarwinSystem("/nonexistent/libSystem.B.dylib");
  expect(missing.ok).toBe(false);
  if (!missing.ok) {
    expect(missing.library).toBe("/nonexistent/libSystem.B.dylib");
    expect(missing.step).toStartWith("load: ");
  }
});

describe.if(process.platform === "darwin")(
  "Darwin real machine readers",
  () => {
    test("readDarwinBootIdentity returns a non-empty boot session UUID matching machineBootIdentity and gates delegate-admitted", () => {
      const boot = readDarwinBootIdentity();
      expect(boot).toBeDefined();
      expect(boot?.length ?? 0).toBeGreaterThan(0);
      expect(boot).not.toBe("planted-earlier-boot");
      expect(machineBootIdentity()).toBe(boot);
      const operationWith = (startedBoot: string): Operation => ({
        revision: "rev-1",
        intent: {
          operationId: "op-darwin-live",
          commandIdentity: "sx.apply",
          runId: "run-1",
          effects: ["e"],
          scope: { resources: [], invariants: [], unknown: false, keys: [] },
          revisions: {},
          facts: null,
          approval: null,
          closes: null,
          owner: { lease: "owner.lease", pid: 1, startedAt: 1 },
          coordination: [],
        },
        intentBytes: new Uint8Array(),
        eventBytes: new Uint8Array(),
        events: [
          {
            kind: "delegate-admitted",
            effect: "e",
            payload: { effect: "e", boot: startedBoot },
          },
        ],
        tornTail: false,
        recordHiddenInTornTail: false,
        closure: undefined,
        closureDamaged: false,
        status: "unresolved",
      });
      expect(stoppedOwnerProblem(operationWith(boot ?? ""), boot)).toBe(
        "delegate-recorded",
      );
      expect(
        stoppedOwnerProblem(operationWith("planted-earlier-boot"), boot),
      ).toBeUndefined();
    });

    test("readDarwinStatfs returns apfs and matches statfsSync f_type for root volume", () => {
      const stats = readDarwinStatfs("/");
      expect(stats).toBeDefined();
      expect(stats?.name).toBe("apfs");
      expect(stats?.type).toBe(statfsSync("/").type);
    });
  },
);
