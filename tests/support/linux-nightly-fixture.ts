import { expect } from "bun:test";
import { chmodSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, join } from "node:path";
import { ownedFolders, write } from "./fixture-files.ts";
import { spawnBounded } from "./process.ts";
import { type Job, jobOf, type Step } from "./workflows.ts";

const makeFolder = ownedFolders();
export const workflowFile = "linux-nightly.yml";
const repository = "nathanvale/agent-cli-kernel";
export const weekSeconds = 604_800;
export const fixedNowEpoch = 1_798_361_861;

export const job = (name: string): Job => jobOf(workflowFile, name);

export function gateStep(): Step {
  const step = job("nightly-gate").steps.find((each) => each.id === "gate");
  if (step === undefined)
    throw new Error(`${workflowFile} nightly-gate has no step with id gate.`);
  return step;
}

export type StubJob = {
  readonly name: string;
  readonly conclusion: string | null;
};

export type StubJobsResponse =
  | { readonly kind: "jobs"; readonly jobs: readonly StubJob[] }
  | { readonly kind: "raw"; readonly stdout: string }
  | { readonly kind: "error"; readonly stderr: string; readonly exit: number };

export type StubRun = {
  readonly databaseId: number;
  readonly createdAt: string;
  readonly startedAt: string;
  readonly conclusion: string;
  readonly event: string;
  readonly headSha?: string;
  readonly url?: string;
  readonly jobs?: StubJobsResponse;
};

export type GateRunOptions = {
  readonly eventName: string;
  readonly headSha: string;
  readonly nowEpoch?: number;
  readonly nowEpochRaw?: string;
  readonly dateExit?: number;
  readonly runs?: readonly StubRun[];
  readonly listRawStdout?: string;
  readonly listStderr?: string;
  readonly listExit?: number;
};

export type GateRunResult = {
  readonly exit: number;
  readonly stdout: string;
  readonly stderr: string;
  readonly replay: string | undefined;
  readonly ghCalls: readonly (readonly string[])[];
};

export const isoAt = (epochSeconds: number): string =>
  new Date(epochSeconds * 1000).toISOString().replace(".000Z", "Z");

export const shards = (
  conclusions: readonly (string | null)[],
): StubJobsResponse => ({
  kind: "jobs",
  jobs: [
    { name: "nightly-gate", conclusion: "success" },
    ...conclusions.map((conclusion, index) => ({
      name: `fault-replay-all (${index + 1})`,
      conclusion,
    })),
  ],
});

export const passJobs = shards(["success", "success", "success", "success"]);
export const skipJobs = shards(["skipped", "skipped", "skipped", "skipped"]);
export const failJobs = shards(["success", "failure", "success", "success"]);

export function makeRun(
  databaseId: number,
  ageSeconds: number,
  options: {
    readonly createdAgeSeconds?: number;
    readonly event?: string;
    readonly conclusion?: string;
    readonly headSha?: string;
    readonly jobs?: StubJobsResponse;
  } = {},
): StubRun {
  return {
    databaseId,
    createdAt: isoAt(fixedNowEpoch - (options.createdAgeSeconds ?? ageSeconds)),
    startedAt: isoAt(fixedNowEpoch - ageSeconds),
    conclusion: options.conclusion ?? "success",
    event: options.event ?? "schedule",
    ...(options.headSha !== undefined ? { headSha: options.headSha } : {}),
    url: `https://github.com/${repository}/actions/runs/${databaseId}`,
    jobs: options.jobs ?? passJobs,
  };
}

const ghStubScript = [
  "#!/bin/sh",
  'printf "%s\\n" "$*" >> "$STUB_GH_LOG"',
  'if [ "$1" = "run" ] && [ "$2" = "list" ]; then',
  '  [ "${STUB_GH_LIST_EXIT:-0}" -ne 0 ] && cat "$STUB_GH_LIST_STDERR" >&2 && exit "$STUB_GH_LIST_EXIT"',
  '  [ -f "$STUB_GH_LIST_RAW" ] && cat "$STUB_GH_LIST_RAW" && exit 0',
  '  ev=""; st=""; sha=""; lim=""; fields=""; shift 2',
  '  while [ "$#" -gt 0 ]; do',
  '    case "$1" in',
  '      --event) ev="$2"; shift 2 ;; --status) st="$2"; shift 2 ;;',
  '      --commit) sha="$2"; shift 2 ;; --limit) lim="$2"; shift 2 ;;',
  '      --json) fields="$2"; shift 2 ;;',
  "      --repo|--workflow|--branch) shift 2 ;; *) shift ;;",
  "    esac",
  "  done",
  '  jq --arg ev "$ev" --arg st "$st" --arg sha "$sha" --arg lim "$lim" --arg fields "$fields" \'',
  '    map(select($ev == "" or .event == $ev))',
  '    | map(select($st == "" or $st == "completed" or .conclusion == $st))',
  '    | map(select($sha == "" or .headSha == null or .headSha == $sha))',
  '    | if $lim != "" then .[:($lim | tonumber)] else . end',
  '    | if $fields != "" then ($fields | split(",")) as $ks | map(with_entries(select(.key as $k | $ks | index($k)))) else . end',
  '  \' "$STUB_GH_LIST_JSON"; exit 0',
  "fi",
  'if [ "$1" = "run" ] && [ "$2" = "view" ]; then',
  '  id="$3"',
  '  if [ -f "$STUB_GH_JOBS_DIR/$id.exit" ]; then',
  '    [ -f "$STUB_GH_JOBS_DIR/$id.stderr" ] && cat "$STUB_GH_JOBS_DIR/$id.stderr" >&2',
  '    exit "$(cat "$STUB_GH_JOBS_DIR/$id.exit")"',
  "  fi",
  '  [ -f "$STUB_GH_JOBS_DIR/$id.json" ] && cat "$STUB_GH_JOBS_DIR/$id.json" && exit 0',
  '  printf "missing stub jobs for run %s\\n" "$id" >&2; exit 1',
  "fi",
  'printf "unexpected gh call: %s\\n" "$*" >&2; exit 1',
  "",
].join("\n");

export async function runGate(options: GateRunOptions): Promise<GateRunResult> {
  const folder = makeFolder("ack-r269-gate-");
  const outputPath = join(folder, "github-output");
  const logPath = join(folder, "gh-calls.log");
  const listJson = join(folder, "gh-list.json");
  const listRaw = join(folder, "gh-list.raw");
  const listStderr = join(folder, "gh-list.stderr");

  writeFileSync(outputPath, "");
  writeFileSync(listStderr, options.listStderr ?? "");
  if (options.listRawStdout !== undefined) {
    writeFileSync(listRaw, options.listRawStdout);
  } else {
    writeFileSync(
      listJson,
      JSON.stringify(
        (options.runs ?? []).map((run) => ({
          databaseId: run.databaseId,
          createdAt: run.createdAt,
          startedAt: run.startedAt,
          conclusion: run.conclusion,
          event: run.event,
          headSha: run.headSha ?? options.headSha,
          url: run.url,
        })),
      ),
    );
  }

  for (const run of options.runs ?? []) {
    const res = run.jobs ?? passJobs;
    switch (res.kind) {
      case "jobs":
        write(
          folder,
          `jobs/${run.databaseId}.json`,
          JSON.stringify({ jobs: res.jobs }),
        );
        break;
      case "raw":
        write(folder, `jobs/${run.databaseId}.json`, res.stdout);
        break;
      case "error":
        write(folder, `jobs/${run.databaseId}.exit`, String(res.exit));
        write(folder, `jobs/${run.databaseId}.stderr`, res.stderr);
        break;
      default: {
        const unhandled: never = res;
        throw new Error(`Unhandled jobs response: ${String(unhandled)}`);
      }
    }
  }

  write(folder, "bin/gh", ghStubScript);
  chmodSync(join(folder, "bin/gh"), 0o755);
  write(
    folder,
    "bin/date",
    '#!/bin/sh\n[ "${STUB_DATE_EXIT:-0}" -ne 0 ] && exit "$STUB_DATE_EXIT"\nprintf "%s\\n" "$STUB_NOW_EPOCH"\n',
  );
  chmodSync(join(folder, "bin/date"), 0o755);

  const run = await spawnBounded(["bash", "-e", "-c", gateStep().run ?? ""], {
    env: {
      PATH: `${join(folder, "bin")}${delimiter}${process.env.PATH ?? ""}`,
      EVENT_NAME: options.eventName,
      HEAD_SHA: options.headSha,
      GH_REPO: repository,
      GH_TOKEN: "stub-token",
      GITHUB_OUTPUT: outputPath,
      STUB_NOW_EPOCH:
        options.nowEpochRaw ?? String(options.nowEpoch ?? fixedNowEpoch),
      STUB_DATE_EXIT: String(options.dateExit ?? 0),
      STUB_GH_LOG: logPath,
      STUB_GH_LIST_JSON: listJson,
      STUB_GH_LIST_RAW: listRaw,
      STUB_GH_LIST_STDERR: listStderr,
      STUB_GH_LIST_EXIT: String(options.listExit ?? 0),
      STUB_GH_JOBS_DIR: join(folder, "jobs"),
    },
  });

  const rawLog = existsSync(logPath)
    ? readFileSync(logPath, "utf8").trim()
    : "";
  return {
    exit: run.exit,
    stdout: run.stdout,
    stderr: run.stderr,
    replay: /^replay=(.*)$/m.exec(readFileSync(outputPath, "utf8"))?.[1],
    ghCalls: rawLog === "" ? [] : rawLog.split("\n").map((l) => l.split(" ")),
  };
}

export function expectReplay(
  result: GateRunResult,
  expected: "true" | "false",
  reason: string,
): void {
  expect(result.exit).toBe(0);
  expect(result.replay).toBe(expected);
  expect(result.stdout).toBe(`${reason}\n`);
}

export const runScheduled = (
  headSha: string,
  runs: readonly StubRun[],
): Promise<GateRunResult> => runGate({ eventName: "schedule", headSha, runs });

export const hexSha = (seed: number): string =>
  `${(seed % 16).toString(16).repeat(32)}${seed.toString(16).padStart(8, "0")}`;

export const skipReason = (sha: string, run: StubRun): string =>
  `Skipping replay: main at ${sha} passed in ${run.event} run ${run.databaseId} (${run.startedAt}) (${run.url ?? ""}).`;

export const staleReason = (sha: string, run: StubRun): string =>
  `Replaying: latest real replay for ${sha} was ${run.event} run ${run.databaseId} (${run.startedAt}), which is at least 7 days old.`;

export const notPassedReason = (sha: string, run: StubRun): string =>
  `Replaying: latest real replay for ${sha} was ${run.event} run ${run.databaseId} (${run.startedAt}), which did not pass.`;
