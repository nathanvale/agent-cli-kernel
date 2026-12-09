import { readdirSync, readFileSync, type Dirent } from "node:fs";
import { basename, join, resolve } from "node:path";
import { folderFiles, recordsPath } from "./planted-fault-folders.ts";
import { idOrder, quoted } from "./planted-fault-patch.ts";
import {
  readTiming,
  readTimings,
  timingsPath,
  writeTiming,
} from "./planted-fault-shards.ts";

export type RejectedTiming = {
  readonly file: string;
  readonly reason: string;
};

export type MergeTimingsOptions = {
  readonly dryRun?: boolean;
};

export type MergeTimingsResult = {
  readonly updated: readonly string[];
  readonly unchanged: readonly string[];
  readonly skippedUnknown: readonly string[];
  readonly rejected: readonly RejectedTiming[];
};

export const deadbandFloorSeconds = 0.5;
export const deadbandRelativeFraction = 0.2;
const floatingPointEpsilon = 1e-9;
const timingExtension = ".json";
const systemNoise = ".DS_Store";
const validFaultIdPattern = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function exceedsTimingDeadband(
  observed: number,
  recorded: number | undefined,
): boolean {
  if (recorded === undefined) return true;
  const threshold = Math.max(
    deadbandFloorSeconds,
    deadbandRelativeFraction * recorded,
  );
  return Math.abs(observed - recorded) + floatingPointEpsilon >= threshold;
}

function isValidFaultId(id: string): boolean {
  return (
    validFaultIdPattern.test(id) &&
    !id.includes("..") &&
    !id.endsWith(".") &&
    basename(id) === id
  );
}

function readArtifactDirectory(
  root: string,
  artifactDir: string,
): { readonly resolvedDir: string; readonly entries: Dirent[] } {
  const resolvedDir = resolve(root, artifactDir);
  let entries: Dirent[];
  try {
    entries = readdirSync(resolvedDir, { withFileTypes: true });
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(
      `Cannot read timing artifact directory ${quoted(artifactDir)}: ${detail}. Repair: pass existing, readable artifact directories produced by fault-replay --update-timings.`,
      { cause: error },
    );
  }
  const relevant = entries
    .filter((entry) => entry.name !== systemNoise)
    .toSorted((left, right) => idOrder(left.name, right.name));
  if (relevant.length === 0)
    throw new Error(
      `Timing artifact directory ${quoted(artifactDir)} is empty. Repair: pass directories holding fault timing files produced by fault-replay --update-timings.`,
    );
  return { resolvedDir, entries: relevant };
}

type IncomingTiming = {
  readonly file: string;
  readonly seconds: number;
};

type ParsedArtifactEntry =
  | {
      readonly kind: "ok";
      readonly id: string;
      readonly timing: IncomingTiming;
    }
  | { readonly kind: "rejected"; readonly entry: RejectedTiming };

function parseArtifactEntry(
  artifactDir: string,
  resolvedDir: string,
  entry: Dirent,
): ParsedArtifactEntry {
  const file = join(artifactDir, entry.name);
  if (!entry.isFile())
    return { kind: "rejected", entry: { file, reason: "Not a plain file." } };
  if (entry.name.startsWith(".") || !entry.name.endsWith(timingExtension))
    return {
      kind: "rejected",
      entry: {
        file,
        reason: `Expected a plain <id>${timingExtension} timing file.`,
      },
    };
  const id = entry.name.slice(0, -timingExtension.length);
  if (!isValidFaultId(id))
    return {
      kind: "rejected",
      entry: {
        file,
        reason: `Invalid fault id filename ${quoted(entry.name)}.`,
      },
    };
  try {
    const text = readFileSync(join(resolvedDir, entry.name), "utf8");
    return {
      kind: "ok",
      id,
      timing: { file, seconds: readTiming(file, text) },
    };
  } catch (error) {
    return {
      kind: "rejected",
      entry: {
        file,
        reason: error instanceof Error ? error.message : String(error),
      },
    };
  }
}

function collectDirectoryTimings(
  artifactDir: string,
  resolvedDir: string,
  entries: readonly Dirent[],
  observedById: Map<string, IncomingTiming>,
  rejected: RejectedTiming[],
): void {
  for (const entry of entries) {
    const parsed = parseArtifactEntry(artifactDir, resolvedDir, entry);
    if (parsed.kind === "rejected") {
      rejected.push(parsed.entry);
      continue;
    }
    const existing = observedById.get(parsed.id);
    if (existing !== undefined) {
      rejected.push({
        file: parsed.timing.file,
        reason: `Duplicate fault timing for ${parsed.id} across artifact directories (already seen in ${existing.file}).`,
      });
      continue;
    }
    observedById.set(parsed.id, parsed.timing);
  }
}

export function mergeTimingArtifacts(
  root: string,
  artifactDirs: readonly string[],
  options: MergeTimingsOptions = {},
): MergeTimingsResult {
  if (artifactDirs.length === 0)
    throw new Error(
      "No timing artifact directories were given. Repair: pass one or more artifact directories, such as bun run fault-replay merge-timings <artifact-dir>...",
    );

  const observedById = new Map<string, IncomingTiming>();
  const rejected: RejectedTiming[] = [];

  for (const artifactDir of artifactDirs) {
    const { resolvedDir, entries } = readArtifactDirectory(root, artifactDir);
    collectDirectoryTimings(
      artifactDir,
      resolvedDir,
      entries,
      observedById,
      rejected,
    );
  }

  if (rejected.length > 0)
    return {
      updated: [],
      unchanged: [],
      skippedUnknown: [],
      rejected,
    };

  const knownIds = new Set(
    folderFiles(root, recordsPath, "fault record").map(({ id }) => id),
  );
  const existingTimings = readTimings(root);

  const updated: string[] = [];
  const unchanged: string[] = [];
  const skippedUnknown: string[] = [];

  const sortedIds = [...observedById.keys()].toSorted(idOrder);
  for (const id of sortedIds) {
    if (!knownIds.has(id)) {
      skippedUnknown.push(id);
      continue;
    }
    const incoming = observedById.get(id);
    if (incoming === undefined) continue;
    if (exceedsTimingDeadband(incoming.seconds, existingTimings.get(id))) {
      if (options.dryRun !== true) writeTiming(root, id, incoming.seconds);
      updated.push(id);
    } else {
      unchanged.push(id);
    }
  }

  return { updated, unchanged, skippedUnknown, rejected };
}

export function mergeTimingsCommand(
  root: string,
  artifactDirs: readonly string[],
): number {
  let result: MergeTimingsResult;
  try {
    result = mergeTimingArtifacts(root, artifactDirs);
  } catch (error) {
    process.stderr.write(
      `${error instanceof Error ? error.message : String(error)}\n`,
    );
    return 1;
  }
  if (result.rejected.length > 0) {
    for (const entry of result.rejected)
      process.stderr.write(`Rejected ${entry.file}: ${entry.reason}\n`);
    process.stderr.write(
      `Refused to update ${timingsPath} because ${result.rejected.length} timing file(s) were invalid. Repair: fix or remove the invalid timing files and re-run merge-timings.\n`,
    );
    return 1;
  }
  process.stdout.write(
    `Merged fault timings into ${timingsPath}: ${result.updated.length} updated, ${result.unchanged.length} unchanged, ${result.skippedUnknown.length} skipped unknown.\n`,
  );
  return 0;
}
