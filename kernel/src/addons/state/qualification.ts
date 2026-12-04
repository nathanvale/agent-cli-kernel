import { release } from "node:os";
import { dirname } from "node:path";
import { capabilityQualificationTable } from "./capability-qualification-table.ts";
import type { CapabilityQualificationRow } from "./capability-qualification-table.ts";
import { readDarwinBootIdentity } from "./darwin-system.ts";
import { errorCode } from "../../shared/error-code.ts";
import {
  openRootedStore,
  readHostBootIdentity,
  readHostFilesystemType,
} from "./rooted-store.ts";
import type { RootedStoreResult, StorePath } from "./rooted-store.ts";

// Interface: the capability qualification run command uses these, so a
// capability qualification record carries the add-on's own values: the boot
// identity source a row's `bootIdentitySource` must equal for its operating
// system, and the rule that turns an os.release() string into the major
// release a row's `majorRelease` must equal (decision J, Nathan, 19 November
// 2026, 13:46).
export const bootIdentitySources = Object.freeze({
  linux: "/proc/sys/kernel/random/boot_id",
  darwin: "sysctl kern.bootsessionuuid",
} as const);

export function bootIdentitySourceFor(os: string): string | undefined {
  if (os === "linux") return bootIdentitySources.linux;
  if (os === "darwin") return bootIdentitySources.darwin;
  return undefined;
}

export function majorReleaseOf(release: string): string {
  return release.split(".")[0] ?? release;
}

export const deviceFolders = [
  "root",
  "coordination",
  "operations",
  "settled",
  "staging",
] as const;
export type DeviceFolder = (typeof deviceFolders)[number];

export type FilesystemOverride =
  | number
  | string
  | { readonly name: string; readonly type: number }
  | null;

// Interface: test-entry stand-ins for what closure reads from the machine
// (journal version 2 design part 3 section 4; a device stands in for the
// state root's filesystem facts Q02.f needs, part 2 section 3). `null`
// stands for a fact that cannot be read.
export type FactOverrides = {
  readonly os?: string;
  readonly release?: string;
  readonly filesystem?: FilesystemOverride;
  readonly bootIdentity?: string | null;
  readonly devices?: Readonly<Partial<Record<DeviceFolder, number | null>>>;
};

type ObservedFilesystem =
  | { readonly kind: "type"; readonly type: number }
  | { readonly kind: "name"; readonly name: string }
  | { readonly kind: "named"; readonly type: number; readonly name: string };

type Fact<T> =
  | { readonly read: true; readonly value: T }
  | { readonly read: false; readonly why: string };

type EnvironmentFacts = {
  readonly os: string;
  readonly release: string;
  readonly majorRelease: string;
  readonly filesystem: Fact<ObservedFilesystem>;
  readonly primitive: Fact<string>;
  readonly bootIdentity: Fact<string>;
  readonly devices: Readonly<Record<DeviceFolder, Fact<number>>>;
};

export type Match =
  | {
      readonly matched: true;
      readonly label: string;
      readonly bootIdentity: string | undefined;
    }
  | { readonly matched: false; readonly detail: string };

export const unsupportedFilesystemRepairAction =
  "Move the state folder to a local disk on this machine by setting XDG_STATE_HOME to a local folder (for example ~/.local/state on the Mac, or a folder under the guest's own home), run the command again, and never share one state folder between the Mac and a guest.";

export type LocalFilesystemOptions = {
  readonly allowOverlay?: boolean;
  readonly allowMissingRoot?: boolean;
  readonly readableFoldersOnly?: boolean;
};

export type LocalFilesystemCheck =
  | { readonly allowed: true }
  | {
      readonly allowed: false;
      readonly detail: string;
      readonly repairAction: string;
    };

// Interface: `bootIdentity` reads the boot identity now, with a test entry's
// override, and is undefined when it cannot be read or is empty. A matched
// Match carries the boot identity that same match read. `localFilesystem` checks
// whether the state root sits on a local filesystem whose lock is honoured.
export type Qualification = {
  readonly source: "production" | "fixture";
  readonly match: (root: string, primitive: string | undefined) => Match;
  readonly bootIdentity: () => string | undefined;
  readonly localFilesystem: (
    root: string,
    primitive: string | undefined,
    options?: LocalFilesystemOptions,
  ) => LocalFilesystemCheck;
};

function attempt<T>(read: () => T): Fact<T> {
  try {
    return { read: true, value: read() };
  } catch (error) {
    return { read: false, why: errorCode(error) ?? "UNKNOWN" };
  }
}

function overridden<T>(
  value: T | null | undefined,
  read: () => Fact<T>,
): Fact<T> {
  if (value === undefined) return read();
  return value === null
    ? { read: false, why: "unreadable" }
    : { read: true, value };
}

function nonEmpty(fact: Fact<string>): Fact<string> {
  return fact.read && fact.value === "" ? { read: false, why: "empty" } : fact;
}

function readHostBootIdentityFor(os: string): Fact<string> {
  if (os === "linux")
    return attempt(() => readHostBootIdentity(bootIdentitySources.linux));
  if (os === "darwin") {
    const value = readDarwinBootIdentity();
    return value === undefined
      ? { read: false, why: "unreadable" }
      : { read: true, value };
  }
  return { read: false, why: "no boot identity source" };
}

function readBootIdentity(os: string, overrides: FactOverrides): Fact<string> {
  return nonEmpty(
    overridden(overrides.bootIdentity, () => readHostBootIdentityFor(os)),
  );
}

function bootIdentityOf(
  os: string,
  overrides: FactOverrides,
): string | undefined {
  const fact = readBootIdentity(os, overrides);
  return fact.read ? fact.value : undefined;
}

export function machineBootIdentity(): string | undefined {
  return bootIdentityOf(process.platform, {});
}

type OpenedStoreForFacts =
  | RootedStoreResult
  | { readonly kind: "failed"; readonly code: string };

function openStoreForFacts(root: string): OpenedStoreForFacts {
  try {
    return openRootedStore(root);
  } catch (error) {
    return { kind: "failed", code: errorCode(error) ?? "UNKNOWN" };
  }
}

function unopenedFact(
  opened: Exclude<OpenedStoreForFacts, { readonly kind: "opened" }>,
): Fact<never> {
  if (opened.kind === "failed") return { read: false, why: opened.code };
  if (opened.kind === "missing") return { read: false, why: "ENOENT" };
  return { read: false, why: opened.reason };
}

function folderDevice(
  opened: OpenedStoreForFacts,
  path: StorePath,
): Fact<number> {
  if (opened.kind !== "opened") return unopenedFact(opened);
  try {
    const inspected = opened.store.inspectFolder(path);
    if (inspected.kind === "directory")
      return { read: true, value: inspected.facts.dev };
    if (inspected.kind === "missing") return { read: false, why: "ENOENT" };
    return { read: false, why: inspected.reason };
  } catch (error) {
    return { read: false, why: errorCode(error) ?? "UNKNOWN" };
  }
}

function readDevices(
  opened: OpenedStoreForFacts,
  overrides: FactOverrides,
): Readonly<Record<DeviceFolder, Fact<number>>> {
  const device = (folder: DeviceFolder, path: StorePath) => {
    const given = overrides.devices;
    return overridden(
      given !== undefined && Object.hasOwn(given, folder)
        ? given[folder]
        : undefined,
      () => folderDevice(opened, path),
    );
  };
  return {
    root: device("root", ""),
    coordination: device("coordination", "coordination"),
    operations: device("operations", "operations"),
    settled: device("settled", "settled"),
    staging: device("staging", "staging"),
  };
}

function readAncestorFilesystem(root: string): Fact<ObservedFilesystem> {
  let current = root;
  for (;;) {
    try {
      return {
        read: true,
        value: { kind: "type", type: readHostFilesystemType(current) },
      };
    } catch (error) {
      const code = errorCode(error);
      if (code !== "ENOENT" && code !== "ENOTDIR")
        return { read: false, why: code ?? "UNKNOWN" };
      const parent = dirname(current);
      if (parent === current) return { read: false, why: "ENOENT" };
      current = parent;
    }
  }
}

function readRootFilesystem(
  opened: OpenedStoreForFacts,
  root: string,
  allowMissingRoot: boolean,
): Fact<ObservedFilesystem> {
  if (opened.kind === "missing" && allowMissingRoot)
    return readAncestorFilesystem(root);
  if (opened.kind !== "opened") return unopenedFact(opened);
  try {
    const result = opened.store.filesystemType();
    if (result.kind !== "ok") return { read: false, why: result.reason };
    return result.name !== undefined
      ? {
          read: true,
          value: { kind: "named", type: result.type, name: result.name },
        }
      : { read: true, value: { kind: "type", type: result.type } };
  } catch (error) {
    return { read: false, why: errorCode(error) ?? "UNKNOWN" };
  }
}

function filesystemOverride(
  override: FilesystemOverride | undefined,
  read: () => Fact<ObservedFilesystem>,
): Fact<ObservedFilesystem> {
  if (override === undefined) return read();
  if (override === null) return { read: false, why: "unreadable" };
  if (typeof override === "number")
    return { read: true, value: { kind: "type", type: override } };
  if (typeof override === "string")
    return override === ""
      ? { read: false, why: "empty" }
      : { read: true, value: { kind: "name", name: override } };
  return override.name === ""
    ? { read: false, why: "empty" }
    : {
        read: true,
        value: { kind: "named", name: override.name, type: override.type },
      };
}

function readFacts(
  root: string,
  primitive: string | undefined,
  overrides: FactOverrides,
  allowMissingRoot = false,
): EnvironmentFacts {
  const os = overrides.os ?? process.platform;
  const observed = overrides.release ?? release();
  const opened = openStoreForFacts(root);
  return {
    os,
    release: observed,
    majorRelease: majorReleaseOf(observed),
    filesystem: filesystemOverride(overrides.filesystem, () =>
      readRootFilesystem(opened, root, allowMissingRoot),
    ),
    primitive:
      primitive === undefined
        ? { read: false, why: "no coordination route" }
        : { read: true, value: primitive },
    bootIdentity: readBootIdentity(os, overrides),
    devices: readDevices(opened, overrides),
  };
}

function shown<T>(fact: Fact<T>, show: (value: T) => string): string {
  return fact.read ? show(fact.value) : `unreadable (${fact.why})`;
}

function hex(type: number): string {
  return `0x${type.toString(16).toUpperCase()}`;
}

function equals<T>(fact: Fact<T>, expected: T): boolean {
  return fact.read && fact.value === expected;
}

function showFilesystem(filesystem: ObservedFilesystem): string {
  switch (filesystem.kind) {
    case "type":
      return hex(filesystem.type);
    case "name":
      return filesystem.name;
    case "named":
      return `${filesystem.name} ${hex(filesystem.type)}`;
  }
}

function filesystemMatches(
  row: CapabilityQualificationRow,
  fact: Fact<ObservedFilesystem>,
): boolean {
  if (!fact.read) return false;
  switch (row.os) {
    case "linux":
      return (
        fact.value.kind !== "name" && fact.value.type === row.filesystem.type
      );
    case "darwin":
      return (
        fact.value.kind !== "type" && fact.value.name === row.filesystem.name
      );
  }
}

function rowFilesystemText(row: CapabilityQualificationRow): string {
  switch (row.os) {
    case "linux":
      return `${row.filesystem.name} ${hex(row.filesystem.type)}`;
    case "darwin":
      return row.filesystem.name;
  }
}

const rowChecks: readonly (readonly [
  string,
  (row: CapabilityQualificationRow, facts: EnvironmentFacts) => boolean,
])[] = [
  ["os", (row, facts) => row.os === facts.os],
  ["major release", (row, facts) => row.majorRelease === facts.majorRelease],
  ["filesystem", (row, facts) => filesystemMatches(row, facts.filesystem)],
  [
    "coordination route",
    (row, facts) => equals(facts.primitive, row.primitive),
  ],
  [
    "boot identity",
    (row, facts) => {
      const source = bootIdentitySourceFor(facts.os);
      return (
        facts.bootIdentity.read &&
        source !== undefined &&
        row.bootIdentitySource === source
      );
    },
  ],
];

function differences(
  row: CapabilityQualificationRow,
  facts: EnvironmentFacts,
): readonly string[] {
  return rowChecks
    .filter(([, holds]) => !holds(row, facts))
    .map(([name]) => name);
}

function deviceProblem(
  facts: EnvironmentFacts,
  options: Pick<
    LocalFilesystemOptions,
    "allowMissingRoot" | "readableFoldersOnly"
  > = {},
): string | undefined {
  const { root, ...folders } = facts.devices;
  if (!root.read) {
    if (options.allowMissingRoot === true && root.why === "ENOENT")
      return undefined;
    return "the state root's device is unreadable";
  }
  const off = Object.entries(folders)
    .filter(([, device]) =>
      options.readableFoldersOnly === true
        ? device.read && device.value !== root.value
        : !equals(device, root.value),
    )
    .map(([folder]) => `${folder}/`);
  return off.length === 0
    ? undefined
    : `not on the state root's device: ${off.join(", ")}`;
}

function observedText(facts: EnvironmentFacts): string {
  const devices = deviceFolders
    .map((folder) => `${folder} ${shown(facts.devices[folder], String)}`)
    .join(", ");
  const source = bootIdentitySourceFor(facts.os) ?? "no boot identity source";
  return [
    `os ${facts.os}`,
    `release ${facts.release} (major ${facts.majorRelease})`,
    `filesystem ${shown(facts.filesystem, showFilesystem)}`,
    `coordination route ${shown(facts.primitive, String)}`,
    `boot identity ${shown(facts.bootIdentity, () => "readable")} from ${source}`,
    `devices ${devices}`,
  ].join(", ");
}

function rowText(
  row: CapabilityQualificationRow,
  facts: EnvironmentFacts,
): string {
  const differs = differences(row, facts);
  return `${row.id} (os ${row.os}, major ${row.majorRelease}, filesystem ${rowFilesystemText(row)}, coordination route ${row.primitive}, boot identity from ${row.bootIdentitySource}): ${differs.length === 0 ? "every row field matches" : `differs in ${differs.join(", ")}`}`;
}

function matchFacts(
  rows: readonly CapabilityQualificationRow[],
  facts: EnvironmentFacts,
  label: (row: CapabilityQualificationRow) => string,
): Match {
  const devices = deviceProblem(facts);
  const row =
    devices === undefined
      ? rows.find((entry) => differences(entry, facts).length === 0)
      : undefined;
  if (row)
    return {
      matched: true,
      label: label(row),
      bootIdentity: facts.bootIdentity.read
        ? facts.bootIdentity.value
        : undefined,
    };
  const rowsText =
    rows.length === 0
      ? "no capability qualification row"
      : rows.map((entry) => rowText(entry, facts)).join("; ");
  return {
    matched: false,
    detail: `observed ${observedText(facts)}${devices === undefined ? "" : `; ${devices}`}; qualified: ${rowsText}`,
  };
}

// Platform: Linux <linux/magic.h> f_type values for local filesystems that
// honour flock(2): btrfs, ext2/3/4, xfs, tmpfs, zfs, f2fs, and bcachefs.
// Refuses NFS (0x6969), SMB/CIFS (0x517B, 0xFE534D42, 0xFF534D42), overlay
// (0x794C7630, allowed for locking only when requested), FUSE (0x65735546),
// 9p (0x01021997), and unknown types.
const linuxLocalFilesystems: ReadonlySet<number> = new Set([
  0x9123683e, 0xef53, 0x58465342, 0x01021994, 0x2fc12fc1, 0xf2f52010,
  0xca451a4e,
]);
const linuxOverlayFilesystem = 0x794c7630;

// Platform: Darwin assigns statfs f_type numbers per boot by VFS registration
// order, while the root volume "/" is always mounted on the local APFS boot
// filesystem. Matching the root volume's observed f_type accepts local APFS
// volumes across macOS releases while rejecting network mounts (NFS, SMB, AFP,
// WebDAV) and unknown filesystems without needing FFI or subprocesses.
function darwinLocalFilesystemType(): number | undefined {
  try {
    return readHostFilesystemType("/");
  } catch {
    return undefined;
  }
}

function localFilesystemAllowed(
  os: string,
  type: number,
  allowOverlay: boolean,
): boolean {
  if (os === "linux")
    return (
      linuxLocalFilesystems.has(type) ||
      (allowOverlay && type === linuxOverlayFilesystem)
    );
  if (os === "darwin") return type === darwinLocalFilesystemType();
  return false;
}

function checkLocalFilesystem(
  facts: EnvironmentFacts,
  options: LocalFilesystemOptions = {},
): LocalFilesystemCheck {
  const allowOverlay = options.allowOverlay === true;
  if (!facts.primitive.read)
    return {
      allowed: false,
      detail: `os ${facts.os}, coordination route ${facts.primitive.why}`,
      repairAction: unsupportedFilesystemRepairAction,
    };
  const devices = deviceProblem(facts, options);
  if (devices !== undefined)
    return {
      allowed: false,
      detail: `os ${facts.os}, ${devices}`,
      repairAction: unsupportedFilesystemRepairAction,
    };
  if (!facts.filesystem.read)
    return {
      allowed: false,
      detail: `os ${facts.os}, filesystem unreadable (${facts.filesystem.why})`,
      repairAction: unsupportedFilesystemRepairAction,
    };
  if (
    facts.filesystem.value.kind !== "name" &&
    localFilesystemAllowed(facts.os, facts.filesystem.value.type, allowOverlay)
  )
    return { allowed: true };
  return {
    allowed: false,
    detail: `os ${facts.os}, filesystem ${showFilesystem(facts.filesystem.value)} is not a supported local filesystem for coordination locks`,
    repairAction: unsupportedFilesystemRepairAction,
  };
}

function qualificationOver(
  source: Qualification["source"],
  rows: readonly CapabilityQualificationRow[],
  overrides: FactOverrides,
  label: (row: CapabilityQualificationRow) => string,
): Qualification {
  return Object.freeze({
    source,
    match: (root: string, primitive: string | undefined) =>
      matchFacts(rows, readFacts(root, primitive, overrides), label),
    bootIdentity: () =>
      bootIdentityOf(overrides.os ?? process.platform, overrides),
    localFilesystem: (
      root: string,
      primitive: string | undefined,
      options?: LocalFilesystemOptions,
    ) =>
      checkLocalFilesystem(
        readFacts(
          root,
          primitive,
          overrides,
          options?.allowMissingRoot === true,
        ),
        options,
      ),
  });
}

export function resolveQualification(): Qualification {
  return qualificationOver(
    "production",
    capabilityQualificationTable,
    {},
    (row) => row.id,
  );
}

function freezeRow(
  candidate: CapabilityQualificationRow,
): CapabilityQualificationRow {
  return candidate.os === "linux"
    ? Object.freeze({
        ...candidate,
        filesystem: Object.freeze({ ...candidate.filesystem }),
      })
    : Object.freeze({
        ...candidate,
        filesystem: Object.freeze({ ...candidate.filesystem }),
      });
}

export function candidateQualification(
  fixtureLabel: string,
  candidate: CapabilityQualificationRow,
  overrides: FactOverrides,
): Qualification {
  const row = freezeRow(candidate);
  return qualificationOver(
    "fixture",
    Object.freeze([row]),
    Object.freeze({
      ...overrides,
      ...(overrides.devices === undefined
        ? {}
        : { devices: Object.freeze({ ...overrides.devices }) }),
    }),
    () => `fixture:${fixtureLabel}`,
  );
}

export type CapabilityReport = {
  readonly qualification: string;
  readonly coordination: "available" | "unavailable";
  readonly coordinationRoute: string;
  readonly stoppedOwnerProof: "available" | "fixture-only" | "unavailable";
  readonly automaticReclaim: "unavailable";
  readonly humanAssistedTakeover: "unavailable";
  readonly humanOutcomeUnknownClosure: "available" | "unavailable";
  readonly reasons: readonly string[];
};
