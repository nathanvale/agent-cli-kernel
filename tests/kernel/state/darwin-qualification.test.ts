import { expect, test } from "bun:test";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { movedStateRoot } from "../../../kernel/src/addons/state/capability-qualification-table.ts";
import type { CapabilityQualificationRow } from "../../../kernel/src/addons/state/capability-qualification-table.ts";
import { stoppedOwnerProblem } from "../../../kernel/src/addons/state/install.ts";
import type { Operation } from "../../../kernel/src/addons/state/store.ts";
import {
  bootIdentitySourceFor,
  bootIdentitySources,
  candidateQualification,
} from "../../../kernel/src/addons/state/qualification.ts";
import type { FilesystemOverride } from "../../../kernel/src/addons/state/qualification.ts";
import { ownedFolders } from "../../support/fixture-files.ts";

const folder = ownedFolders();

function makeStateRoot(): string {
  const root = folder("c3-darwin-qual-");
  for (const name of ["coordination", "operations", "settled", "staging"])
    mkdirSync(join(root, name), { mode: 0o700 });
  return root;
}

const sharedRowFields = {
  majorRelease: "27",
  observedRelease: "27.2.0",
  primitive: "test route",
  processIdentity: "boot identity only",
  namespace: "test entry",
  delegatedWriters: "none",
  failureCases: [movedStateRoot],
  evidence: {
    record: "none",
    review: { session: "none", date: "none", record: "none" },
  },
} as const;

const linuxRow: CapabilityQualificationRow = {
  ...sharedRowFields,
  id: "linux-27-btrfs",
  os: "linux",
  filesystem: { name: "btrfs", type: 0x9123683e },
  bootIdentitySource: "/proc/sys/kernel/random/boot_id",
};

const darwinRow: CapabilityQualificationRow = {
  ...sharedRowFields,
  id: "darwin-27-apfs",
  os: "darwin",
  filesystem: { name: "apfs" },
  bootIdentitySource: "sysctl kern.bootsessionuuid",
};

test("bootIdentitySourceFor returns each supported operating system's source and undefined otherwise", () => {
  expect(bootIdentitySources).toEqual({
    linux: "/proc/sys/kernel/random/boot_id",
    darwin: "sysctl kern.bootsessionuuid",
  });
  expect(bootIdentitySourceFor("linux")).toBe(
    "/proc/sys/kernel/random/boot_id",
  );
  expect(bootIdentitySourceFor("darwin")).toBe("sysctl kern.bootsessionuuid");
  expect(bootIdentitySourceFor("freebsd")).toBeUndefined();
  expect(bootIdentitySourceFor("win32")).toBeUndefined();
  expect(bootIdentitySourceFor("toString")).toBeUndefined();
});

function expectedGridOutcome(
  row: CapabilityQualificationRow,
  os: "linux" | "darwin" | "freebsd",
  bootReadable: boolean,
  matchesLinuxFs: boolean,
  matchesDarwinFs: boolean,
) {
  const osMatch = row.os === os;
  const bootSource =
    os === "linux"
      ? "/proc/sys/kernel/random/boot_id"
      : os === "darwin"
        ? "sysctl kern.bootsessionuuid"
        : undefined;
  const bootMatch =
    bootReadable &&
    bootSource !== undefined &&
    row.bootIdentitySource === bootSource;
  const fsMatch = row.os === "linux" ? matchesLinuxFs : matchesDarwinFs;
  return {
    osMatch,
    bootMatch,
    fsMatch,
    matched: osMatch && bootMatch && fsMatch,
  };
}

function assertGridCell(
  root: string,
  cellLabel: string,
  row: CapabilityQualificationRow,
  os: "linux" | "darwin" | "freebsd",
  bootIdentity: string | null,
  bootReadable: boolean,
  filesystem: FilesystemOverride,
  matchesLinuxFs: boolean,
  matchesDarwinFs: boolean,
): void {
  const result = candidateQualification("grid", row, {
    os,
    release: "27.2.0",
    filesystem,
    bootIdentity,
  }).match(root, "test route");
  const expected = expectedGridOutcome(
    row,
    os,
    bootReadable,
    matchesLinuxFs,
    matchesDarwinFs,
  );
  expect({
    case: cellLabel,
    matched: result.matched,
    label: result.matched ? result.label : undefined,
    bootIdentity: result.matched ? result.bootIdentity : undefined,
  }).toEqual({
    case: cellLabel,
    matched: expected.matched,
    label: expected.matched ? "fixture:grid" : undefined,
    bootIdentity: expected.matched ? "boot-one" : undefined,
  });
  if (result.matched) return;
  const expectedDiffers = [
    ...(expected.osMatch ? [] : ["os"]),
    ...(expected.fsMatch ? [] : ["filesystem"]),
    ...(expected.bootMatch ? [] : ["boot identity"]),
  ];
  expect(result.detail).toEndWith(
    `): differs in ${expectedDiffers.join(", ")}`,
  );
}

test("generated grid: a row matches only on its own operating system's boot identity source and filesystem rule", () => {
  const root = makeStateRoot();
  const osValues = ["linux", "darwin", "freebsd"] as const;
  const bootFacts: readonly (readonly [string, string | null, boolean])[] = [
    ["read", "boot-one", true],
    ["unreadable", null, false],
    ["empty", "", false],
  ];
  const filesystemFacts: readonly (readonly [
    string,
    FilesystemOverride,
    boolean,
    boolean,
  ])[] = [
    ["linux-btrfs-type", 0x9123683e, true, false],
    ["linux-ext4-type", 0xef53, false, false],
    ["darwin-apfs-name", "apfs", false, true],
    ["darwin-nfs-name", "nfs", false, false],
    ["darwin-apfs-named", { name: "apfs", type: 0x18 }, false, true],
    ["darwin-nfs-named", { name: "nfs", type: 0x18 }, false, false],
    ["empty-name", "", false, false],
    ["unreadable", null, false, false],
  ];
  const rows: readonly (readonly [string, CapabilityQualificationRow])[] = [
    ["linux-row", linuxRow],
    ["darwin-row", darwinRow],
    [
      "darwin-row-with-linux-boot-source",
      { ...darwinRow, bootIdentitySource: "/proc/sys/kernel/random/boot_id" },
    ],
    [
      "linux-row-with-darwin-boot-source",
      { ...linuxRow, bootIdentitySource: "sysctl kern.bootsessionuuid" },
    ],
  ];

  for (const [rowLabel, row] of rows)
    for (const os of osValues)
      for (const [bootLabel, bootIdentity, bootReadable] of bootFacts)
        for (const [
          fsLabel,
          filesystem,
          matchesLinuxFs,
          matchesDarwinFs,
        ] of filesystemFacts)
          assertGridCell(
            root,
            `${rowLabel}/${os}/${bootLabel}/${fsLabel}`,
            row,
            os,
            bootIdentity,
            bootReadable,
            filesystem,
            matchesLinuxFs,
            matchesDarwinFs,
          );
});

test("Darwin boot identity refuses same-boot delegate-admitted and permits earlier-boot closure", () => {
  const root = makeStateRoot();
  const matched = candidateQualification("darwin-delegate", darwinRow, {
    os: "darwin",
    release: "27.2.0",
    filesystem: "apfs",
    bootIdentity: "darwin-boot-current",
  }).match(root, "test route");
  expect(matched).toEqual({
    matched: true,
    label: "fixture:darwin-delegate",
    bootIdentity: "darwin-boot-current",
  });
  const boot = matched.matched ? matched.bootIdentity : undefined;
  const operationWith = (startedBoot: string | undefined): Operation => ({
    revision: "rev-1",
    intent: {
      operationId: "op-darwin",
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
        payload:
          startedBoot === undefined
            ? { effect: "e" }
            : { effect: "e", boot: startedBoot },
      },
    ],
    tornTail: false,
    recordHiddenInTornTail: false,
    closure: undefined,
    closureDamaged: false,
    status: "unresolved",
  });
  expect(stoppedOwnerProblem(operationWith("darwin-boot-current"), boot)).toBe(
    "delegate-recorded",
  );
  expect(
    stoppedOwnerProblem(operationWith("darwin-boot-earlier"), boot),
  ).toBeUndefined();
  expect(
    stoppedOwnerProblem(operationWith("darwin-boot-earlier"), undefined),
  ).toBe("delegate-recorded");
});
