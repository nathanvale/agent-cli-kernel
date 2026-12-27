import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { lateFailureGuardPath } from "./late-failure-guard-replay.ts";
import { hunksOf, idOrder } from "./planted-fault-patch.ts";
import { readOptionalDirectory, readOptionalUtf8 } from "./read-file.ts";

export type RecordEntry = { readonly file: string; readonly entry: unknown };

export type FolderFile = {
  readonly file: string;
  readonly id: string;
  readonly text: string;
};

export const recordsPath = "tests/planted-faults/fault-records";
export const patchFolder = "tests/planted-faults/patches";
const fileExtension = ".json";
const systemNoise = ".DS_Store";

export type Fault = {
  id: string;
  patch: string;
  testFile: string;
  title: string;
  source: string;
  keepLateFailureGuard?: true;
};

type RequiredFaultField = "id" | "patch" | "testFile" | "title" | "source";

const repairFor: { readonly [name in RequiredFaultField]: string } = {
  id: "name it <fix short sha>-<source file name>.",
  patch: `name the planted fault's patch under ${patchFolder}.`,
  testFile: "name a test file relative to the repository root.",
  title:
    "name the bun test -t pattern that selects the test that kills the planted fault.",
  source: "name it <fix short sha> <fix subject>.",
};

export function recordFile(id: string): string {
  return `${recordsPath}/${id}${fileExtension}`;
}

export function folderFiles(
  root: string,
  folder: string,
  kind: string,
): FolderFile[] {
  const list = `${folder}${fileExtension}`;
  if (existsSync(join(root, list)))
    throw new Error(
      `${list} is the old single list of each ${kind}, which nothing reads any more. Repair: move each entry in it to its own file, ${folder}/<id>${fileExtension}, then delete ${list}.`,
    );
  const entries = readOptionalDirectory(join(root, folder));
  if (entries === undefined) return [];
  return entries
    .filter((entry) => entry.name !== systemNoise)
    .map((entry) => {
      const file = `${folder}/${entry.name}`;
      const notOne = () =>
        new Error(
          `${file} is not a ${kind} file. Repair: keep each ${kind} as a plain file named <id>${fileExtension}, with no leading dot, and nothing else in ${folder}.`,
        );
      if (!entry.isFile()) throw notOne();
      if (entry.name.startsWith(".")) throw notOne();
      if (!entry.name.endsWith(fileExtension)) throw notOne();
      return {
        file,
        id: entry.name.slice(0, -fileExtension.length),
        text: readFileSync(join(root, file), "utf8"),
      };
    })
    .toSorted((left, right) => idOrder(left.id, right.id));
}

function parsedEntry(where: string, stem: string, text: string): RecordEntry {
  let entry: unknown;
  try {
    entry = JSON.parse(text);
  } catch (error) {
    throw new Error(
      `${where} is not one JSON fault record: ${error instanceof Error ? error.message : String(error)}. Repair: write one JSON object with the five record fields.`,
      { cause: error },
    );
  }
  const id = new Map<string, unknown>(
    typeof entry === "object" && entry !== null ? Object.entries(entry) : [],
  ).get("id");
  if (typeof id === "string" && id !== "" && id !== stem)
    throw new Error(
      `${where} holds the record ${id}. Repair: rename the file ${id}${fileExtension}, or correct its id.`,
    );
  return { file: where, entry };
}

function recordFiles(root: string, folder: string): RecordEntry[] {
  return folderFiles(root, folder, "fault record").map(({ file, id, text }) =>
    parsedEntry(file, id, text),
  );
}

export function patchTouchesLateFailureGuard(patch: string): boolean {
  return hunksOf(patch).some((hunk) => {
    if (hunk.path === lateFailureGuardPath) return true;
    if (hunk.path !== "bunfig.toml") return false;
    return [...hunk.anchor, ...hunk.replacement].some(
      (line) =>
        /^\s*preload\s*=/.test(line) || line.includes(lateFailureGuardPath),
    );
  });
}

function parseKeepLateFailureGuard(
  own: ReadonlyMap<string, unknown>,
  where: string,
): true | undefined {
  if (!own.has("keepLateFailureGuard")) return undefined;
  const keep = own.get("keepLateFailureGuard");
  if (typeof keep !== "boolean")
    throw new Error(
      `${where} needs a boolean keepLateFailureGuard when set. Repair: set "keepLateFailureGuard": true to keep the late failure guard on for this fault, or remove the field.`,
    );
  return keep ? true : undefined;
}

function assertGuardFlagOnPatch(
  root: string,
  where: string,
  fault: { readonly patch: string; readonly keepLateFailureGuard?: true },
): void {
  const patch = readOptionalUtf8(join(root, fault.patch));
  if (
    patch !== undefined &&
    patchTouchesLateFailureGuard(patch) &&
    fault.keepLateFailureGuard !== true
  )
    throw new Error(
      `${where} patches the late failure guard without keepLateFailureGuard: true. Repair: set "keepLateFailureGuard": true in ${where} so fault replay keeps the guard on for this fault.`,
    );
}

export function parseFault(entry: unknown, where: string, root: string): Fault {
  const own = new Map<string, unknown>(
    typeof entry === "object" && entry !== null ? Object.entries(entry) : [],
  );
  const field = (name: RequiredFaultField): string => {
    const value = own.get(name);
    if (typeof value !== "string" || value === "")
      throw new Error(
        `${where} needs a non-empty string ${name}. Repair: ${repairFor[name]}`,
      );
    return value;
  };
  const keepLateFailureGuard = parseKeepLateFailureGuard(own, where);
  const fault: Fault = {
    id: field("id"),
    patch: field("patch"),
    testFile: field("testFile"),
    title: field("title"),
    source: field("source"),
    ...(keepLateFailureGuard === true ? { keepLateFailureGuard: true } : {}),
  };
  if (!existsSync(join(root, fault.testFile)))
    throw new Error(
      `${where} names testFile ${fault.testFile}, which does not exist. Repair: ${repairFor.testFile}`,
    );
  assertGuardFlagOnPatch(root, where, fault);
  return fault;
}

export function recordEntries(root: string): RecordEntry[] {
  return recordFiles(root, recordsPath);
}

export function readRecords(root: string): Fault[] {
  return recordEntries(root).map(({ file, entry }) =>
    parseFault(entry, file, root),
  );
}
