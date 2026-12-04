import { readFileSync, statSync } from "node:fs";
import { join, posix } from "node:path";
import {
  readTimings,
  type Recorded,
  type Shard,
  shardIds,
  shardOf,
  toolingTests,
} from "./planted-fault-shards.ts";
import { withoutRepositoryLocation } from "./process-runner.ts";

export type FullSha = string & { readonly __brand: "FullSha" };

export type SelectionDecision =
  | { readonly kind: "all"; readonly reason: string }
  | {
      readonly kind: "narrowed";
      readonly touched: ReadonlySet<string>;
      readonly reason: string;
    };

export type FaultSelection = {
  readonly baseSha: FullSha;
  readonly changedFiles: readonly string[];
  readonly decision: SelectionDecision;
  readonly ids: readonly string[];
  readonly reason: string;
  readonly rerun: string;
};

export type SelectFaultsOptions = {
  readonly base: string;
  readonly shard?: Shard | undefined;
  readonly records: (root: string) => readonly Recorded[];
  readonly touchedSince: (
    root: string,
    base: string,
    changed: ReadonlySet<string>,
  ) => readonly string[];
  readonly changedFiles?: readonly string[] | undefined;
};

export const selectEverythingFiles: ReadonlySet<string> = new Set([
  "package.json",
  "bun.lock",
  "bunfig.toml",
  "tsconfig.json",
  "tsconfig.base.json",
  "biome.json",
  "eslint.config.mjs",
  "eslint-rules.mjs",
  "eslint-suppressions.json",
  ".fallowrc.json",
  "repository.json",
]);

export const selectEverythingPrefixes: readonly string[] = [
  "config/",
  "tests/support/",
  ".github/workflows/",
];

const gitMilliseconds = 4_000;
const fullShaPattern = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const scriptExtensions = [".ts", ".mts", ".js", ".mjs", "/index.ts"] as const;

export function isFullSha(value: string): value is FullSha {
  return fullShaPattern.test(value);
}

function stripTrailingNewline(text: string): string {
  return text.replace(/\r?\n$/, "");
}

function git(
  root: string,
  args: readonly string[],
  stdin?: Uint8Array,
): {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
} {
  const result = Bun.spawnSync(["git", ...args], {
    cwd: root,
    env: { ...withoutRepositoryLocation(process.env) },
    stdin: stdin ?? "ignore",
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
    timeout: gitMilliseconds,
    killSignal: "SIGKILL",
  });
  if (result.exitedDueToTimeout)
    throw new Error(
      `git ${args.join(" ")} did not finish within ${gitMilliseconds / 1000} s. Repair: run it by hand in ${root} to see where it waits, then run this command again.`,
    );
  return {
    ok: result.exitCode === 0,
    stdout: result.stdout.toString(),
    stderr: result.stderr.toString(),
  };
}

function gitOrThrow(
  root: string,
  args: readonly string[],
  stdin?: Uint8Array,
): string {
  const result = git(root, args, stdin);
  if (!result.ok)
    throw new Error(
      `git ${args.join(" ")}: ${stripTrailingNewline(result.stderr)}`,
    );
  return result.stdout;
}

function resolveBaseSha(root: string, base: string): FullSha {
  const result = git(root, [
    "rev-parse",
    "--verify",
    "--quiet",
    `${base}^{commit}`,
  ]);
  const resolved = stripTrailingNewline(result.stdout);
  if (!result.ok || !isFullSha(resolved))
    throw new Error(
      `${base} is not a commit in this repository. Repair: pass a commit or branch, such as HEAD^1 or origin/main.`,
    );
  return resolved;
}

function changedFilesSince(root: string, baseSha: FullSha): string[] {
  return gitOrThrow(root, [
    "diff",
    "--name-only",
    "--no-renames",
    "-z",
    baseSha,
    "HEAD",
  ])
    .split("\0")
    .filter((path) => path !== "");
}

function untrackedAtBothEnds(
  root: string,
  baseSha: FullSha,
  changedFiles: readonly string[],
): string | undefined {
  if (changedFiles.length === 0) return undefined;
  const queries = changedFiles.flatMap((path) => [
    `${baseSha}:${path}`,
    `HEAD:${path}`,
  ]);
  const input = new TextEncoder().encode(`${queries.join("\n")}\n`);
  const output = stripTrailingNewline(
    gitOrThrow(root, ["cat-file", "--batch-check"], input),
  );
  const lines = output === "" ? [] : output.split("\n");
  for (let index = 0; index < changedFiles.length; index += 1) {
    const baseLine = lines[index * 2] ?? "";
    const headLine = lines[index * 2 + 1] ?? "";
    if (baseLine.endsWith(" missing") && headLine.endsWith(" missing"))
      return changedFiles[index];
  }
  return undefined;
}

function sharedConfigMatch(
  changedFiles: readonly string[],
): string | undefined {
  return changedFiles.find(
    (path) =>
      selectEverythingFiles.has(path) ||
      selectEverythingPrefixes.some((prefix) => path.startsWith(prefix)),
  );
}

function parseChangedFile(root: string, path: string): string | undefined {
  const full = join(root, path);
  if (!statSync(full, { throwIfNoEntry: false })?.isFile()) return undefined;
  try {
    const text = readFileSync(full, "utf8");
    if (/\.(?:m?ts|m?js)$/.test(path)) {
      new Bun.Transpiler({
        loader: /\.m?ts$/.test(path) ? "ts" : "js",
      }).transformSync(text);
    } else if (/\.json$/.test(path)) {
      JSON.parse(text);
    } else if (/\.ya?ml$/.test(path)) {
      Bun.YAML.parse(text);
    }
    return undefined;
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
}

function firstParseFailure(
  root: string,
  changedFiles: readonly string[],
): string | undefined {
  for (const path of changedFiles) {
    if (parseChangedFile(root, path) !== undefined) return path;
  }
  return undefined;
}

function resolveImportPath(
  root: string,
  fromFile: string,
  specifier: string,
): string | undefined {
  if (!specifier.startsWith(".")) return undefined;
  const candidate = posix.normalize(
    posix.join(posix.dirname(fromFile), specifier),
  );
  if (candidate === ".." || candidate.startsWith("../")) return undefined;
  const tries = [
    candidate,
    ...scriptExtensions.map((ext) => `${candidate}${ext}`),
  ];
  for (const path of tries) {
    if (statSync(join(root, path), { throwIfNoEntry: false })?.isFile())
      return path;
  }
  return undefined;
}

type ClosureResult =
  | { readonly kind: "ok"; readonly files: ReadonlySet<string> }
  | { readonly kind: "parse-failure"; readonly path: string };

type FileImportsResult =
  | { readonly kind: "skip" }
  | {
      readonly kind: "ok";
      readonly imports: readonly { readonly path: string }[];
    }
  | { readonly kind: "parse-failure" };

function scanFileImports(root: string, file: string): FileImportsResult {
  if (!/\.(?:m?ts|m?js)$/.test(file)) return { kind: "skip" };
  const full = join(root, file);
  if (!statSync(full, { throwIfNoEntry: false })?.isFile())
    return { kind: "skip" };
  try {
    const text = readFileSync(full, "utf8");
    const imports = new Bun.Transpiler({
      loader: /\.m?ts$/.test(file) ? "ts" : "js",
    }).scanImports(text);
    return { kind: "ok", imports };
  } catch {
    return { kind: "parse-failure" };
  }
}

function testImportClosure(
  root: string,
  testFiles: readonly string[],
): ClosureResult {
  const visited = new Set<string>();
  const queue = [...new Set(testFiles)];
  while (queue.length > 0) {
    const file = queue.shift();
    if (file === undefined || visited.has(file)) continue;
    visited.add(file);
    const scanned = scanFileImports(root, file);
    if (scanned.kind === "parse-failure")
      return { kind: "parse-failure", path: file };
    if (scanned.kind === "skip") continue;
    for (const entry of scanned.imports) {
      const target = resolveImportPath(root, file, entry.path);
      if (target !== undefined && !visited.has(target)) queue.push(target);
    }
  }
  return { kind: "ok", files: visited };
}

function decideSelection(
  root: string,
  baseSha: FullSha,
  changedFiles: readonly string[],
  faults: readonly Recorded[],
  touchedSince: SelectFaultsOptions["touchedSince"],
): SelectionDecision {
  const untracked = untrackedAtBothEnds(root, baseSha, changedFiles);
  if (untracked !== undefined)
    return {
      kind: "all",
      reason: `untracked path at both ends (${untracked})`,
    };

  const shared = sharedConfigMatch(changedFiles);
  if (shared !== undefined)
    return { kind: "all", reason: `changed shared configuration (${shared})` };

  const unparsed = firstParseFailure(root, changedFiles);
  if (unparsed !== undefined)
    return { kind: "all", reason: `parse failure in ${unparsed}` };

  const changedScripts = changedFiles.filter((path) =>
    path.startsWith("scripts/"),
  );
  if (changedScripts.length > 0) {
    const closure = testImportClosure(
      root,
      faults.map(({ testFile }) => testFile),
    );
    if (closure.kind === "parse-failure")
      return { kind: "all", reason: `parse failure in ${closure.path}` };
    const matchedScript = changedScripts.find((path) =>
      closure.files.has(path),
    );
    if (matchedScript !== undefined)
      return {
        kind: "all",
        reason: `changed script in test closure (${matchedScript})`,
      };
  }

  const touched = new Set(touchedSince(root, baseSha, new Set(changedFiles)));
  const shortSha = baseSha.slice(0, 8);
  const reason =
    changedFiles.length === 0
      ? `no changed files since ${shortSha}`
      : `changed files since ${shortSha} (${changedFiles.length} changed)`;
  return { kind: "narrowed", touched, reason };
}

function filterFaults(
  faults: readonly Recorded[],
  decision: SelectionDecision,
): readonly Recorded[] {
  switch (decision.kind) {
    case "all":
      return faults;
    case "narrowed":
      return faults.filter(
        ({ id, testFile }) =>
          !testFile.startsWith(toolingTests) || decision.touched.has(id),
      );
    default: {
      const unhandled: never = decision;
      return unhandled;
    }
  }
}

export function selectFaults(
  root: string,
  options: SelectFaultsOptions,
): FaultSelection {
  const baseSha = resolveBaseSha(root, options.base);
  const changedFiles =
    options.changedFiles !== undefined
      ? [...options.changedFiles]
      : changedFilesSince(root, baseSha);
  const faults = options.records(root);
  const decision = decideSelection(
    root,
    baseSha,
    changedFiles,
    faults,
    options.touchedSince,
  );
  const selected = filterFaults(faults, decision);
  const ids =
    options.shard === undefined
      ? selected.map(({ id }) => id)
      : shardIds(selected, readTimings(root), options.shard);
  if (options.shard !== undefined && ids.length === 0 && faults.length > 0)
    throw new Error(
      `Part ${options.shard.part} of ${options.shard.parts} holds none of the ${selected.length} selected fault records, so it checks nothing. Repair: pass fewer parts.`,
    );
  const shardSpec =
    options.shard === undefined
      ? "1/1"
      : `${options.shard.part}/${options.shard.parts}`;
  const rerun = `bun run fault-replay --shard ${shardSpec} --tooling-changed-since ${baseSha}`;
  return {
    baseSha,
    changedFiles,
    decision,
    ids,
    reason: decision.reason,
    rerun,
  };
}

export function formatSelection(selection: FaultSelection): string {
  return [
    `selected: ${selection.ids.length} faults`,
    `reason: ${selection.reason}`,
    `rerun: ${selection.rerun}`,
  ].join("\n");
}

export type SelectorCliResult =
  | {
      readonly ok: true;
      readonly stdout: string;
      readonly selection: FaultSelection;
    }
  | { readonly ok: false; readonly stderr: string; readonly code: number };

type ParsedSelectorArgs =
  | { readonly ok: true; readonly base: string; readonly shard?: Shard }
  | { readonly ok: false; readonly stderr: string };

function parseShardArgs(argv: readonly string[]): ParsedSelectorArgs {
  try {
    const { toolingBase, part, parts } = shardOf(argv);
    return { ok: true, base: toolingBase ?? "HEAD^1", shard: { part, parts } };
  } catch (error) {
    return {
      ok: false,
      stderr: `${error instanceof Error ? error.message : String(error)}\n`,
    };
  }
}

function parseSelectorArgs(argv: readonly string[]): ParsedSelectorArgs {
  if (argv.length === 0) return { ok: true, base: "HEAD^1" };
  if (argv[0] === "--shard") return parseShardArgs(argv);
  const baseArg = argv[1];
  if (
    argv[0] === "--base" &&
    argv.length === 2 &&
    baseArg !== undefined &&
    baseArg !== ""
  )
    return { ok: true, base: baseArg };
  return {
    ok: false,
    stderr:
      "Usage: bun run scripts/fault-replay-selector.ts [--base <rev>] | [--shard <part>/<parts> --tooling-changed-since <base>]\n",
  };
}

export function runSelector(
  root: string,
  argv: readonly string[],
  deps: Pick<SelectFaultsOptions, "records" | "touchedSince">,
): SelectorCliResult {
  const parsed = parseSelectorArgs(argv);
  if (!parsed.ok) return { ok: false, stderr: parsed.stderr, code: 2 };
  const selection = selectFaults(root, {
    base: parsed.base,
    shard: parsed.shard,
    records: deps.records,
    touchedSince: deps.touchedSince,
  });
  return { ok: true, stdout: `${formatSelection(selection)}\n`, selection };
}
