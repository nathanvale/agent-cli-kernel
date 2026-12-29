import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, linkSync, readFileSync, rmSync, statSync } from "node:fs";
import {
  chmod,
  mkdir,
  readFile,
  readdir,
  rename,
  symlink,
  writeFile,
} from "node:fs/promises";
import { release } from "node:os";
import { basename, dirname, join, relative, resolve } from "node:path";
import { ESLint } from "eslint";
import ts from "typescript";
import * as kernel from "../../../kernel/src/kernel/index.ts";
import { renderHuman } from "../../../kernel/src/kernel/human.ts";
import {
  approval,
  grantLocation,
} from "../../../kernel/src/addons/approval/index.ts";
import { diagnosticsAddon } from "../../../kernel/src/addons/diagnostics/index.ts";
import { locate as locateDiagnostics } from "../../../kernel/src/addons/diagnostics/custody.ts";
import { menuAddon } from "../../../kernel/src/addons/menu/index.ts";
import { runInProcessOn } from "../../../kernel/src/kernel/lifecycle.ts";
import { createStateAddon } from "../../../kernel/src/kernel/state-seam.ts";
import {
  readRootedFile,
  writeRootedFile,
} from "../../../kernel/src/shared/rooted-file-entry.ts";
import { xdgBaseFolder } from "../../../kernel/src/shared/xdg-base.ts";
import {
  callerProgramDisclosure,
  programDetails,
  programsAddon,
} from "../../../kernel/src/addons/programs/index.ts";
import {
  stateAddon,
  supersededQualification,
} from "../../../kernel/src/addons/state/index.ts";
import { write } from "../../support/fixture-files.ts";
import { gitEnv, inherited, ownCheckout } from "../../support/git-fixture.ts";
import { treeFiles } from "../../support/lint-rule-folder.ts";
import { signalGroupIfPresent } from "../../support/signal.ts";
import { testFolder } from "../../support/test-folder.ts";
import { typecheckTree } from "../kernel-repair/harness.ts";
import {
  processWatchdog,
  spawnBounded,
} from "../kernel-repair/swarm-process.ts";
import {
  emptyInput,
  refusedHandoff,
  stationWords,
  unchanged,
} from "../kernel-repair/shapes.ts";
import { goneWithin } from "../lifecycle/harness.ts";
import {
  aborted,
  deferred,
  recordingHost,
} from "../lifecycle/recording-host.ts";
import {
  exampleDocument,
  exampleDocumentPath,
  exampleDocuments,
  exampleFilesFor,
  skillFolder,
  writeCommand,
} from "./example-document.ts";
import { exampleFiles, packageName, repository } from "./example-files.ts";

const exampleBound = 130_000;
const installBound = 90_000;
const gitBound = 10_000;
const example = exampleFiles();
const folders: string[] = [];
let built: Promise<string> | undefined;

afterAll(() => {
  for (const folder of folders)
    rmSync(folder, { recursive: true, force: true });
});

function ownedFolder(prefix: string): string {
  const folder = testFolder(prefix);
  folders.push(folder);
  return folder;
}

async function build(tree: string): Promise<string> {
  for (const [path, text] of example) write(tree, path, text);
  const modules = join(tree, "node_modules");
  await mkdir(modules);
  for (const name of await readdir(join(repository, "node_modules")))
    await symlink(join(repository, "node_modules", name), join(modules, name));
  await symlink(repository, join(modules, packageName));
  await writeFile(
    join(tree, "tsconfig.json"),
    JSON.stringify({
      extends: join(repository, "tsconfig.base.json"),
      include: ["src/**/*.ts", "tests/**/*.ts"],
    }),
  );
  await writeFile(
    join(tree, "eslint.config.mjs"),
    [
      `import { kernelLint } from "${packageName}/lint";`,
      "export default kernelLint({",
      "  rootDir: import.meta.dirname,",
      '  srcDir: "src",',
      '  testDirs: ["tests"],',
      "  addons: [],",
      "});",
      "",
    ].join("\n"),
  );
  return tree;
}

function exampleTree(): Promise<string> {
  built ??= build(ownedFolder("kernel-author-guide-"));
  return built;
}

function skillDocuments(folder = skillFolder): string[] {
  return treeFiles("**/*.md", folder).map((path) => join(folder, path));
}

type Block = {
  readonly document: string;
  readonly line: number;
  readonly language: string;
  readonly lines: readonly string[];
};

function codeBlocks(path: string): Block[] {
  const blocks: Block[] = [];
  let open:
    | { fence: string; language: string; line: number; lines: string[] }
    | undefined;
  readFileSync(path, "utf8")
    .split("\n")
    .forEach((text, index) => {
      const fence = /^ {0,3}(`{3,}|~{3,})[ \t]*(\S*)[ \t]*$/.exec(text);
      const marker = fence?.[1] ?? "";
      if (open) {
        const closes =
          marker.startsWith(open.fence[0] ?? "") &&
          marker.length >= open.fence.length &&
          fence?.[2] === "";
        if (!closes) {
          open.lines.push(text);
          return;
        }
        blocks.push({
          document: relative(skillFolder, path),
          language: open.language,
          line: open.line,
          lines: open.lines,
        });
        open = undefined;
        return;
      }
      if (fence)
        open = {
          fence: marker,
          language: fence[2] ?? "",
          line: index + 1,
          lines: [],
        };
    });
  if (open)
    throw new Error(
      `${relative(skillFolder, path)}:${String(open.line)}: this code block never closes.`,
    );
  return blocks;
}

const indentOf = (line: string) => line.length - line.trimStart().length;

function heldBy(file: string, block: readonly string[]): boolean {
  if (block.every((line) => line.trim() === "")) return false;
  const lines = file.split("\n");
  const first = block[0] ?? "";
  return lines.some((line, start) => {
    const shift = indentOf(line) - indentOf(first);
    return (
      shift >= 0 &&
      block.every((wanted, offset) => {
        const found = lines[start + offset];
        return wanted === ""
          ? found === ""
          : found === `${" ".repeat(shift)}${wanted}`;
      })
    );
  });
}

function brokenLinks(folder: string): string[] {
  return skillDocuments(folder).flatMap((path) =>
    [
      ...readFileSync(path, "utf8").matchAll(
        /\]\(([^()\s#]+)(?:#[^()\s]*)?\)|^@(\S+)$/gm,
      ),
    ]
      .map((match) => match[1] ?? match[2] ?? "")
      .filter((target) => !/^[a-z]+:/.test(target))
      .map((target) => resolve(dirname(path), target))
      .filter(
        (target) =>
          !target.startsWith(`${folder}/`) ||
          !existsSync(target) ||
          !statSync(target).isFile(),
      )
      .map((target) => `${relative(folder, path)} -> ${target}`),
  );
}

function blobId(bytes: Uint8Array): string {
  return new Bun.CryptoHasher("sha1")
    .update(`blob ${String(bytes.byteLength)}\0`)
    .update(bytes)
    .digest("hex");
}

function skillBlocks(): Block[] {
  return skillDocuments().flatMap(codeBlocks);
}

function uncopiedBlocks(
  blocks: readonly Block[],
  files: ReadonlyMap<string, string>,
): string[] {
  return blocks
    .filter(
      (block) =>
        block.language === "ts" &&
        ![...files.values()].some((file) => heldBy(file, block.lines)),
    )
    .map(
      (block) =>
        `${block.document}:${String(block.line)}: this ts block is in no example file. Repair: copy the lines again from tests/kernel/author-guide/example, or change the example and run ${writeCommand}.`,
    );
}

const transcriptDocument = "references/example.md";

function unlabelledBlocks(blocks: readonly Block[]): string[] {
  return blocks
    .filter(
      (block) =>
        block.language !== "ts" &&
        !(block.language === "text" && block.document === transcriptDocument),
    )
    .map(
      (block) =>
        `${block.document}:${String(block.line)}: this code block is neither ts nor the transcript in ${transcriptDocument}, so no check reads it. Repair: label it ts and copy it from the example.`,
    );
}

function xmlText(text: string): string {
  return text
    .replaceAll("&apos;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

describe("the author skill's example, laid out as a repository that depends on the kernel package", () => {
  test(
    "it compiles under the repository's compiler settings",
    async () => {
      const run = await typecheckTree(await exampleTree());
      expect({ exit: run.exit, output: run.stdout + run.stderr }).toEqual({
        exit: 0,
        output: "",
      });
    },
    exampleBound,
  );

  test(
    "the kernel's lint, loaded from the package, reads every example file and reports nothing",
    async () => {
      const tree = await exampleTree();
      const results = await new ESLint({ cwd: tree }).lintFiles(["."]);
      const read = results.map((result) => relative(tree, result.filePath));
      for (const path of example.keys()) expect(read).toContain(path);
      expect(
        results.flatMap((result) =>
          result.messages.map(
            (message) =>
              `${relative(tree, result.filePath)}:${String(message.line)} ${String(message.ruleId)} ${message.message}`,
          ),
        ),
      ).toEqual([]);
    },
    exampleBound,
  );

  test(
    "its own tests all pass, each by name, in process and through its real entry file",
    async () => {
      const tree = await exampleTree();
      const report = join(tree, "junit.xml");
      const run = await spawnBounded(
        [
          process.execPath,
          "test",
          "--reporter=junit",
          `--reporter-outfile=${report}`,
        ],
        { cwd: tree, boundMilliseconds: exampleBound - 10_000 },
      );
      expect(run.exit).toBe(0);
      const passed = [
        ...readFileSync(report, "utf8").matchAll(
          /<testcase name="([^"]*)"[^>]* file="([^"]*)"[^>]* assertions="[1-9][0-9]*" \/>/g,
        ),
      ]
        .map(([, name = "", file = ""]) => `${file}: ${xmlText(name)}`)
        .sort();
      const declared = [...example]
        .filter(([path]) => path.startsWith("tests/"))
        .flatMap(([path, text]) =>
          [...text.matchAll(/^test\(\s*"([^"]+)"/gm)].map(
            ([, title = ""]) => `${path}: ${title}`,
          ),
        )
        .sort();
      expect(
        declared.filter((entry) => entry.startsWith("tests/cli.test.ts: "))
          .length,
      ).toBeGreaterThan(0);
      expect(passed).toEqual(declared);
    },
    exampleBound,
  );

  test(
    "references/example.md's transcript is what the example prints",
    async () => {
      const tree = await exampleTree();
      const transcripts = codeBlocks(exampleDocumentPath).filter(
        (block) => block.language === "text",
      );
      expect(transcripts.length).toBe(1);
      const printed: string[] = [];
      for (const line of transcripts[0]?.lines ?? []) {
        if (!line.startsWith("$ ")) continue;
        const [runner, ...argv] = line.slice(2).split(" ");
        expect(runner).toBe("bun");
        const run = await spawnBounded([process.execPath, ...argv], {
          cwd: tree,
        });
        printed.push(
          line,
          ...`${run.stdout}${run.stderr}`.trimEnd().split("\n"),
        );
      }
      expect(printed.filter((line) => line.startsWith("$ ")).length).toBe(3);
      expect(printed).toEqual([...(transcripts[0]?.lines ?? [])]);
    },
    exampleBound,
  );
  test(
    "the example's pending lists nothing for a home never visited, and refuses a state folder it cannot read",
    async () => {
      const tree = await exampleTree();
      const home = ownedFolder("kernel-author-guide-pending-");
      const env = {
        ...process.env,
        MOONS_HOME: home,
        MOONS_OPENER: "/usr/bin/true",
      };
      const run = (...argv: string[]) =>
        spawnBounded([process.execPath, "src/cli.ts", ...argv, "--json"], {
          cwd: tree,
          env,
        });
      const resultOf = (text: string): unknown =>
        Reflect.get(Object(JSON.parse(text)), "result");
      const fresh = await run("pending");
      expect(fresh.exit).toBe(0);
      expect(resultOf(fresh.stdout)).toMatchObject({
        causeCode: "SUCCESS_UNCHANGED",
        data: { unfinished: [] },
      });
      expect((await run("visit", "mars")).exit).toBe(0);
      await mkdir(join(home, "state", "operations", "not-a-case"));
      const refused = await run("pending");
      expect(refused.exit).toBe(3);
      expect(resultOf(refused.stdout)).toMatchObject({
        outcome: "refused",
        causeCode: "DOMAIN_PRECONDITION_UNMET",
        data: null,
      });
      expect(JSON.parse(refused.stdout)).toMatchObject({
        message: "The visits' state is corrupt.",
      });
    },
    processWatchdog(3),
  );

  async function writeStub(
    folder: string,
    name: string,
    body: string,
  ): Promise<string> {
    const script = join(folder, name);
    await writeFile(script, body);
    await chmod(script, 0o755);
    return script;
  }

  function parsedResult(stdout: string): unknown {
    return Reflect.get(Object(JSON.parse(stdout)), "result");
  }

  test(
    "the example's visit leaves a timed-out opener that traps SIGTERM and exits 0 unconfirmed and listed by pending",
    async () => {
      const tree = await exampleTree();
      const home = ownedFolder("kernel-author-guide-timeout-zero-");
      const opener = await writeStub(
        home,
        "timeout-zero.sh",
        [
          "#!/bin/sh",
          "trap 'kill \"$pid\" 2>/dev/null; exit 0' TERM",
          "sleep 60 &",
          "pid=$!",
          'wait "$pid"',
          "",
        ].join("\n"),
      );
      const runWith = (program: string, ...argv: string[]) =>
        spawnBounded([process.execPath, "src/cli.ts", ...argv, "--json"], {
          cwd: tree,
          env: { ...process.env, MOONS_HOME: home, MOONS_OPENER: program },
        });
      const timedOut = await runWith(opener, "visit", "venus");
      expect(timedOut.exit).toBe(3);
      expect(parsedResult(timedOut.stdout)).toMatchObject({
        outcome: "failed",
        causeCode: "DOMAIN_MOONS_VISIT_UNCONFIRMED",
        transactionState: "unknown",
        effects: {
          completed: ["planet.record"],
          remaining: [],
          uncertain: ["viewer.launch"],
        },
      });
      const listed = await runWith("/usr/bin/true", "pending");
      expect(listed.exit).toBe(0);
      expect(parsedResult(listed.stdout)).toMatchObject({
        causeCode: "SUCCESS_UNCHANGED",
        data: {
          unfinished: [
            { planet: "venus", effects: ["planet.record", "viewer.launch"] },
          ],
        },
      });
      const blocked = await runWith("/usr/bin/true", "visit", "venus");
      expect(blocked.exit).toBe(3);
      expect(parsedResult(blocked.stdout)).toMatchObject({
        outcome: "refused",
        causeCode: "DOMAIN_MOONS_VISIT_UNRESOLVED",
        transactionState: "unchanged",
      });
    },
    processWatchdog(3),
  );

  test(
    "the example's visit leaves an opener stopped by mid-launch SIGTERM unconfirmed even if it traps SIGTERM and exits 0",
    async () => {
      const tree = await exampleTree();
      const home = ownedFolder("kernel-author-guide-mid-launch-trap-");
      const ready = join(home, "ready");
      const opener = await writeStub(
        home,
        "trap-zero.sh",
        [
          "#!/bin/sh",
          "trap 'kill \"$pid\" 2>/dev/null; exit 0' TERM",
          'printf "ready\\n" > "$MOONS_READY"',
          "sleep 60 &",
          "pid=$!",
          'wait "$pid"',
          "",
        ].join("\n"),
      );
      const stopped = await spawnBounded(
        [process.execPath, "src/cli.ts", "visit", "venus", "--json"],
        {
          cwd: tree,
          env: {
            ...process.env,
            MOONS_HOME: home,
            MOONS_OPENER: opener,
            MOONS_READY: ready,
          },
          signalAt: { ledger: ready, line: "ready", signal: "SIGTERM" },
        },
      );
      expect({
        ready: existsSync(ready),
        exit: stopped.exit,
        stdout: stopped.stdout,
        stderr: stopped.stderr,
      }).toEqual({ ready: true, exit: 143, stdout: "", stderr: "" });
      const checkEnv = {
        ...process.env,
        MOONS_HOME: home,
        MOONS_OPENER: "/usr/bin/true",
      };
      const listed = await spawnBounded(
        [process.execPath, "src/cli.ts", "pending", "--json"],
        { cwd: tree, env: checkEnv },
      );
      expect(listed.exit).toBe(0);
      expect(parsedResult(listed.stdout)).toMatchObject({
        causeCode: "SUCCESS_UNCHANGED",
        data: {
          unfinished: [
            { planet: "venus", effects: ["planet.record", "viewer.launch"] },
          ],
        },
      });
      const blocked = await spawnBounded(
        [process.execPath, "src/cli.ts", "visit", "venus", "--json"],
        { cwd: tree, env: checkEnv },
      );
      expect(blocked.exit).toBe(3);
      expect(parsedResult(blocked.stdout)).toMatchObject({
        outcome: "refused",
        causeCode: "DOMAIN_MOONS_VISIT_UNRESOLVED",
        transactionState: "unchanged",
      });
    },
    processWatchdog(3),
  );

  test(
    "the example's visit leaves a signal-killed opener unconfirmed and listed by pending",
    async () => {
      const tree = await exampleTree();
      const home = ownedFolder("kernel-author-guide-signal-opener-");
      const opener = await writeStub(
        home,
        "self-kill.sh",
        ["#!/bin/sh", "kill -TERM $$", ""].join("\n"),
      );
      const runWith = (program: string, ...argv: string[]) =>
        spawnBounded([process.execPath, "src/cli.ts", ...argv, "--json"], {
          cwd: tree,
          env: { ...process.env, MOONS_HOME: home, MOONS_OPENER: program },
        });
      const killed = await runWith(opener, "visit", "venus");
      expect(killed.exit).toBe(3);
      expect(parsedResult(killed.stdout)).toMatchObject({
        outcome: "failed",
        causeCode: "DOMAIN_MOONS_VISIT_UNCONFIRMED",
        transactionState: "unknown",
        effects: {
          completed: ["planet.record"],
          remaining: [],
          uncertain: ["viewer.launch"],
        },
      });
      const listed = await runWith("/usr/bin/true", "pending");
      expect(listed.exit).toBe(0);
      expect(parsedResult(listed.stdout)).toMatchObject({
        causeCode: "SUCCESS_UNCHANGED",
        data: {
          unfinished: [
            { planet: "venus", effects: ["planet.record", "viewer.launch"] },
          ],
        },
      });
    },
    processWatchdog(2),
  );

  test(
    "the example's visit leaves an opener whose termination is not confirmed unconfirmed and listed by pending",
    async () => {
      const tree = await exampleTree();
      const home = ownedFolder("kernel-author-guide-unconfirmed-stop-");
      const probe = join(home, "probe.ts");
      await writeFile(
        probe,
        [
          `import { runInProcess } from ${JSON.stringify(join(tree, "node_modules", packageName, "kernel/src/kernel/index.ts"))};`,
          `import { programsAddon } from ${JSON.stringify(join(tree, "node_modules", packageName, "kernel/src/addons/programs/index.ts"))};`,
          `import { moonsCli } from ${JSON.stringify(join(tree, "src/commands.ts"))};`,
          `const cli = moonsCli(${JSON.stringify(home)}, "/usr/bin/true");`,
          "const realKill = process.kill.bind(process);",
          "const fakeKill: typeof process.kill = (pid, signal) => {",
          "  if (pid < 0 && signal === 0) return true;",
          "  return realKill(pid, signal);",
          "};",
          "const base = programsAddon();",
          "const wrapped = {",
          "  attach(run: Parameters<typeof base.attach>[0]) {",
          "    const attached = base.attach(run);",
          "    return {",
          "      ...attached,",
          "      settle(limit?: number) {",
          "        process.kill = realKill;",
          "        return attached.settle(limit);",
          "      },",
          "    };",
          "  },",
          "};",
          "const run = runInProcess(cli.contract, { emergencyRecord: cli.setup.emergencyRecord, addons: { programs: wrapped } });",
          "process.kill = fakeKill;",
          "try {",
          '  const visit = await run(["visit", "venus"]);',
          '  const pending = await run(["pending"]);',
          "  process.stdout.write(JSON.stringify({ visit, pending }));",
          "} finally {",
          "  process.kill = realKill;",
          "}",
          "",
        ].join("\n"),
      );
      const ran = await spawnBounded([process.execPath, probe], { cwd: tree });
      expect({ exit: ran.exit, stderr: ran.stderr }).toEqual({
        exit: 0,
        stderr: "",
      });
      const observed: unknown = JSON.parse(ran.stdout);
      expect(observed).toMatchObject({
        visit: {
          kind: "envelope",
          exitCode: 3,
          envelope: {
            result: {
              outcome: "failed",
              causeCode: "DOMAIN_MOONS_VISIT_UNCONFIRMED",
              transactionState: "unknown",
              effects: {
                completed: ["planet.record"],
                remaining: [],
                uncertain: ["viewer.launch"],
              },
            },
          },
        },
        pending: {
          kind: "envelope",
          exitCode: 0,
          envelope: {
            result: {
              data: {
                unfinished: [
                  {
                    planet: "venus",
                    effects: ["planet.record", "viewer.launch"],
                  },
                ],
              },
            },
          },
        },
      });
    },
    processWatchdog(1),
  );

  test(
    "the example's visit treats missing programDetails as an unconfirmed launch",
    async () => {
      const tree = await exampleTree();
      const home = ownedFolder("kernel-author-guide-missing-details-");
      const probe = join(home, "probe.ts");
      await writeFile(
        probe,
        [
          `import { runInProcess } from ${JSON.stringify(join(tree, "node_modules", packageName, "kernel/src/kernel/index.ts"))};`,
          `import { moonsCli } from ${JSON.stringify(join(tree, "src/commands.ts"))};`,
          `const cli = moonsCli(${JSON.stringify(home)}, "/usr/bin/true");`,
          "const unrecorded = {",
          "  attach(run: { readonly runId: string }) {",
          "    const plain = () => Promise.resolve({ kind: 'ran', stdout: '', stderr: '', exitCode: 0, terminationConfirmed: true, outputTruncated: false });",
          "    return {",
          "      capability: {",
          "        inspect: plain,",
          "        supplied: plain,",
          "        domain(recorded: { readonly effect: string; readonly admitStart: (runId: string, effect: string, fn: () => Promise<unknown>) => Promise<unknown> }) {",
          "          return {",
          "            effect: recorded.effect,",
          "            start: () => recorded.admitStart(run.runId, recorded.effect, plain),",
          "          };",
          "        },",
          "      },",
          "      settle: () => Promise.resolve(true),",
          "      killNow: () => undefined,",
          "    };",
          "  },",
          "};",
          "const run = runInProcess(cli.contract, { emergencyRecord: cli.setup.emergencyRecord, addons: { programs: unrecorded } });",
          'const visit = await run(["visit", "venus"]);',
          'const pending = await run(["pending"]);',
          "process.stdout.write(JSON.stringify({ visit, pending }));",
          "",
        ].join("\n"),
      );
      const ran = await spawnBounded([process.execPath, probe], { cwd: tree });
      expect({ exit: ran.exit, stderr: ran.stderr }).toEqual({
        exit: 0,
        stderr: "",
      });
      const observed: unknown = JSON.parse(ran.stdout);
      expect(observed).toMatchObject({
        visit: {
          kind: "envelope",
          exitCode: 3,
          envelope: {
            result: {
              outcome: "failed",
              causeCode: "DOMAIN_MOONS_VISIT_UNCONFIRMED",
              transactionState: "unknown",
              effects: {
                completed: ["planet.record"],
                remaining: [],
                uncertain: ["viewer.launch"],
              },
            },
          },
        },
        pending: {
          kind: "envelope",
          exitCode: 0,
          envelope: {
            result: {
              data: {
                unfinished: [
                  {
                    planet: "venus",
                    effects: ["planet.record", "viewer.launch"],
                  },
                ],
              },
            },
          },
        },
      });
    },
    processWatchdog(1),
  );

  test(
    "the example's --help, list and show succeed with an invalid opener while visit refuses with DOMAIN_MOONS_OPENER_INVALID before opening a transaction, and an absolute opener visits as before",
    async () => {
      const tree = await exampleTree();
      const home = ownedFolder("kernel-author-guide-invalid-opener-");
      const runWith = (opener: string, ...argv: string[]) =>
        spawnBounded([process.execPath, "src/cli.ts", ...argv], {
          cwd: tree,
          env: { ...process.env, MOONS_HOME: home, MOONS_OPENER: opener },
        });
      const help = await runWith("relative/opener", "--help", "--json");
      expect(help.exit).toBe(0);
      expect(JSON.parse(help.stdout)).toMatchObject({
        contractVersion: "3.0.0",
        result: { causeCode: "SUCCESS_UNCHANGED" },
      });
      const listed = await runWith("relative/opener", "list", "--json");
      expect(listed.exit).toBe(0);
      expect(parsedResult(listed.stdout)).toMatchObject({
        causeCode: "SUCCESS_UNCHANGED",
        data: { planets: ["venus", "earth", "mars"] },
      });
      const shown = await runWith("relative/opener", "show", "earth", "--json");
      expect(shown.exit).toBe(0);
      expect(parsedResult(shown.stdout)).toMatchObject({
        causeCode: "SUCCESS_UNCHANGED",
        data: { planet: "earth", moons: 1 },
      });
      const refused = await runWith(
        "relative/opener",
        "visit",
        "earth",
        "--json",
      );
      expect(refused.exit).toBe(3);
      expect(parsedResult(refused.stdout)).toMatchObject({
        outcome: "refused",
        transactionState: "unchanged",
        causeCode: "DOMAIN_MOONS_OPENER_INVALID",
        data: null,
        effects: {
          completed: [],
          remaining: [],
          uncertain: [],
          inventoryComplete: true,
        },
      });
      expect(existsSync(join(home, "visits", "earth.txt"))).toBe(false);
      const pending = await runWith("relative/opener", "pending", "--json");
      expect(pending.exit).toBe(0);
      expect(parsedResult(pending.stdout)).toMatchObject({
        data: { unfinished: [] },
      });
      const okOpener = await writeStub(
        home,
        "ok-opener.sh",
        "#!/bin/sh\nexit 0\n",
      );
      const visited = await runWith(okOpener, "visit", "earth", "--json");
      expect(visited.exit).toBe(0);
      expect(parsedResult(visited.stdout)).toMatchObject({
        causeCode: "SUCCESS_COMPLETED",
        transactionState: "completed",
        effects: {
          completed: ["planet.record", "viewer.launch"],
          remaining: [],
          uncertain: [],
          inventoryComplete: true,
        },
      });
      expect(readFileSync(join(home, "visits", "earth.txt"), "utf8")).toBe(
        "earth has 1 moons.\n",
      );
    },
    processWatchdog(6),
  );

  test(
    "the example refuses every invalid opener class in visit while keeping --help working",
    async () => {
      const tree = await exampleTree();
      const home = ownedFolder("kernel-author-guide-opener-classes-");
      const invalidOpeners = [
        "",
        "   ",
        "relative/opener",
        "./opener",
        "../opener",
        "opener",
        "/usr/bin/open\n",
        "/usr/bin/open\t",
        "/usr/bin/open\x1b",
        "/usr/bin/\u200bopen",
        "/usr/bin/\u2028open",
        "/usr/bin/\u2029open",
      ];
      for (const opener of invalidOpeners) {
        const env = { ...process.env, MOONS_HOME: home, MOONS_OPENER: opener };
        const help = await spawnBounded(
          [process.execPath, "src/cli.ts", "--help", "--json"],
          { cwd: tree, env },
        );
        expect(help.exit).toBe(0);
        expect(JSON.parse(help.stdout)).toMatchObject({
          contractVersion: "3.0.0",
          result: { causeCode: "SUCCESS_UNCHANGED" },
        });
        const refused = await spawnBounded(
          [process.execPath, "src/cli.ts", "visit", "venus", "--json"],
          { cwd: tree, env },
        );
        expect(refused.exit).toBe(3);
        expect(parsedResult(refused.stdout)).toMatchObject({
          outcome: "refused",
          transactionState: "unchanged",
          causeCode: "DOMAIN_MOONS_OPENER_INVALID",
          data: null,
        });
      }
      expect(existsSync(join(home, "visits", "venus.txt"))).toBe(false);
    },
    processWatchdog(24),
  );
});

describe("the kernel package, installed by git ref", () => {
  test(
    `a git-ref install of this checkout's HEAD carries the skill at node_modules/${packageName}/skills/${packageName}/: every file there at HEAD, unchanged, and every file its documents link`,
    async () => {
      ownCheckout(repository);
      const git = (...args: string[]) =>
        spawnBounded(["git", ...args], {
          cwd: repository,
          env: { ...inherited(), ...gitEnv },
          boundMilliseconds: gitBound,
        });
      const revision = await git("rev-parse", "HEAD");
      expect(revision.exit).toBe(0);
      const head = revision.stdout.trim();
      const skillPath = relative(repository, skillFolder);
      const tree = await git("ls-tree", "-r", head, "--", skillPath);
      expect(tree.exit).toBe(0);
      const shipped = tree.stdout
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => {
          const [, blob = "", path = ""] =
            /^\d+ blob ([0-9a-f]{40})\t(.+)$/.exec(line) ?? [];
          return { blob, path };
        });
      expect(shipped.map(({ path }) => path)).toContain(
        `${skillPath}/SKILL.md`,
      );
      const folder = ownedFolder("kernel-author-guide-install-");
      await writeFile(
        join(folder, "package.json"),
        JSON.stringify({
          name: "skill-install",
          private: true,
          type: "module",
          dependencies: { [packageName]: `git+file://${repository}#${head}` },
        }),
      );
      await writeFile(
        join(folder, "bunfig.toml"),
        '[install]\nauto = "disable"\n',
      );
      const installed = await spawnBounded([process.execPath, "install"], {
        cwd: folder,
        env: { ...inherited(), ...gitEnv },
        boundMilliseconds: installBound,
      });
      expect({
        exit: installed.exit,
        output: installed.exit === 0 ? "" : installed.stdout + installed.stderr,
      }).toEqual({ exit: 0, output: "" });
      const installedPackage = join(folder, "node_modules", packageName);
      expect(
        shipped
          .filter(
            ({ blob, path }) =>
              !existsSync(join(installedPackage, path)) ||
              blobId(readFileSync(join(installedPackage, path))) !== blob,
          )
          .map(({ path }) => path),
      ).toEqual([]);
      expect(brokenLinks(join(installedPackage, skillPath))).toEqual([]);
    },
    installBound + 2 * gitBound + 10_000,
  );
});

describe("the author skill's documents, shipped in the kernel package", () => {
  test(`references/example.md and references/example-tests.md show each example file whole, as ${writeCommand} writes them`, () => {
    const covered: string[] = [];
    for (const entry of exampleDocuments) {
      const subset = exampleFilesFor(example, entry.prefix);
      const current = readFileSync(entry.path, "utf8");
      expect(current).toBe(exampleDocument(current, subset, entry.document));
      covered.push(...subset.keys());
    }
    expect(covered.sort()).toEqual([...example.keys()].sort());
  });

  test("references/example.md is refused when it has a section for a file the example lacks, misses one it has, or repeats one", () => {
    const files = new Map([["src/a.ts", "const a = 1;\n"]]);
    const two = new Map([...files, ["src/b.ts", "const b = 2;\n"]]);
    const block = (path: string) => `## \`${path}\`\n\n\`\`\`ts\n\`\`\`\n`;
    const shape =
      "A section is a heading of the form ## `<path>`, a blank line, then a ts code block.";
    expect(() => exampleDocument(block("src/b.ts"), files)).toThrow(
      new Error(
        "references/example.md has a section for src/b.ts, which is no example file. Repair: name one of src/a.ts, or delete the section.",
      ),
    );
    expect(() => exampleDocument("# Example\n", files)).toThrow(
      new Error(
        `references/example.md shows no example file. Repair: give it exactly one section for each of src/a.ts. ${shape}`,
      ),
    );
    expect(() => exampleDocument(block("src/a.ts"), two)).toThrow(
      new Error(
        `references/example.md shows src/a.ts. Repair: give it exactly one section for each of src/a.ts, src/b.ts. ${shape}`,
      ),
    );
    expect(() =>
      exampleDocument(`${block("src/a.ts")}\n${block("src/a.ts")}`, files),
    ).toThrow(
      new Error(
        `references/example.md shows src/a.ts, src/a.ts. Repair: give it exactly one section for each of src/a.ts. ${shape}`,
      ),
    );
    expect(exampleDocument(block("src/a.ts"), files)).toBe(
      "## `src/a.ts`\n\n```ts\nconst a = 1;\n```\n",
    );
  });

  test("an example file stored without the .txt ending is refused", () => {
    const folder = ownedFolder("kernel-author-guide-example-");
    write(folder, "src/a.ts.txt", "const a = 1;\n");
    expect([...exampleFiles(folder).keys()]).toEqual(["src/a.ts"]);
    write(folder, "src/b.ts", "const b = 2;\n");
    expect(() => exampleFiles(folder)).toThrow(
      new Error(
        "src/b.ts is in the example folder without the .txt ending. Repair: store each example file as <path in a repository that depends on the kernel>.txt.",
      ),
    );
  });

  test("every ts block in every skill document is copied from an example file, and one that is not is refused", () => {
    const blocks = skillBlocks();
    expect(
      blocks.filter((block) => block.language === "ts").length,
    ).toBeGreaterThan(example.size);
    expect(uncopiedBlocks(blocks, example)).toEqual([]);
    const files = new Map([["src/a.ts", "const a = 1;\nconst b = 2;\n"]]);
    const block = (lines: readonly string[]) => ({
      document: "references/x.md",
      line: 3,
      language: "ts",
      lines,
    });
    expect(
      uncopiedBlocks([block(["const b = 2;"]), block(["const c = 3;"])], files),
    ).toEqual([
      `references/x.md:3: this ts block is in no example file. Repair: copy the lines again from tests/kernel/author-guide/example, or change the example and run ${writeCommand}.`,
    ]);
  });

  test("a code block that never closes is refused, so its lines cannot escape the checks", () => {
    const folder = ownedFolder("kernel-author-guide-fence-");
    const path = join(folder, "unclosed.md");
    write(folder, "unclosed.md", "# Guide\n\n```ts\nconst stale = 1;\n");
    expect(() => codeBlocks(path)).toThrow(
      new Error(
        `${relative(skillFolder, path)}:3: this code block never closes.`,
      ),
    );
  });

  test("tilde and longer fences are read as code blocks, so their lines cannot escape the checks", () => {
    const folder = ownedFolder("kernel-author-guide-fence-");
    const read = (name: string, text: string) => {
      write(folder, name, text);
      return codeBlocks(join(folder, name)).map((block) => [
        block.language,
        ...block.lines,
      ]);
    };
    expect(read("tilde.md", "~~~ts\nconst stale = 1;\n~~~\n")).toEqual([
      ["ts", "const stale = 1;"],
    ]);
    expect(
      read("long.md", "````text\n```ts\nconst inner = 1;\n```\n````\n"),
    ).toEqual([["text", "```ts", "const inner = 1;", "```"]]);
    expect(
      read("mixed.md", "```ts\nconst a = 1;\n~~~\nconst b = 2;\n```\n"),
    ).toEqual([["ts", "const a = 1;", "~~~", "const b = 2;"]]);
  });

  test("a ts block with no code is held by no example file, so it cannot pass as copied", () => {
    const file = [...example.values()][0] ?? "";
    expect(heldBy(file, [])).toBe(false);
    expect(heldBy(file, ["", ""])).toBe(false);
    expect(heldBy(file, file.split("\n").slice(0, 2))).toBe(true);
  });

  test("every code block is ts or the example's transcript, so none escapes the checks above, and any other is refused", () => {
    expect(unlabelledBlocks(skillBlocks())).toEqual([]);
    const block = (document: string, language: string) => ({
      document,
      line: 5,
      language,
      lines: ["x"],
    });
    expect(
      unlabelledBlocks([
        block("references/commands.md", ""),
        block("references/commands.md", "text"),
        block(transcriptDocument, "text"),
        block("SKILL.md", "ts"),
      ]),
    ).toEqual(
      ["", "text"].map(
        () =>
          `references/commands.md:5: this code block is neither ts nor the transcript in ${transcriptDocument}, so no check reads it. Repair: label it ts and copy it from the example.`,
      ),
    );
  });

  test("SKILL.md's frontmatter parses as YAML, names the skill as its folder does, and describes it", () => {
    const text = readFileSync(join(skillFolder, "SKILL.md"), "utf8");
    const frontmatter = /^---\n([\s\S]*?)\n---\n/.exec(text)?.[1];
    expect(typeof frontmatter).toBe("string");
    const parsed: unknown = Bun.YAML.parse(frontmatter ?? "");
    const fields = typeof parsed === "object" && parsed !== null ? parsed : {};
    const description: unknown = Reflect.get(fields, "description");
    expect(Object.keys(fields).sort()).toEqual(["description", "name"]);
    expect(Reflect.get(fields, "name")).toBe(packageName);
    expect(
      typeof description === "string" && description.includes(packageName),
    ).toBe(true);
    expect(basename(skillFolder)).toBe(packageName);
  });

  test("every local link in a skill document names a file, not a folder, inside the skill's folder", () => {
    expect(
      skillDocuments()
        .map((path) => relative(skillFolder, path))
        .sort(),
    ).toEqual([
      "SKILL.md",
      "references/changing.md",
      "references/commands.md",
      "references/diagnostics.md",
      "references/example-tests.md",
      "references/example.md",
      "references/file-lock.md",
      "references/lint.md",
      "references/linux-broker.md",
      "references/menu.md",
      "references/rooted-file.md",
      "references/source-layout.md",
      "references/stations.md",
      "references/terminal-status.md",
      "references/testing.md",
    ]);
    expect(brokenLinks(skillFolder)).toEqual([]);
    const folder = ownedFolder("kernel-author-guide-links-");
    const skill = join(folder, "skill");
    write(skill, "SKILL.md", "[a folder](references)\n[outside](../x.md)\n");
    write(skill, "references/x.md", "# X\n");
    write(folder, "x.md", "# Outside\n");
    expect(brokenLinks(skill)).toEqual([
      `SKILL.md -> ${join(skill, "references")}`,
      `SKILL.md -> ${join(folder, "x.md")}`,
    ]);
  });

  test("example/tests/cli.test.ts builds moonsCli and reads every --json run with await readProcessResult from agent-cli-kernel/testing", () => {
    const cliTest = example.get("tests/cli.test.ts") ?? "";
    const source = ts.createSourceFile(
      "tests/cli.test.ts",
      cliTest,
      ts.ScriptTarget.Latest,
      true,
    );
    const imports = new Map<string, string[]>();
    const calls: string[] = [];
    const testCases: {
      readonly text: string;
      readonly isAsync: boolean;
      readonly awaitsReader: boolean;
    }[] = [];
    const hasAwaitReader = (node: ts.Node): boolean => {
      if (
        ts.isAwaitExpression(node) &&
        ts.isCallExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === "readProcessResult"
      )
        return true;
      return ts.forEachChild(node, hasAwaitReader) ?? false;
    };
    const visit = (node: ts.Node): void => {
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteral(node.moduleSpecifier) &&
        node.importClause?.namedBindings &&
        ts.isNamedImports(node.importClause.namedBindings)
      ) {
        imports.set(
          node.moduleSpecifier.text,
          node.importClause.namedBindings.elements.map((el) => el.name.text),
        );
      }
      if (ts.isCallExpression(node)) {
        calls.push(node.expression.getText(source));
        if (
          ts.isIdentifier(node.expression) &&
          node.expression.text === "test" &&
          node.arguments.length >= 2
        ) {
          const callback = node.arguments[1];
          if (
            callback &&
            (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback))
          ) {
            const isAsync =
              callback.modifiers?.some(
                (modifier) => modifier.kind === ts.SyntaxKind.AsyncKeyword,
              ) ?? false;
            testCases.push({
              text: callback.getText(source),
              isAsync,
              awaitsReader: hasAwaitReader(callback),
            });
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);

    expect(imports.get("agent-cli-kernel/testing")).toContain(
      "readProcessResult",
    );
    expect(imports.get("../src/commands.ts")).toContain("moonsCli");
    expect(calls).toContain("moonsCli");
    expect(calls).not.toContain("JSON.parse");
    const jsonCases = testCases.filter((entry) =>
      entry.text.includes('"--json"'),
    );
    expect(jsonCases.length).toBeGreaterThanOrEqual(2);
    for (const entry of jsonCases) {
      expect(entry.isAsync).toBe(true);
      expect(entry.awaitsReader).toBe(true);
    }
  });

  test("references/testing.md declares contract before passing it to readProcessResult", () => {
    const collectBindingNames = (
      name: ts.BindingName,
      target: Set<string>,
    ): void => {
      if (ts.isIdentifier(name)) {
        target.add(name.text);
        return;
      }
      for (const element of name.elements) {
        if (ts.isBindingElement(element))
          collectBindingNames(element.name, target);
      }
    };
    const undeclaredReaderContracts = (
      blocks: readonly Block[],
    ): { readonly calls: number; readonly undeclared: string[] } => {
      const topLevelDeclared = new Set<string>();
      const undeclared: string[] = [];
      let calls = 0;
      for (const block of blocks) {
        if (block.language !== "ts") continue;
        const source = ts.createSourceFile(
          block.document,
          block.lines.join("\n"),
          ts.ScriptTarget.Latest,
          true,
        );
        const visitVariableStatement = (
          statement: ts.VariableStatement,
          target: Set<string>,
        ): void => {
          for (const declaration of statement.declarationList.declarations) {
            if (declaration.initializer) visit(declaration.initializer, target);
            collectBindingNames(declaration.name, target);
          }
        };
        const visit = (node: ts.Node, scoped: ReadonlySet<string>): void => {
          if (
            ts.isCallExpression(node) &&
            ts.isIdentifier(node.expression) &&
            node.expression.text === "readProcessResult"
          ) {
            calls += 1;
            const first = node.arguments[0];
            if (
              first &&
              ts.isIdentifier(first) &&
              !topLevelDeclared.has(first.text) &&
              !scoped.has(first.text)
            )
              undeclared.push(
                `${block.document}:${String(block.line)}: ${first.text}`,
              );
          }
          if (ts.isBlock(node)) {
            const inner = new Set(scoped);
            for (const statement of node.statements) {
              if (ts.isVariableStatement(statement)) {
                visitVariableStatement(statement, inner);
                continue;
              }
              visit(statement, inner);
            }
            return;
          }
          ts.forEachChild(node, (child) => visit(child, scoped));
        };
        for (const statement of source.statements) {
          if (ts.isVariableStatement(statement)) {
            visitVariableStatement(statement, topLevelDeclared);
            continue;
          }
          if (ts.isFunctionDeclaration(statement) && statement.name)
            topLevelDeclared.add(statement.name.text);
          visit(statement, topLevelDeclared);
        }
      }
      return { calls, undeclared };
    };

    const missingContract: Block[] = [
      {
        document: "references/testing.md",
        line: 1,
        language: "ts",
        lines: [
          "function moonsIn(home: string) {",
          "  const cli = moonsCli(home);",
          "  return cli.contract;",
          "}",
        ],
      },
      {
        document: "references/testing.md",
        line: 10,
        language: "ts",
        lines: [
          'test("show --json", async () => {',
          '  const ran = invoke("show", "mars", "--json");',
          "  await readProcessResult(contract, ran);",
          "});",
        ],
      },
    ];
    expect(undeclaredReaderContracts(missingContract)).toEqual({
      calls: 1,
      undeclared: ["references/testing.md:10: contract"],
    });

    const testingBlocks = codeBlocks(
      join(skillFolder, "references/testing.md"),
    );
    const checked = undeclaredReaderContracts(testingBlocks);
    expect(checked.calls).toBeGreaterThanOrEqual(1);
    expect(checked.undeclared).toEqual([]);
  });

  test("references/testing.md and references/stations.md hold the reader, reachability, held-open stdin and runInProcess sentences, and name verify-cli in backticks with no broken link", () => {
    const normalize = (path: string) =>
      readFileSync(join(skillFolder, path), "utf8").replaceAll(/\s+/g, " ");
    const testingText = normalize("references/testing.md");
    const stationsText = normalize("references/stations.md");
    const verifySkillPath =
      "`node_modules/agent-cli-kernel/skills/verify-cli/SKILL.md`";
    const reachabilitySentences = [
      '`reachability: "required"` is a test duty, not a start-up check.',
      "Prove it with verify-cli's `sweep` and `report`, which list every station still owed.",
      "Discovery lists what a command can return, not what it did.",
    ];

    expect(testingText).toContain(
      "Read a `--json` run with `await readProcessResult(...)`, then assert the literal cause, state and data the test expects.",
    );
    expect(testingText).not.toContain(
      "Read `JSON.parse` output into a variable typed `unknown`",
    );
    expect(testingText).toContain(
      "Test a command with held-open stdin through the real process",
    );
    expect(testingText).toContain(
      '`runInProcess` returns `kind: "stopped"` after a stop signal, and `kind: "no-envelope"` when even the run\'s fallback failed to give a valid envelope.',
    );
    expect(testingText).toContain(
      "`setup` also takes `onCrash` for crash-path tests. After an uncaught error or unhandled rejection while one of that entry's runs is in flight, the kernel stops owned programs, writes an emergency record only when `setup.emergencyRecord` is supplied (without one nothing is written), and calls `onCrash` once with the error before exiting non-zero. Once no in-process run is in flight, the kernel removes its process listeners, so a later error reaches the test runner.",
    );

    for (const documentText of [testingText, stationsText]) {
      for (const sentence of reachabilitySentences)
        expect(documentText).toContain(sentence);
      expect(documentText).toContain(verifySkillPath);
      expect(documentText).not.toContain("verify-cli/SKILL.md)");
    }
    expect(brokenLinks(skillFolder)).toEqual([]);

    const verifyLinkTargets = [
      "../../verify-cli/SKILL.md",
      "../verify-cli/SKILL.md",
      "node_modules/agent-cli-kernel/skills/verify-cli/SKILL.md",
      "../../verify-cli/SKILL.md#sweep",
    ];
    for (const target of verifyLinkTargets) {
      const folder = ownedFolder("kernel-author-guide-verify-link-");
      const skill = join(folder, "skill");
      const targetPath = target.split("#")[0] ?? target;
      write(skill, "references/testing.md", `See [verify-cli](${target}).\n`);
      expect(brokenLinks(skill)).toEqual([
        `references/testing.md -> ${resolve(join(skill, "references"), targetPath)}`,
      ]);
      write(skill, "references/testing.md", `See ${verifySkillPath}.\n`);
      expect(brokenLinks(skill)).toEqual([]);
    }
  });

  test("references/commands.md and references/stations.md hold the lazy set-up, load-time error, defaultCommand, stop signal, Programs and start-up throw rows", () => {
    const commandsRaw = readFileSync(
      join(skillFolder, "references/commands.md"),
      "utf8",
    );
    const commandsText = commandsRaw.replaceAll(/\s+/g, " ");
    const stationsRaw = readFileSync(
      join(skillFolder, "references/stations.md"),
      "utf8",
    );

    expect(commandsText).toContain(
      "Build declarations without reading settings or opening providers. Check a setting, a path or a provider inside the handler that needs it, so a bad setting never breaks `--help` or another command.",
    );
    expect(commandsText).toContain(
      "An error thrown while the module loads, before `runProcess` runs, prints a native error and no envelope. Keep module load free of checks that can fail.",
    );
    expect(commandsText).toContain(
      "`defaultCommand` on `contractFor` names a command that runs when the CLI's name is typed alone in an interactive terminal; its summary must include `defaultCommandDisclosure`. Any other empty invocation without `--json` or `--deadline-ms` prints plain help and exits 0, while `--json` alone still refuses with `USAGE_INVALID_INVOCATION`.",
    );
    expect(commandsText).toContain(
      "`help` takes optional `summary` (1 to 240 chars) and **Agent start block** (`agentStart`, `{ note?, commands: [{ command, summary }] }`: `note` 1 to 240, 1 to 8 `commands` with `command` 1 to 120 and `summary` 1 to 160; all trimmed, no control or format characters), shown after `Usage:` and `summary` in `--help` and in `--help --json`.",
    );
    expect(commandsText).toContain(
      "`help` on `contractFor` accepts optional `summary` (replacing the default `Commands for <cli>.` line) and optional `agentStart` (`{ note?, commands }`, printed under `Start here (for AI agents):` right after `Usage:` and `summary`, before command groups, with `commands` aligned in two columns).",
    );
    expect(commandsText).toContain(
      "`group` is an optional **Help group** (trimmed, 1 to 64 characters, no control or format characters) that groups the command under a named heading in plain `--help` and exposes `group` in `--help --json`.",
    );
    expect(commandsText).toContain(
      "A stop request aborts `context.signal` even when the command sets no deadline; start no new work after it aborts.",
    );

    const programsSection =
      commandsRaw.split("\n## Programs\n")[1]?.split("\n## ")[0] ?? "";
    expect(programsSection).toContain("programs.inspect");
    expect(programsSection).toContain("programs.supplied");
    expect(programsSection).toContain("callerProgramDisclosure");
    expect(programsSection).toContain("programStopCause");
    expect(programsSection).toContain("exitCode");
    expect(programsSection).toContain("terminationConfirmed");
    expect(programsSection).toContain("outputTruncated");

    const startUpThrows =
      stationsRaw.split("## Start-up throws")[1]?.split("\n## ")[0] ?? "";
    expect(startUpThrows).toContain(
      'defaultCommand <identity> summary must include "Runs when the CLI\'s name is typed alone in a terminal.".',
    );
    expect(startUpThrows).toContain(
      "<identity> runs programs and supports a deadline, so it must declare its program-stop station (programStopCause).",
    );
  });

  function namedValueImportsFrom(
    sourceText: string,
    moduleName: string,
  ): Set<string> {
    const sourceFile = ts.createSourceFile(
      "src/commands.ts",
      sourceText,
      ts.ScriptTarget.Latest,
      true,
    );
    const names = new Set<string>();
    for (const statement of sourceFile.statements) {
      if (
        !ts.isImportDeclaration(statement) ||
        !ts.isStringLiteral(statement.moduleSpecifier) ||
        statement.moduleSpecifier.text !== moduleName
      )
        continue;
      const clause = statement.importClause;
      if (
        clause === undefined ||
        clause.isTypeOnly ||
        clause.namedBindings === undefined ||
        !ts.isNamedImports(clause.namedBindings)
      )
        continue;
      for (const element of clause.namedBindings.elements)
        names.add(element.name.text);
    }
    return names;
  }

  test("the author skill and example import emptyInput, unchangedEffects and stationDefaults instead of declaring noInput, nothingChanged or stationWords", () => {
    const retiredTerms = ["noInput", "nothingChanged", "stationWords"] as const;
    const importedExports = [
      "emptyInput",
      "stationDefaults",
      "unchangedEffects",
    ] as const;
    const guideText = new Map<string, string>();
    for (const filePath of skillDocuments()) {
      const normalized = readFileSync(filePath, "utf8").replaceAll(/\s+/g, " ");
      guideText.set(relative(skillFolder, filePath), normalized);
      expect(normalized.toLowerCase()).not.toContain("exports no empty input");
      for (const term of retiredTerms)
        expect(normalized).not.toMatch(new RegExp(`\\b${term}\\b`));
    }
    expect(guideText.has("references/commands.md")).toBe(true);

    expect(example.size).toBeGreaterThan(0);
    for (const text of example.values()) {
      for (const term of retiredTerms)
        expect(text).not.toMatch(new RegExp(`\\b${term}\\b`));
    }

    const kernelImports = namedValueImportsFrom(
      example.get("src/commands.ts") ?? "",
      packageName,
    );
    for (const name of importedExports)
      expect(kernelImports.has(name)).toBe(true);

    const commandsText = guideText.get("references/commands.md") ?? "";
    const stationsText = guideText.get("references/stations.md") ?? "";
    const changingText = guideText.get("references/changing.md") ?? "";
    const exampleText = guideText.get("references/example.md") ?? "";

    expect(commandsText).toContain("emptyInput");
    expect(commandsText).toContain("unchangedEffects");
    expect(stationsText).toContain("stationDefaults");
    expect(changingText).toContain("unchangedEffects");
    for (const name of importedExports) expect(exampleText).toContain(name);
  });

  test("references/commands.md names all six input keys beside emptyInput", () => {
    const commandsRaw = readFileSync(
      join(skillFolder, "references/commands.md"),
      "utf8",
    );
    const inputSection =
      commandsRaw.split("\n## Input\n")[1]?.split("\n## ")[0] ?? "";
    const inputKeys = [
      "arguments",
      "options",
      "constraints",
      "deadlineSupported",
      "additionalArguments",
      "additionalOptions",
    ] as const;
    expect(inputSection).toContain("emptyInput");
    for (const key of inputKeys) expect(inputSection).toContain(`\`${key}\``);
  });

  test("references/commands.md names all four effects fields beside unchangedEffects", () => {
    const commandsRaw = readFileSync(
      join(skillFolder, "references/commands.md"),
      "utf8",
    );
    const resultSection =
      commandsRaw.split("\n## The result\n")[1]?.split("\n## ")[0] ?? "";
    const effectsFields = [
      "completed",
      "remaining",
      "uncertain",
      "inventoryComplete",
    ] as const;
    expect(resultSection).toContain("unchangedEffects");
    for (const field of effectsFields)
      expect(resultSection).toContain(`\`${field}\``);
  });

  test("SKILL.md routes to references/diagnostics.md, references/diagnostics.md covers publicRedaction, SecretSources, limits, loss reporting and the Diagnostics line with no code blocks, and references/commands.md holds the redaction sentence", () => {
    const normalize = (path: string) =>
      readFileSync(join(skillFolder, path), "utf8").replaceAll(/\s+/g, " ");

    const skillText = normalize("SKILL.md");
    expect(skillText).toContain("[diagnostics](references/diagnostics.md)");

    const diagnosticsPath = join(skillFolder, "references/diagnostics.md");
    expect(existsSync(diagnosticsPath)).toBe(true);
    expect(codeBlocks(diagnosticsPath)).toEqual([]);

    const diagnosticsText = normalize("references/diagnostics.md");
    const requiredDiagnosticsTerms = [
      "diagnosticsAddon",
      "context.diagnostics.record",
      "publicRedaction",
      "SecretSources",
      "Diagnostics:",
      "droppedRecords",
      "unflushedRecords",
      "truncatedRecords",
      "countsComplete",
      "sinkFailure",
      "closed",
    ] as const;
    for (const term of requiredDiagnosticsTerms)
      expect(diagnosticsText).toContain(term);

    const diagnosticsLevels = [
      "trace",
      "debug",
      "info",
      "warning",
      "error",
      "fatal",
    ] as const;
    for (const level of diagnosticsLevels)
      expect(diagnosticsText).toContain(`\`"${level}"\``);

    const sinkFailures = [
      "capacity",
      "setup",
      "write",
      "flush-timeout",
      "close",
    ] as const;
    for (const failure of sinkFailures)
      expect(diagnosticsText).toContain(`\`"${failure}"\``);

    const secretSourceKeys = ["options", "fileOptions", "environment"] as const;
    for (const key of secretSourceKeys)
      expect(diagnosticsText).toContain(`\`${key}\``);

    const documentedLimits = [
      "64,000 bytes",
      "16 levels",
      "1,000 items",
      "16,000 visited nodes",
      "256 queued records",
      "1,000,000 bytes",
      "10,000,000 bytes",
      "50 log files",
      "500 ms",
      "65,536 bytes",
    ] as const;
    for (const limit of documentedLimits)
      expect(diagnosticsText).toContain(limit);

    const commandsRaw = readFileSync(
      join(skillFolder, "references/commands.md"),
      "utf8",
    );
    const resultSection = (
      commandsRaw.split("\n## The result\n")[1]?.split("\n## ")[0] ?? ""
    ).replaceAll(/\s+/g, " ");
    expect(resultSection).toContain(
      "The kernel redacts the secrets your run setup declares from message and data. It cannot find a secret you did not declare, and it does not redact transaction facts or scope keys.",
    );
  });

  test("references/diagnostics.md states that option matching is exact and every alias of a secret option must be listed", () => {
    const diagnosticsRaw = readFileSync(
      join(skillFolder, "references/diagnostics.md"),
      "utf8",
    );
    const redactionSection = (
      diagnosticsRaw
        .split("\n## Public redaction and sharing one `SecretSources`\n")[1]
        ?.split("\n## ")[0] ?? ""
    ).replaceAll(/\s+/g, " ");
    expect(redactionSection).toContain(
      "exact strings listed in `options` and `fileOptions`",
    );
    expect(redactionSection).toContain(
      "every accepted spelling of a secret option, each alias included",
    );
    expect(redactionSection).toContain("is not redacted");
  });

  test("references/diagnostics.md describes normal JSONL lines separately from shortened lines carrying truncated and retainedPrefix", () => {
    const diagnosticsRaw = readFileSync(
      join(skillFolder, "references/diagnostics.md"),
      "utf8",
    );
    const recordingSection = (
      diagnosticsRaw.split("\n## Recording\n")[1]?.split("\n## ")[0] ?? ""
    ).replaceAll(/\s+/g, " ");
    expect(recordingSection).toContain("normal JSONL line");
    expect(recordingSection).toContain("`event` and `facts`");
    expect(recordingSection).toContain("shortened JSONL line");
    expect(recordingSection).toContain("`truncated`");
    expect(recordingSection).toContain("`retainedPrefix`");
  });

  test("references/diagnostics.md narrows public redaction to the listed result-envelope fields and excludes menu header lines and row labels", () => {
    const diagnosticsRaw = readFileSync(
      join(skillFolder, "references/diagnostics.md"),
      "utf8",
    );
    const introSection = (
      diagnosticsRaw.split("\n## Setup\n")[0] ?? ""
    ).replaceAll(/\s+/g, " ");
    expect(introSection).toContain("result-envelope fields listed below");
    expect(introSection).not.toContain(
      "keep declared secrets out of public output",
    );

    const redactionSection = (
      diagnosticsRaw
        .split("\n## Public redaction and sharing one `SecretSources`\n")[1]
        ?.split("\n## ")[0] ?? ""
    ).replaceAll(/\s+/g, " ");
    expect(redactionSection).toContain("Menu header lines and row labels");
    expect(redactionSection).toContain("are also not redacted");
    expect(redactionSection).toContain(
      "never put a declared secret in a menu header line or row label",
    );
  });

  test("references/menu.md states that public redaction does not redact menu header lines or row labels", () => {
    const menuRaw = readFileSync(
      join(skillFolder, "references/menu.md"),
      "utf8",
    );
    const showingRowsSection = (
      menuRaw.split("\n## Showing rows\n")[1]?.split("\n## ")[0] ?? ""
    ).replaceAll(/\s+/g, " ");
    expect(showingRowsSection).toContain(
      "Public redaction does not redact menu header lines or row labels",
    );
    expect(showingRowsSection).toContain(
      "never put a declared secret in either",
    );
  });

  test("references/diagnostics.md states that exceeding the flush budget sets flush-timeout only when no earlier sink failure was recorded", () => {
    const diagnosticsRaw = readFileSync(
      join(skillFolder, "references/diagnostics.md"),
      "utf8",
    );
    const limitsSection = (
      diagnosticsRaw.split("\n## Limits\n")[1]?.split("\n## ")[0] ?? ""
    ).replaceAll(/\s+/g, " ");
    const flushBudgetBullet =
      limitsSection.split("- **Flush budget:**")[1] ?? "";
    expect(flushBudgetBullet).toContain(
      '`sinkFailure: "flush-timeout"` only when no earlier sink failure was recorded',
    );
    expect(flushBudgetBullet).toContain(
      'an earlier failure such as `"capacity"` is kept',
    );
  });

  test("references/diagnostics.md and references/terminal-status.md state both crash-flush exceptions separately from the successful-flush bound", () => {
    for (const file of [
      "references/diagnostics.md",
      "references/terminal-status.md",
    ]) {
      const normalized = readFileSync(
        join(skillFolder, file),
        "utf8",
      ).replaceAll(/\s+/g, " ");
      expect(normalized).toContain(
        "when the log file can be opened synchronously or is already open with no partial write in flight",
      );
      expect(normalized).toContain(
        "Two failure cases lose more records: if another process holds the allocation lock at crash time",
      );
      expect(normalized).toContain(
        'synchronous allocation fails with `"capacity"`',
      );
      expect(normalized).toContain(
        "if a partial asynchronous write is already in flight",
      );
      expect(normalized).toContain("avoid interleaving bytes");
    }
  });
});

describe("kernel behaviour the author skill states in words", () => {
  const usageRefusal = (message: string) => ({
    kind: "envelope",
    exitCode: 2,
    envelope: { message, result: { causeCode: "USAGE_INVALID_INVOCATION" } },
  });

  function readContract(
    refusal = { repairAction: "Repair the input.", text: "Run it again." },
    words = { trigger: "The read ran.", summary: "Read.", message: "Read." },
  ) {
    return kernel.contractFor({
      cli: "guide",
      commands: [
        kernel.command({
          identity: "guide.read",
          route: ["read"],
          summary: words.summary,
          input: emptyInput,
          capabilities: {},
          stations: [
            kernel.station(kernel.commonCauses, {
              ...stationWords,
              commandIdentity: "guide.read",
              causeCode: "SUCCESS_UNCHANGED",
              trigger: words.trigger,
              repairAction: null,
              guidance: { next: { kind: "done" } },
              independentObservable: "guide.read:ran",
            }),
            kernel.station(kernel.commonCauses, {
              ...stationWords,
              commandIdentity: "guide.read",
              causeCode: "DOMAIN_PRECONDITION_UNMET",
              trigger: "The read was refused.",
              repairAction: refusal.repairAction,
              guidance: { next: { kind: "instruction", text: refusal.text } },
              independentObservable: "guide.read:refused",
            }),
          ],
          run: (_input, context) =>
            context.result(
              { commandIdentity: "guide.read", causeCode: "SUCCESS_UNCHANGED" },
              { message: words.message, data: null, effects: unchanged },
            ),
        }),
      ],
    });
  }

  test("commands.md: plain lines follow a success's message, a refusal prints one stderr line without calling plain, a clean success prints no Diagnostics line, and a plain that is not a function throws at start-up", async () => {
    const run = kernel.runInProcess(readContract());
    const success = await run(["read"]);
    const refusal = await run(["read", "--bogus"]);
    if (success.kind !== "envelope" || refusal.kind !== "envelope")
      throw new Error("Expected two envelopes.");
    const calls: string[] = [];
    const plain = (envelope: unknown): readonly string[] => {
      calls.push(JSON.stringify(envelope));
      return ["  one", "two\u001b"];
    };
    expect(renderHuman("guide", success.envelope, plain)).toEqual([
      { stream: "stdout", text: "Read.\n  one\ntwo\n" },
    ]);
    expect(renderHuman("guide", refusal.envelope, plain)).toEqual([
      {
        stream: "stderr",
        text: `guide: ${refusal.envelope.message} [USAGE_INVALID_INVOCATION]\nRepair: Correct the invocation using this command's discovery.\n`,
      },
    ]);
    expect(calls).toHaveLength(1);
    const clean = {
      status: "available",
      file: null,
      sinkFailure: null,
      droppedRecords: 0,
      unflushedRecords: 0,
      truncatedRecords: 0,
      countsComplete: true,
      closed: false,
    } as const;
    expect(
      renderHuman("guide", { ...success.envelope, diagnostics: clean }),
    ).toEqual([{ stream: "stdout", text: "Read.\n" }]);
    expect(
      renderHuman("guide", {
        ...success.envelope,
        diagnostics: { ...clean, droppedRecords: 1 },
      }).at(-1),
    ).toEqual({ stream: "stdout", text: "Diagnostics: no log file\n" });
    expect(() => {
      Reflect.apply(kernel.command, undefined, [
        {
          identity: "guide.lines",
          route: ["lines"],
          summary: "Lines.",
          input: emptyInput,
          capabilities: {},
          plain: "lines",
          run: () => Promise.reject(new Error("Never runs.")),
        },
      ]);
    }).toThrow("plain must be a function");
  });

  test("testing.md: plain lines print only for a success the handler returned; a refusal, or a renderer that throws or returns no array, prints the default output", async () => {
    const run = kernel.runInProcess(readContract());
    const success = await run(["read"]);
    const refusal = await run(["read", "--bogus"]);
    if (success.kind !== "envelope" || refusal.kind !== "envelope")
      throw new Error("Expected two envelopes.");
    const lines = (): readonly string[] => ["one"];
    expect(renderHuman("guide", refusal.envelope, lines)).toEqual(
      renderHuman("guide", refusal.envelope),
    );
    for (const invalid of [
      (): unknown => {
        throw new Error("Renderer failed.");
      },
      (): unknown => "one",
    ])
      expect(renderHuman("guide", success.envelope, invalid)).toEqual(
        renderHuman("guide", success.envelope),
      );
  });

  test("commands.md, stations.md: the package exports emptyInput, unchangedEffects and stationDefaults", () => {
    expect(Object.keys(kernel)).toContain("emptyInput");
    expect(Object.keys(kernel)).toContain("unchangedEffects");
    expect(Object.keys(kernel)).toContain("stationDefaults");
    expect(Object.keys(kernel)).toContain("commonCauses");
  });

  test("stations.md: a brace that is no template token, in a repair action or in guidance text, throws at start-up with exactly the message the guide quotes, which names no station", () => {
    const placement =
      "Invalid run binding placement or guidance template token.";
    expect(() =>
      readContract({ repairAction: "Pass {name}.", text: "Run it again." }),
    ).toThrow(new Error(placement));
    expect(() =>
      readContract({ repairAction: "Pass a name.", text: "Send {name}." }),
    ).toThrow(new Error(placement));
    expect(() =>
      readContract({
        repairAction: "Close the } first.",
        text: "Run it again.",
      }),
    ).toThrow(new Error("Malformed guidance template token."));
  });

  test("stations.md: approval listed without state throws from contractFor, before any command runs, with the message the guide quotes, and a contract with no installedAddons builds", () => {
    expect(() =>
      kernel.contractFor({
        cli: "guide",
        commands: [],
        installedAddons: ["approval"],
      }),
    ).toThrow(
      new Error(
        "Approval requires the state add-on: list state in installedAddons and pass the add-on made by contractFor.stateAddon.",
      ),
    );
    expect(readContract().cli).toBe("guide");
  });

  test("stations.md: a template token in a repair action, and a brace in a trigger, a summary or a message, are accepted", async () => {
    const contract = readContract(
      { repairAction: "Inspect run {runId}.", text: "Run it again." },
      {
        trigger: "The read ran {here}.",
        summary: "Read {anything}.",
        message: "Read {this}.",
      },
    );
    expect(await kernel.runInProcess(contract)(["read"])).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: { message: "Read {this}." },
    });
  });

  test("commands.md: <command> --help answers with exit code 0 and that command's discovery, as --discover-command does", async () => {
    const run = kernel.runInProcess(readContract());
    const help = await run(["read", "--help"]);
    expect(help).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          commandIdentity: "guide.command-discovery",
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            command: { commandIdentity: "guide.read" },
            input: emptyInput,
          },
        },
      },
    });
    const discovered = await run(["--discover-command", "guide.read"]);
    expect(help.kind === "envelope" && help.envelope.result.data).toEqual(
      discovered.kind === "envelope" && discovered.envelope.result.data,
    );
  });

  test("commands.md: an unknown command is refused with USAGE_UNKNOWN_COMMAND and exit code 2, with or without --help, suggesting the closest route without naming the word", async () => {
    const run = kernel.runInProcess(readContract());
    for (const argv of [["raed"], ["raed", "--help"]]) {
      expect(await run(argv)).toMatchObject({
        kind: "envelope",
        exitCode: 2,
        envelope: {
          message:
            'No declared command matches this invocation. Did you mean "read"?',
          result: { causeCode: "USAGE_UNKNOWN_COMMAND" },
        },
      });
    }
  });

  test("commands.md: --discover-all returns every command's input and results without trigger, guidance or repairAction", async () => {
    const contract = readContract();
    const run = kernel.runInProcess(contract);
    const all = await run(["--discover-all"]);
    const expected = contract.discoverAll();
    expect(all).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          commandIdentity: "guide.full-discovery",
          causeCode: "SUCCESS_UNCHANGED",
          data: expected,
        },
      },
    });
    const readEntry = expected.commands.find(
      (entry) => entry.command.commandIdentity === "guide.read",
    );
    expect(readEntry?.input).toEqual(emptyInput);
    expect(readEntry?.stations.length).toBeGreaterThan(0);
    for (const item of readEntry?.stations ?? []) {
      expect(Object.hasOwn(item, "trigger")).toBe(false);
      expect(Object.hasOwn(item, "guidance")).toBe(false);
      expect(Object.hasOwn(item, "repairAction")).toBe(false);
    }
  });

  test("commands.md: a usage refusal is exit code 2 and its message names what was wrong: an option the command does not declare, or a missing argument", async () => {
    expect(
      await kernel.runInProcess(readContract())(["read", "--wat"]),
    ).toMatchObject(
      usageRefusal(
        "The invocation uses --wat, an option this command does not declare.",
      ),
    );
    const show = kernel.command({
      identity: "guide.show",
      route: ["show"],
      summary: "Show.",
      input: {
        ...emptyInput,
        arguments: [
          {
            name: "planet",
            summary: "The planet.",
            required: true,
            value: {
              kind: "string",
              minLength: 1,
              maxLength: 9,
              choices: null,
              pattern: null,
            },
          },
        ],
      },
      capabilities: {},
      run: (input, context) =>
        context.result(
          { commandIdentity: "guide.show", causeCode: "SUCCESS_UNCHANGED" },
          { message: input.planet, data: null, effects: unchanged },
        ),
    });
    const run = kernel.runInProcess(
      kernel.contractFor({ cli: "guide", commands: [show] }),
    );
    expect(await run(["show", "mars"])).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: { message: "mars" },
    });
    expect(await run(["show"])).toMatchObject(
      usageRefusal("The required argument planet is missing."),
    );
  });

  test("commands.md: a long option accepts both space and equals forms, a boolean flag refuses a value, and a one-dash alias takes its value as the next word only", async () => {
    const count = kernel.command({
      identity: "guide.count",
      route: ["count"],
      summary: "Count.",
      input: {
        ...emptyInput,
        options: [
          {
            name: "--to",
            aliases: ["-t"],
            summary: "Where to stop.",
            required: false,
            repeatable: false,
            value: { kind: "integer", minimum: 0, maximum: 9 },
          },
          {
            name: "--verbose",
            aliases: [],
            summary: "Verbose.",
            required: false,
            repeatable: false,
            value: null,
          },
        ],
      },
      capabilities: {},
      run: (input, context) =>
        context.result(
          { commandIdentity: "guide.count", causeCode: "SUCCESS_UNCHANGED" },
          {
            message: "Counted.",
            data: input["--to"] ?? null,
            effects: unchanged,
          },
        ),
    });
    const run = kernel.runInProcess(
      kernel.contractFor({ cli: "guide", commands: [count] }),
    );
    expect(await run(["count", "--to", "3"])).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: { result: { data: 3 } },
    });
    expect(await run(["count", "--to=3"])).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: { result: { data: 3 } },
    });
    expect(await run(["count", "--verbose=yes"])).toMatchObject(
      usageRefusal("The option --verbose takes no value."),
    );
    expect(await run(["count", "-t=3"])).toMatchObject(
      usageRefusal(
        "The invocation uses -t, an option this command does not declare. Did you mean --to?",
      ),
    );
  });

  test("commands.md: kernel switches take precedence over option values, so --name=--help=x passes the value while --name --help=x is refused", async () => {
    const show = kernel.command({
      identity: "guide.show",
      route: ["show"],
      summary: "Show.",
      input: {
        ...emptyInput,
        arguments: [
          {
            name: "item",
            summary: "Item.",
            required: false,
            value: {
              kind: "string",
              minLength: 1,
              maxLength: 32,
              choices: null,
              pattern: null,
            },
          },
        ],
        options: [
          {
            name: "--name",
            aliases: [],
            summary: "Name.",
            required: false,
            repeatable: false,
            value: {
              kind: "string",
              minLength: 1,
              maxLength: 32,
              choices: null,
              pattern: null,
            },
          },
        ],
      },
      capabilities: {},
      run: (input, context) =>
        context.result(
          { commandIdentity: "guide.show", causeCode: "SUCCESS_UNCHANGED" },
          {
            message: "Shown.",
            data: {
              name: input["--name"] ?? null,
              item: input.item ?? null,
            },
            effects: unchanged,
          },
        ),
    });
    const run = kernel.runInProcess(
      kernel.contractFor({ cli: "guide", commands: [show] }),
    );
    expect(await run(["show", "--name=--help=x"])).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: { result: { data: { name: "--help=x", item: null } } },
    });
    expect(await run(["show", "--name", "--help=x"])).toMatchObject(
      usageRefusal("The option --help takes no value."),
    );
    expect(await run(["show", "--", "--help=x"])).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: { result: { data: { name: null, item: "--help=x" } } },
    });
  });

  test("menu.md: a menu command requires notInteractiveCause, refuses before handler entry when not interactive, and picks or cancels with scriptedTerminal", async () => {
    const causes = {
      ...kernel.commonCauses,
      DOMAIN_GUIDE_NEEDS_TERMINAL: {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "next",
      },
      DOMAIN_GUIDE_NOTHING_CHOSEN: {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "next",
      },
    } as const satisfies kernel.CauseTable;
    const stations = [
      kernel.station(causes, {
        ...stationWords,
        commandIdentity: "guide.choose",
        causeCode: "SUCCESS_UNCHANGED",
        trigger: "Picked.",
        repairAction: null,
        guidance: { next: { kind: "done" } },
        independentObservable: "guide.choose:picked",
      }),
      kernel.station(causes, {
        ...stationWords,
        commandIdentity: "guide.choose",
        causeCode: "DOMAIN_GUIDE_NEEDS_TERMINAL",
        trigger: "Needs an interactive terminal.",
        repairAction: "Run in a terminal.",
        guidance: { next: { kind: "instruction", text: "Run interactively." } },
        independentObservable: "guide.choose:needs-terminal",
      }),
      kernel.station(causes, {
        ...stationWords,
        commandIdentity: "guide.choose",
        causeCode: "DOMAIN_GUIDE_NOTHING_CHOSEN",
        trigger: "Cancelled at the menu.",
        repairAction: "Run again to choose.",
        guidance: { next: { kind: "instruction", text: "Choose an item." } },
        independentObservable: "guide.choose:cancelled",
      }),
    ] as const;
    expect(() =>
      kernel.command({
        identity: "guide.choose",
        route: ["choose"],
        summary: "Choose.",
        input: emptyInput,
        capabilities: { menu: true },
        stations,
        run: (_input, context) =>
          context.result(
            { commandIdentity: "guide.choose", causeCode: "SUCCESS_UNCHANGED" },
            { message: "Done.", data: null, effects: unchanged },
          ),
      }),
    ).toThrow("notInteractiveCause");

    let calls = 0;
    const choose = kernel.command({
      identity: "guide.choose",
      route: ["choose"],
      summary: "Choose.",
      input: emptyInput,
      capabilities: { menu: true },
      notInteractiveCause: "DOMAIN_GUIDE_NEEDS_TERMINAL",
      stations,
      run: async (_input, context) => {
        calls += 1;
        const picked = await context.menu.show({
          lines: ["Choose one:"],
          rows: [{ label: "first", value: "first" }],
        });
        if (picked.kind === "cancelled")
          return context.result(
            {
              commandIdentity: "guide.choose",
              causeCode: "DOMAIN_GUIDE_NOTHING_CHOSEN",
            },
            { message: "Nothing was opened.", data: null, effects: unchanged },
          );
        return context.result(
          { commandIdentity: "guide.choose", causeCode: "SUCCESS_UNCHANGED" },
          { message: picked.value, data: picked.value, effects: unchanged },
        );
      },
    });
    const contract = kernel.contractFor({
      cli: "guide",
      commands: [choose],
      causes,
      installedAddons: ["menu"],
    });
    expect(
      await kernel.runInProcess(contract, { addons: { menu: menuAddon() } })([
        "choose",
      ]),
    ).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: { result: { causeCode: "DOMAIN_GUIDE_NEEDS_TERMINAL" } },
    });
    expect(calls).toBe(0);
    expect(
      await kernel.runInProcess(contract, {
        addons: { menu: menuAddon() },
        terminal: kernel.scriptedTerminal(["\x1b"]),
      })(["choose"]),
    ).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: { result: { causeCode: "DOMAIN_GUIDE_NOTHING_CHOSEN" } },
    });
    expect(
      await kernel.runInProcess(contract, {
        addons: { menu: menuAddon() },
        terminal: kernel.scriptedTerminal(["\r"]),
      })(["choose"]),
    ).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: { result: { data: "first" } },
    });
  });

  test("commands.md and stations.md: defaultCommand runs only on interactive non-json empty runs, requires defaultCommandDisclosure, and throws at start-up without it", async () => {
    const homeCommand = (summary: string) =>
      kernel.command({
        identity: "guide.home",
        route: ["home"],
        summary,
        input: emptyInput,
        capabilities: {},
        run: (_input, context) =>
          context.result(
            { commandIdentity: "guide.home", causeCode: "SUCCESS_UNCHANGED" },
            { message: "Home.", data: null, effects: unchanged },
          ),
      });
    const undisclosed = homeCommand("Open the home view.");
    expect(() =>
      kernel.contractFor({
        cli: "guide",
        commands: [undisclosed],
        defaultCommand: undisclosed,
      }),
    ).toThrow(
      new Error(
        'defaultCommand guide.home summary must include "Runs when the CLI\'s name is typed alone in a terminal.".',
      ),
    );

    const disclosed = homeCommand(
      `Open the home view. ${kernel.defaultCommandDisclosure}`,
    );
    const contract = kernel.contractFor({
      cli: "guide",
      commands: [disclosed],
      defaultCommand: disclosed,
    });

    for (const interactive of [true, false]) {
      for (const machine of [true, false]) {
        const argv = machine ? ["--json"] : [];
        const ran = await kernel.runInProcess(
          contract,
          interactive ? { terminal: kernel.scriptedTerminal([]) } : {},
        )(argv);
        if (interactive && !machine) {
          expect(ran).toMatchObject({
            kind: "envelope",
            exitCode: 0,
            envelope: {
              result: {
                commandIdentity: "guide.home",
                causeCode: "SUCCESS_UNCHANGED",
              },
            },
          });
        } else if (!machine) {
          expect(ran).toMatchObject({
            kind: "envelope",
            exitCode: 0,
            envelope: {
              result: {
                commandIdentity: "guide.help",
                causeCode: "SUCCESS_UNCHANGED",
              },
            },
          });
        } else {
          expect(ran).toMatchObject({
            kind: "envelope",
            exitCode: 2,
            envelope: {
              result: { causeCode: "USAGE_INVALID_INVOCATION" },
            },
          });
        }
      }
    }
  });

  test("commands.md: a stop request aborts context.signal even when deadlineSupported is false", async () => {
    const entered = deferred();
    const signalAborted = deferred();
    const recorder = recordingHost();
    const wait = kernel.command({
      identity: "guide.wait",
      route: ["wait"],
      summary: "Wait for a stop signal without a deadline.",
      input: emptyInput,
      capabilities: {},
      run: async (_input, context) => {
        entered.resolve();
        await aborted(context.signal);
        if (context.signal.aborted) signalAborted.resolve();
        return context.result(
          { commandIdentity: "guide.wait", causeCode: "SUCCESS_UNCHANGED" },
          { message: "Stopped.", data: null, effects: unchanged },
        );
      },
    });
    const contract = kernel.contractFor({ cli: "guide", commands: [wait] });
    const run = runInProcessOn(contract, {}, () => recorder.host);
    const pending = run(["wait"]);
    await entered.promise;
    recorder.signal("SIGTERM");
    await signalAborted.promise;
    await pending;
  });

  test("commands.md and stations.md: programs.inspect, programs.supplied with callerProgramDisclosure, programStopCause start-up throw, and ProgramResult fields work as documented", async () => {
    const causes = {
      ...kernel.commonCauses,
      DOMAIN_GUIDE_PROGRAM_STOPPED: {
        outcome: "failed",
        transactionState: "unchanged",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "handoff",
      },
    } as const;
    const deadlineInput = { ...emptyInput, deadlineSupported: true } as const;

    expect(() =>
      kernel.command({
        identity: "guide.probe",
        route: ["probe"],
        summary: "Run a tool with a deadline.",
        input: deadlineInput,
        capabilities: { programs: true },
        run: (_input, context) =>
          context.result(
            { commandIdentity: "guide.probe", causeCode: "SUCCESS_UNCHANGED" },
            { message: "Done.", data: null, effects: unchanged },
          ),
      }),
    ).toThrow(
      new Error(
        "guide.probe runs programs and supports a deadline, so it must declare its program-stop station (programStopCause).",
      ),
    );

    const executable = kernel.boundary.path(process.execPath);
    const limit = 16;
    const programRequest = (args: readonly string[]) => ({
      executable,
      args,
      timeoutMilliseconds: 3_000,
      outputLimitBytes: limit,
      shutdownMilliseconds: 500,
    });
    const inspectCmd = kernel.command({
      identity: "guide.inspect-tool",
      route: ["inspect-tool"],
      summary: "Inspect tool output across sizes.",
      input: deadlineInput,
      capabilities: { programs: true },
      programStopCause: "DOMAIN_GUIDE_PROGRAM_STOPPED",
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "guide.inspect-tool",
          causeCode: "SUCCESS_UNCHANGED",
          trigger: "Inspection finished.",
          repairAction: null,
          guidance: { next: { kind: "done" } },
          independentObservable: "guide.inspect-tool:ok",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "guide.inspect-tool",
          causeCode: "DOMAIN_GUIDE_PROGRAM_STOPPED",
          trigger: "Inspection stopped before finish.",
          repairAction: "Inspect the stopped tool.",
          guidance: {
            handoff: {
              owner: "operator",
              reason: "Program stopped.",
              inspect: [{ kind: "instruction", text: "Check logs." }],
            },
          },
          independentObservable: "guide.inspect-tool:stopped",
        }),
      ],
      run: async (_input, context) => {
        const observations: {
          readonly length: number;
          readonly exitCode: number | null;
          readonly terminationConfirmed: boolean;
          readonly outputTruncated: boolean;
        }[] = [];
        for (const length of [0, 1, limit - 1, limit, limit + 1, limit * 2]) {
          const ran = await context.programs.inspect(
            programRequest([
              "-e",
              `process.stdout.write("x".repeat(${String(length)}))`,
            ]),
          );
          switch (ran.kind) {
            case "ran":
              observations.push({
                length,
                exitCode: ran.exitCode,
                terminationConfirmed: ran.terminationConfirmed,
                outputTruncated: ran.outputTruncated,
              });
              break;
            case "not-started":
              throw new Error(`Unexpected not-started: ${ran.code}`);
            default: {
              const unhandled: never = ran;
              throw new Error(`Unhandled result: ${String(unhandled)}`);
            }
          }
        }
        return context.result(
          {
            commandIdentity: "guide.inspect-tool",
            causeCode: "SUCCESS_UNCHANGED",
          },
          {
            message: "Inspected.",
            data: { observations },
            effects: unchanged,
          },
        );
      },
    });

    const suppliedUndisclosed = kernel.command({
      identity: "guide.supplied-bad",
      route: ["supplied-bad"],
      summary: "Run a program without disclosure.",
      input: emptyInput,
      capabilities: { programs: true },
      run: async (_input, context) => {
        let rejected = "";
        try {
          await context.programs.supplied(programRequest(["-e", ""]));
        } catch (error) {
          rejected = error instanceof Error ? error.message : String(error);
        }
        return context.result(
          {
            commandIdentity: "guide.supplied-bad",
            causeCode: "SUCCESS_UNCHANGED",
          },
          { message: "Checked.", data: { rejected }, effects: unchanged },
        );
      },
    });

    const suppliedDisclosed = kernel.command({
      identity: "guide.supplied-ok",
      route: ["supplied-ok"],
      summary: `Run a caller tool. ${callerProgramDisclosure}`,
      input: emptyInput,
      capabilities: { programs: true },
      run: async (_input, context) => {
        const ran = await context.programs.supplied(
          programRequest(["-e", 'process.stdout.write("ok")']),
        );
        if (ran.kind !== "ran")
          throw new Error(`Unexpected not-started: ${ran.code}`);
        return context.result(
          {
            commandIdentity: "guide.supplied-ok",
            causeCode: "SUCCESS_UNCHANGED",
          },
          {
            message: "Ran.",
            data: {
              stdout: ran.stdout,
              exitCode: ran.exitCode,
              terminationConfirmed: ran.terminationConfirmed,
              outputTruncated: ran.outputTruncated,
            },
            effects: unchanged,
          },
        );
      },
    });

    const contract = kernel.contractFor({
      cli: "guide",
      commands: [inspectCmd, suppliedUndisclosed, suppliedDisclosed],
      causes,
      installedAddons: ["programs"],
    });
    const run = kernel.runInProcess(contract, {
      addons: { programs: programsAddon() },
    });

    const inspected = await run(["inspect-tool"]);
    expect(inspected).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            observations: [
              {
                length: 0,
                exitCode: 0,
                terminationConfirmed: true,
                outputTruncated: false,
              },
              {
                length: 1,
                exitCode: 0,
                terminationConfirmed: true,
                outputTruncated: false,
              },
              {
                length: limit - 1,
                exitCode: 0,
                terminationConfirmed: true,
                outputTruncated: false,
              },
              {
                length: limit,
                exitCode: 0,
                terminationConfirmed: true,
                outputTruncated: false,
              },
              {
                length: limit + 1,
                exitCode: 0,
                terminationConfirmed: true,
                outputTruncated: true,
              },
              {
                length: limit * 2,
                exitCode: 0,
                terminationConfirmed: true,
                outputTruncated: true,
              },
            ],
          },
        },
      },
    });

    const badSupplied = await run(["supplied-bad"]);
    expect(badSupplied).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          data: {
            rejected: "The command summary does not disclose caller programs.",
          },
        },
      },
    });

    const okSupplied = await run(["supplied-ok"]);
    expect(okSupplied).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          data: {
            stdout: "ok",
            exitCode: 0,
            terminationConfirmed: true,
            outputTruncated: false,
          },
        },
      },
    });
  }, 30_000);

  test("commands.md: an error thrown while the module loads before runProcess prints a native error on stderr and no envelope on stdout", async () => {
    const folder = ownedFolder("kernel-author-guide-load-throw-");
    const entry = join(folder, "entry.ts");
    const kernelEntry = join(repository, "kernel/src/kernel/index.ts");
    write(
      folder,
      "entry.ts",
      [
        `import { contractFor, runProcess } from ${JSON.stringify(kernelEntry)};`,
        'throw new Error("bad load setting");',
        'const contract = contractFor({ cli: "load-throw", commands: [] });',
        "await runProcess(contract)(process.argv.slice(2));",
        "",
      ].join("\n"),
    );
    const ran = await spawnBounded([process.execPath, entry, "--json"], {
      cwd: folder,
      boundMilliseconds: 4_000,
    });
    expect(ran.exit).not.toBe(0);
    expect(ran.stdout).toBe("");
    expect(ran.stderr).toContain("bad load setting");
  }, 10_000);
});

describe("kernel behaviour changing.md states in words", () => {
  const causes = {
    ...kernel.commonCauses,
    DOMAIN_GUIDE_HELD: refusedHandoff,
    DOMAIN_GUIDE_UNRESOLVED: refusedHandoff,
    DOMAIN_GUIDE_NEXT: { ...refusedHandoff, guidance: "next" },
    DOMAIN_GUIDE_NOT_OPENED: {
      ...refusedHandoff,
      outcome: "failed",
      transactionState: "completed",
    },
    DOMAIN_GUIDE_PARTIAL: {
      ...refusedHandoff,
      outcome: "failed",
      transactionState: "partially-completed",
    },
    DOMAIN_GUIDE_UNKNOWN: {
      ...refusedHandoff,
      outcome: "failed",
      transactionState: "unknown",
    },
  } as const;
  const look = {
    owner: "human",
    reason: "Look.",
    inspect: [{ kind: "command", command: "guide.pending", args: [] }],
  } as const;
  type Refusal =
    | "DOMAIN_GUIDE_HELD"
    | "DOMAIN_GUIDE_UNRESOLVED"
    | "DOMAIN_GUIDE_NOT_OPENED"
    | "DOMAIN_GUIDE_PARTIAL"
    | "DOMAIN_GUIDE_UNKNOWN"
    | "DOMAIN_AUTHORITY_REQUIRED";
  const refusalWords = {
    ...stationWords,
    commandIdentity: "guide.change",
    trigger: "The change was refused or not confirmed.",
    repairAction: "Ask a person.",
    guidance: { handoff: look },
  } as const;
  const refusals = [
    kernel.station(causes, {
      ...refusalWords,
      causeCode: "DOMAIN_GUIDE_HELD",
      independentObservable: "guide.change:held",
    }),
    kernel.station(causes, {
      ...refusalWords,
      causeCode: "DOMAIN_GUIDE_UNRESOLVED",
      independentObservable: "guide.change:unresolved",
    }),
    kernel.station(causes, {
      ...refusalWords,
      causeCode: "DOMAIN_GUIDE_NOT_OPENED",
      independentObservable: "guide.change:not-opened",
    }),
    kernel.station(causes, {
      ...refusalWords,
      causeCode: "DOMAIN_GUIDE_PARTIAL",
      independentObservable: "guide.change:partial",
    }),
    kernel.station(causes, {
      ...refusalWords,
      causeCode: "DOMAIN_GUIDE_UNKNOWN",
      independentObservable: "guide.change:unknown",
    }),
    kernel.station(causes, {
      ...refusalWords,
      causeCode: "DOMAIN_AUTHORITY_REQUIRED",
      independentObservable: "guide.change:authority",
    }),
  ] as const;
  const nextRefusal = kernel.station(causes, {
    ...stationWords,
    commandIdentity: "guide.change",
    causeCode: "DOMAIN_GUIDE_NEXT",
    trigger: "Refused with a next step.",
    repairAction: "Run it again.",
    guidance: { next: { kind: "instruction", text: "Run it again." } },
    independentObservable: "guide.change:next",
  });
  const succeeded = kernel.station(causes, {
    ...stationWords,
    commandIdentity: "guide.change",
    causeCode: "SUCCESS_COMPLETED",
    trigger: "The change was made.",
    repairAction: null,
    guidance: { next: { kind: "done" } },
    independentObservable: "guide.change:done",
  });

  function stateIn(report = "guide.pending") {
    const root = join(ownedFolder("kernel-author-guide-state-"), "state");
    return stateAddon({ root, report });
  }

  function change(
    state: ReturnType<typeof stateIn>,
    words: {
      readonly effects?: readonly [string, ...string[]];
      readonly held?: Refusal;
      readonly unresolved?: Refusal | "DOMAIN_GUIDE_NEXT";
      readonly readBack?: boolean | (() => Promise<boolean>);
      readonly ifNoResult?: kernel.IfNoResult;
      readonly deadlineSupported?: boolean;
      readonly beforeTransaction?: (signal: AbortSignal) => Promise<void>;
    } = {},
  ) {
    return kernel.changing({
      identity: "guide.change",
      route: ["change"],
      summary: "Change one thing.",
      input: {
        ...emptyInput,
        deadlineSupported: words.deadlineSupported ?? false,
      },
      capabilities: {},
      effectClass: "repository-local",
      effects: words.effects ?? ["guide.write"],
      ifNoResult: words.ifNoResult ?? state.descriptor.ifNoResult,
      heldLockCause: words.held ?? "DOMAIN_GUIDE_HELD",
      unresolvedCaseCause: words.unresolved ?? "DOMAIN_GUIDE_UNRESOLVED",
      stations: [succeeded, nextRefusal, ...refusals],
      run: async (_input, context) => {
        await words.beforeTransaction?.(context.signal);
        const outcome = await state.transaction(
          context.state,
          {
            command: "guide.change",
            scope: { resources: [{ resource: "guide", key: "one" }] },
          },
          async (transaction) => {
            const readBack = words.readBack;
            await transaction.record(
              "guide.write",
              () => Promise.resolve(),
              typeof readBack === "function"
                ? readBack
                : () => Promise.resolve(readBack ?? true),
            );
          },
        );
        if (outcome.kind !== "ran")
          return context.result(
            {
              commandIdentity: "guide.change",
              causeCode: "DOMAIN_GUIDE_UNRESOLVED",
            },
            { message: outcome.kind, data: null, effects: unchanged },
          );
        return outcome.proof.transactionState === "completed"
          ? context.result(
              {
                commandIdentity: "guide.change",
                causeCode: "SUCCESS_COMPLETED",
              },
              { message: "Changed.", data: null, transaction: outcome.proof },
            )
          : context.result(
              {
                commandIdentity: "guide.change",
                causeCode: "DOMAIN_GUIDE_UNKNOWN",
              },
              {
                message: "Unconfirmed.",
                data: null,
                transaction: outcome.proof,
              },
            );
      },
    });
  }

  function pending(
    next:
      | { readonly kind: "done" }
      | { readonly kind: "instruction"; readonly text: string } = {
      kind: "instruction",
      text: "Look.",
    },
    input: kernel.InputSchema = emptyInput,
    readsFrom?: ReturnType<typeof stateIn>,
  ) {
    return kernel.command({
      identity: "guide.pending",
      route: ["pending"],
      summary: "List unfinished changes.",
      input,
      capabilities: {},
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "guide.pending",
          causeCode: "SUCCESS_UNCHANGED",
          trigger: "Read.",
          repairAction: null,
          guidance: { next },
          independentObservable: "guide.pending:read",
        }),
      ],
      run: (_input, context) => {
        const report = readsFrom?.report();
        return context.result(
          { commandIdentity: "guide.pending", causeCode: "SUCCESS_UNCHANGED" },
          {
            message: "Read.",
            data: { unfinished: report?.ok ? report.unfinished : [] },
            effects: unchanged,
          },
        );
      },
    });
  }

  const stateful = (state: ReturnType<typeof stateIn>) =>
    ({
      cli: "guide",
      causes,
      state: state.descriptor,
      installedAddons: ["state"],
    }) as const;

  test("changing.md: a contract with a changing command and its pending command builds", () => {
    const state = stateIn();
    expect(
      kernel.contractFor({
        ...stateful(state),
        commands: [change(state), pending()],
      }).cli,
    ).toBe("guide");
  });

  test("changing.md: empty effects or a repeated effect throws Invalid changing declaration.", () => {
    const state = stateIn();
    expect(() => {
      Reflect.apply(kernel.changing, undefined, [
        {
          identity: "guide.change",
          route: ["change"],
          summary: "Change one thing.",
          input: emptyInput,
          capabilities: {},
          effectClass: "repository-local",
          effects: [],
          ifNoResult: state.descriptor.ifNoResult,
          heldLockCause: "DOMAIN_GUIDE_HELD",
          unresolvedCaseCause: "DOMAIN_GUIDE_UNRESOLVED",
          stations: [succeeded, ...refusals],
          run: () => Promise.reject(new Error("never runs")),
        },
      ]);
    }).toThrow(new Error("Invalid changing declaration."));
    expect(() =>
      change(state, { effects: ["guide.write", "guide.write"] }),
    ).toThrow(new Error("Invalid changing declaration."));
  });

  test("changing.md: a changing command without the state add-on throws Changing commands require the state add-on.", () => {
    const state = stateIn();
    expect(() =>
      kernel.contractFor({
        cli: "guide",
        causes,
        commands: [change(state), pending()],
      }),
    ).toThrow(new Error("Changing commands require the state add-on."));
  });

  test("changing.md: an ifNoResult that the state add-on did not make throws when changing() runs", () => {
    const state = stateIn();
    const other = stateIn();
    expect(() =>
      change(state, {
        ifNoResult: structuredClone(other.descriptor.ifNoResult),
      }),
    ).toThrow(
      new Error("ifNoResult must come from the state add-on descriptor."),
    );
  });

  test("changing.md: a report command that commands does not hold throws ifNoResult must name a declared inspect command.", () => {
    const state = stateIn("guide.report");
    expect(() =>
      kernel.contractFor({
        ...stateful(state),
        commands: [change(state), pending()],
      }),
    ).toThrow(new Error("ifNoResult must name a declared inspect command."));
  });

  test("changing.md: a declared report command that is not inspect throws ifNoResult must name a declared inspect command.", () => {
    const state = stateIn("guide.change");
    expect(() =>
      kernel.contractFor({
        ...stateful(state),
        commands: [change(state), pending()],
      }),
    ).toThrow(new Error("ifNoResult must name a declared inspect command."));
  });

  test("changing.md: a pending command whose success guidance is done throws ifNoResult needs explicit further inspection guidance.", () => {
    const state = stateIn();
    expect(() =>
      kernel.contractFor({
        ...stateful(state),
        commands: [change(state), pending({ kind: "done" })],
      }),
    ).toThrow(
      new Error("ifNoResult needs explicit further inspection guidance."),
    );
  });

  test("changing.md: a pending command with a required argument throws, because its ifNoResult step can never parse", () => {
    const state = stateIn();
    expect(() =>
      kernel.contractFor({
        ...stateful(state),
        commands: [
          change(state),
          pending(undefined, {
            ...emptyInput,
            arguments: [
              {
                name: "id",
                summary: "An id.",
                required: true,
                value: {
                  kind: "string",
                  minLength: 1,
                  maxLength: 9,
                  choices: null,
                  pattern: null,
                },
              },
            ],
          }),
        ],
      }),
    ).toThrow(
      new Error(
        "ifNoResult step guide.pending [] can never parse: required id is absent.",
      ),
    );
  });

  test("changing.md: an ifNoResult step carrying a global switch before -- throws at start-up", () => {
    const descriptor = createStateAddon((issuer) => ({
      ifNoResult: issuer.ifNoResult({
        kind: "command",
        command: "guide.pending",
        args: ["--json"],
      }),
      attach: () => ({
        transaction: () => Promise.reject(new Error("never runs")),
      }),
    }));
    const state = stateIn();
    expect(() =>
      kernel.contractFor({
        cli: "guide",
        causes,
        state: descriptor,
        installedAddons: ["state"],
        commands: [
          change(state, { ifNoResult: descriptor.ifNoResult }),
          pending(),
        ],
      }),
    ).toThrow(
      new Error(
        'ifNoResult step guide.pending ["--json"] carries a global switch before --.',
      ),
    );
  });

  test("changing.md: an ifNoResult step that routes to another command throws at start-up", () => {
    const descriptor = createStateAddon((issuer) => ({
      ifNoResult: issuer.ifNoResult({
        kind: "command",
        command: "guide.pending",
        args: ["all"],
      }),
      attach: () => ({
        transaction: () => Promise.reject(new Error("never runs")),
      }),
    }));
    const state = stateIn();
    const pendingWithArg = pending(undefined, {
      ...emptyInput,
      arguments: [
        {
          name: "scope",
          summary: "Optional scope.",
          required: false,
          value: {
            kind: "string",
            minLength: 1,
            maxLength: 9,
            choices: null,
            pattern: null,
          },
        },
      ],
    });
    const pendingAll = kernel.command({
      identity: "guide.pending-all",
      route: ["pending", "all"],
      summary: "List all unfinished changes.",
      input: emptyInput,
      capabilities: {},
      run: (_input, context) =>
        context.result(
          {
            commandIdentity: "guide.pending-all",
            causeCode: "SUCCESS_UNCHANGED",
          },
          { message: "Read.", data: null, effects: unchanged },
        ),
    });
    expect(() =>
      kernel.contractFor({
        cli: "guide",
        causes,
        state: descriptor,
        installedAddons: ["state"],
        commands: [
          change(state, { ifNoResult: descriptor.ifNoResult }),
          pendingWithArg,
          pendingAll,
        ],
      }),
    ).toThrow(
      new Error(
        'ifNoResult step guide.pending ["all"] routes to guide.pending-all.',
      ),
    );
  });

  test("changing.md: one cause for both coordination refusals, or an undeclared coordination cause, throws Changing commands need distinct coordination refusal stations.", () => {
    const state = stateIn();
    expect(() =>
      change(state, {
        held: "DOMAIN_GUIDE_UNRESOLVED",
        unresolved: "DOMAIN_GUIDE_UNRESOLVED",
      }),
    ).toThrow(
      new Error(
        "Changing commands need distinct coordination refusal stations.",
      ),
    );
    expect(() =>
      kernel.changing({
        identity: "guide.change",
        route: ["change"],
        summary: "Change one thing.",
        input: emptyInput,
        capabilities: {},
        effectClass: "repository-local",
        effects: ["guide.write"],
        ifNoResult: state.descriptor.ifNoResult,
        heldLockCause: "DOMAIN_GUIDE_UNDECLARED",
        unresolvedCaseCause: "DOMAIN_GUIDE_UNRESOLVED",
        stations: [succeeded, ...refusals],
        run: () => Promise.reject(new Error("never runs")),
      }),
    ).toThrow(
      new Error(
        "Changing commands need distinct coordination refusal stations.",
      ),
    );
  });

  test("changing.md: a kernel cause as a coordination refusal throws Coordination refusal causes are host-owned.", () => {
    const state = stateIn();
    expect(() =>
      kernel.contractFor({
        ...stateful(state),
        commands: [
          change(state, { held: "DOMAIN_AUTHORITY_REQUIRED" }),
          pending(),
        ],
      }),
    ).toThrow(new Error("Coordination refusal causes are host-owned."));
  });

  test("changing.md: a coordination refusal with a next step throws Coordination refusal requires an unchanged handoff.", () => {
    const state = stateIn();
    expect(() =>
      kernel.contractFor({
        ...stateful(state),
        commands: [
          change(state, { unresolved: "DOMAIN_GUIDE_NEXT" }),
          pending(),
        ],
      }),
    ).toThrow(new Error("Coordination refusal requires an unchanged handoff."));
  });

  test("changing.md: Start-up throws lists the --check and --dry-run refusal and changing() throws it", () => {
    const message =
      "Changing commands take no --check or --dry-run option. Repair: declare a separate inspect route for the look-only work, such as `<thing> plan` beside `<thing> apply` (ADR 0002).";
    const document = readFileSync(
      join(skillFolder, "references/changing.md"),
      "utf8",
    );
    const startUpThrows =
      document.split("## Start-up throws")[1]?.split("\n## ")[0] ?? "";
    expect(startUpThrows).toContain(message);
    const state = stateIn();
    expect(() =>
      kernel.changing({
        identity: "guide.change",
        route: ["change"],
        summary: "Change one thing.",
        input: {
          ...emptyInput,
          options: [
            {
              name: "--dry-run",
              aliases: [],
              summary: "Preview.",
              required: false,
              repeatable: false,
              value: null,
            },
          ],
        },
        capabilities: {},
        effectClass: "repository-local",
        effects: ["guide.write"],
        ifNoResult: state.descriptor.ifNoResult,
        heldLockCause: "DOMAIN_GUIDE_HELD",
        unresolvedCaseCause: "DOMAIN_GUIDE_UNRESOLVED",
        stations: [succeeded, ...refusals],
        run: () => Promise.reject(new Error("never runs")),
      }),
    ).toThrow(new Error(message));
  });

  test("ADR 0002: Confirmation names the built look-only option check, its test, and its fault record", () => {
    const adr = readFileSync(
      join(repository, "docs/adr/0002-look-only-work-is-an-inspect-route.md"),
      "utf8",
    );
    const confirmation = adr.split("## Confirmation")[1] ?? "";
    expect(confirmation).not.toContain("not built yet");
    expect(confirmation).not.toContain("Planned evidence");
    expect(confirmation).toContain("Built evidence:");
    expect(confirmation).toContain("validateChangingShape");
    expect(confirmation).toContain(
      "tests/kernel/declaration-admission.test.ts",
    );
    expect(confirmation).toContain("c9997d49-declarations");
    expect(
      existsSync(
        join(
          repository,
          "tests/planted-faults/fault-records/c9997d49-declarations.json",
        ),
      ),
    ).toBe(true);
  });

  test("stations.md: Start-up throws lists the cause-prefix refusal, Cause rows states the three cause-row rules, and contractFor enforces each", () => {
    const document = readFileSync(
      join(skillFolder, "references/stations.md"),
      "utf8",
    );
    const startUpThrows =
      document.split("## Start-up throws")[1]?.split("\n## ")[0] ?? "";
    const causePrefixTableMessage =
      "Cause code <code> does not agree with its row. Repair: start a success code with SUCCESS_ and any other code with its failure class in capitals, such as DOMAIN_.";
    expect(startUpThrows).toContain(causePrefixTableMessage);

    const causeRows = (
      document.split("## Cause rows")[1]?.split("\n## ")[0] ?? ""
    ).replaceAll(/\s+/g, " ");
    expect(causeRows).toContain(
      "Only a `transient` row may have `retryable: true`.",
    );
    expect(causeRows).toContain(
      'A `partially-completed` or `unknown` row uses `guidance: "handoff"`.',
    );
    expect(causeRows).toContain(
      "A malformed row throws `Invalid cause row.` at start-up.",
    );

    const domainFailedRow = {
      outcome: "failed",
      transactionState: "completed",
      failureClass: "domain",
      exitCode: 3,
      retryable: false,
      guidance: "handoff",
    } as const;
    expect(() =>
      kernel.contractFor({
        cli: "guide",
        commands: [],
        causes: {
          ...kernel.commonCauses,
          SUCCESS_BOOM: domainFailedRow,
        },
      }),
    ).toThrow(
      new Error(
        "Cause code SUCCESS_BOOM does not agree with its row. Repair: start a success code with SUCCESS_ and any other code with its failure class in capitals, such as DOMAIN_.",
      ),
    );

    const invalidRowMessage =
      "Invalid cause row. Repair: declare outcome, transactionState, failureClass, exitCode, retryable and guidance matching Command Contract 3; carriesData: true is allowed only on an unchanged domain refusal.";
    for (const badRow of [
      {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "domain",
        exitCode: 3,
        retryable: true,
        guidance: "next",
      },
      {
        outcome: "failed",
        transactionState: "partially-completed",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "next",
      },
      {
        outcome: "failed",
        transactionState: "unknown",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "next",
      },
    ]) {
      expect(() => {
        Reflect.apply(kernel.contractFor, undefined, [
          {
            cli: "guide",
            commands: [],
            causes: { ...kernel.commonCauses, DOMAIN_GUIDE_BAD: badRow },
          },
        ]);
      }).toThrow(new Error(invalidRowMessage));
    }
  });

  test("changing.md: a read-back that returns false or throws leaves a case pending lists, and the next change to that scope is refused as unresolved", async () => {
    for (const readBack of [
      false,
      () => Promise.reject(new Error("read failed")),
    ] as const) {
      const state = stateIn();
      const failing = kernel.runInProcess(
        kernel.contractFor({
          ...stateful(state),
          commands: [
            change(state, { readBack }),
            pending(undefined, undefined, state),
          ],
        }),
        { emergencyRecord: state.emergencyRecord },
      );
      expect(await failing(["change"])).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            causeCode: "DOMAIN_GUIDE_UNKNOWN",
            transactionState: "unknown",
            effects: { uncertain: ["guide.write"] },
          },
        },
      });
      expect(await failing(["pending"])).toMatchObject({
        kind: "envelope",
        envelope: {
          result: { data: { unfinished: [{ effects: ["guide.write"] }] } },
        },
      });
      expect(await failing(["change"])).toMatchObject({
        kind: "envelope",
        envelope: {
          message: "unresolved-case",
          result: {
            exitCode: 3,
            causeCode: "DOMAIN_GUIDE_UNRESOLVED",
            transactionState: "unchanged",
            effects: unchanged,
          },
        },
      });
    }
  });

  test("changing.md: a partially-completed proof requires a cause whose declared transaction state is partially-completed", async () => {
    const runPartial = (
      selectedCause: "DOMAIN_GUIDE_UNKNOWN" | "DOMAIN_GUIDE_PARTIAL",
    ) => {
      const state = stateIn();
      const partialCommand = kernel.changing({
        identity: "guide.change",
        route: ["change"],
        summary: "Change two things.",
        input: emptyInput,
        capabilities: {},
        effectClass: "repository-local",
        effects: ["guide.first", "guide.second"],
        ifNoResult: state.descriptor.ifNoResult,
        heldLockCause: "DOMAIN_GUIDE_HELD",
        unresolvedCaseCause: "DOMAIN_GUIDE_UNRESOLVED",
        stations: [succeeded, ...refusals],
        run: async (_input, context) => {
          const outcome = await state.transaction(
            context.state,
            {
              command: "guide.change",
              scope: { resources: [{ resource: "guide", key: "one" }] },
            },
            async (transaction) => {
              await transaction.record(
                "guide.first",
                () => Promise.resolve(),
                () => Promise.resolve(true),
              );
            },
          );
          if (outcome.kind !== "ran")
            return context.result(
              {
                commandIdentity: "guide.change",
                causeCode: "DOMAIN_GUIDE_UNRESOLVED",
              },
              { message: outcome.kind, data: null, effects: unchanged },
            );
          return context.result(
            { commandIdentity: "guide.change", causeCode: selectedCause },
            {
              message: "Partial.",
              data: null,
              transaction: outcome.proof,
            },
          );
        },
      });
      return kernel.runInProcess(
        kernel.contractFor({
          ...stateful(state),
          commands: [partialCommand, pending(undefined, undefined, state)],
        }),
        { emergencyRecord: state.emergencyRecord },
      )(["change"]);
    };
    expect(await runPartial("DOMAIN_GUIDE_UNKNOWN")).toMatchObject({
      kind: "envelope",
      exitCode: 1,
      envelope: {
        result: {
          causeCode: "INTERNAL_RESULT_PARTIAL",
          transactionState: "partially-completed",
          effects: { completed: ["guide.first"], remaining: ["guide.second"] },
        },
      },
    });
    expect(await runPartial("DOMAIN_GUIDE_PARTIAL")).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: {
        result: {
          outcome: "failed",
          causeCode: "DOMAIN_GUIDE_PARTIAL",
          transactionState: "partially-completed",
          effects: { completed: ["guide.first"], remaining: ["guide.second"] },
        },
      },
    });
  });

  test(
    "changing.md: a launch read back from terminationConfirmed ends failed and completed on a non-zero exit and leaves nothing pending, so the next change runs",
    async () => {
      const state = stateIn();
      const runWith = (opener: string) => {
        const launch = kernel.changing({
          identity: "guide.change",
          route: ["change"],
          summary: "Launch one program.",
          input: emptyInput,
          capabilities: { programs: true },
          effectClass: "external",
          effects: ["viewer.launch"],
          ifNoResult: state.descriptor.ifNoResult,
          heldLockCause: "DOMAIN_GUIDE_HELD",
          unresolvedCaseCause: "DOMAIN_GUIDE_UNRESOLVED",
          stations: [succeeded, ...refusals],
          run: async (_input, context) => {
            let exitCode: number | null = null;
            const outcome = await state.transaction(
              context.state,
              {
                command: "guide.change",
                scope: { resources: [{ resource: "guide", key: "one" }] },
              },
              async (transaction) => {
                const launched = await transaction.record(
                  "viewer.launch",
                  (recorded) =>
                    context.programs.domain(recorded).start({
                      executable: viewer,
                      args: [],
                      timeoutMilliseconds: 10_000,
                      outputLimitBytes: 4_096,
                      shutdownMilliseconds: 1_000,
                    }),
                  (result) => {
                    switch (result.kind) {
                      case "not-started":
                        return Promise.resolve(false);
                      case "ran": {
                        const details = programDetails(result);
                        return Promise.resolve(
                          !context.signal.aborted &&
                            result.exitCode !== null &&
                            result.terminationConfirmed &&
                            details !== undefined &&
                            !details.timedOut,
                        );
                      }
                      default: {
                        const unhandled: never = result;
                        return unhandled;
                      }
                    }
                  },
                );
                exitCode = launched.kind === "ran" ? launched.exitCode : null;
              },
            );
            if (outcome.kind !== "ran")
              return context.result(
                {
                  commandIdentity: "guide.change",
                  causeCode: "DOMAIN_GUIDE_UNRESOLVED",
                },
                { message: outcome.kind, data: null, effects: unchanged },
              );
            if (outcome.proof.transactionState !== "completed")
              return context.result(
                {
                  commandIdentity: "guide.change",
                  causeCode: "DOMAIN_GUIDE_UNKNOWN",
                },
                {
                  message: "Unconfirmed.",
                  data: null,
                  transaction: outcome.proof,
                },
              );
            return exitCode === 0
              ? context.result(
                  {
                    commandIdentity: "guide.change",
                    causeCode: "SUCCESS_COMPLETED",
                  },
                  {
                    message: "Launched.",
                    data: null,
                    transaction: outcome.proof,
                  },
                )
              : context.result(
                  {
                    commandIdentity: "guide.change",
                    causeCode: "DOMAIN_GUIDE_NOT_OPENED",
                  },
                  {
                    message: `Opener exited ${String(exitCode)}.`,
                    data: null,
                    transaction: outcome.proof,
                  },
                );
          },
        });
        const contract = kernel.contractFor({
          cli: "guide",
          causes,
          state: state.descriptor,
          installedAddons: ["state", "programs"],
          commands: [launch, pending(undefined, undefined, state)],
        });
        const viewer = contract.boundary.path(opener);
        return kernel.runInProcess(contract, {
          addons: { programs: programsAddon() },
          emergencyRecord: state.emergencyRecord,
        });
      };
      const failing = runWith("/usr/bin/false");
      expect(await failing(["change"])).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            outcome: "failed",
            causeCode: "DOMAIN_GUIDE_NOT_OPENED",
            transactionState: "completed",
            effects: { completed: ["viewer.launch"] },
            handoff: { owner: "human" },
          },
        },
      });
      expect(await failing(["pending"])).toMatchObject({
        kind: "envelope",
        envelope: { result: { data: { unfinished: [] } } },
      });
      expect(await runWith("/usr/bin/true")(["change"])).toMatchObject({
        kind: "envelope",
        exitCode: 0,
        envelope: {
          result: {
            causeCode: "SUCCESS_COMPLETED",
            transactionState: "completed",
          },
        },
      });
    },
    processWatchdog(2),
  );

  test("changing.md: a deadline before the transaction opens closes the state capability, answers DOMAIN_DEADLINE_UNCHANGED, and leaves nothing pending", async () => {
    const state = stateIn();
    let transactionError = "";
    const deadlineCommand = kernel.changing({
      identity: "guide.change",
      route: ["change"],
      summary: "Change one thing.",
      input: { ...emptyInput, deadlineSupported: true },
      capabilities: {},
      effectClass: "repository-local",
      effects: ["guide.write"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_GUIDE_HELD",
      unresolvedCaseCause: "DOMAIN_GUIDE_UNRESOLVED",
      stations: [succeeded, ...refusals],
      run: async (_input, context) => {
        await new Promise<void>((resolve) => {
          if (context.signal.aborted) {
            resolve();
            return;
          }
          context.signal.addEventListener("abort", () => resolve(), {
            once: true,
          });
        });
        try {
          await state.transaction(
            context.state,
            {
              command: "guide.change",
              scope: { resources: [{ resource: "guide", key: "one" }] },
            },
            async (transaction) => {
              await transaction.record(
                "guide.write",
                () => Promise.resolve(),
                () => Promise.resolve(true),
              );
            },
          );
        } catch (error) {
          transactionError =
            error instanceof Error ? error.message : String(error);
        }
        return context.result(
          {
            commandIdentity: "guide.change",
            causeCode: "DOMAIN_GUIDE_UNRESOLVED",
          },
          { message: "Stopped.", data: null, effects: unchanged },
        );
      },
    });
    const run = kernel.runInProcess(
      kernel.contractFor({
        ...stateful(state),
        commands: [deadlineCommand, pending(undefined, undefined, state)],
      }),
      { emergencyRecord: state.emergencyRecord },
    );
    const expired = await run(["change", "--deadline-ms", "25"]);
    expect(expired).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: {
        result: {
          outcome: "failed",
          causeCode: "DOMAIN_DEADLINE_UNCHANGED",
          transactionState: "unchanged",
        },
      },
    });
    expect(transactionError).toBe(
      "The state capability closed at the deadline.",
    );
    expect(await run(["pending"])).toMatchObject({
      kind: "envelope",
      envelope: { result: { data: { unfinished: [] } } },
    });
  });

  test("changing.md: a deadline before handler entry answers DOMAIN_DEADLINE_BEFORE_START and leaves nothing pending", async () => {
    const state = stateIn();
    let entered = 0;
    const deadlineCommand = kernel.changing({
      identity: "guide.change",
      route: ["change"],
      summary: "Change one thing.",
      input: { ...emptyInput, deadlineSupported: true },
      capabilities: {},
      effectClass: "repository-local",
      effects: ["guide.write"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_GUIDE_HELD",
      unresolvedCaseCause: "DOMAIN_GUIDE_UNRESOLVED",
      stations: [succeeded, ...refusals],
      run: (_input, context) => {
        entered += 1;
        return Promise.resolve(
          context.result(
            {
              commandIdentity: "guide.change",
              causeCode: "DOMAIN_GUIDE_UNRESOLVED",
            },
            { message: "Entered.", data: null, effects: unchanged },
          ),
        );
      },
    });
    const contract = kernel.contractFor({
      ...stateful(state),
      commands: [deadlineCommand, pending(undefined, undefined, state)],
    });
    let ticks = 0;
    const recorder = recordingHost();
    const expired = await runInProcessOn(
      contract,
      { emergencyRecord: state.emergencyRecord },
      () => ({
        ...recorder.host,
        now: () => (ticks++ === 0 ? 0 : 1_000),
      }),
    )(["change", "--deadline-ms", "10"]);
    expect(entered).toBe(0);
    expect(expired).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: {
        result: {
          outcome: "refused",
          causeCode: "DOMAIN_DEADLINE_BEFORE_START",
          transactionState: "unchanged",
        },
      },
    });
    expect(
      await kernel.runInProcess(contract, {
        emergencyRecord: state.emergencyRecord,
      })(["pending"]),
    ).toMatchObject({
      kind: "envelope",
      envelope: { result: { data: { unfinished: [] } } },
    });
  });

  test("changing.md: state.close needs stoppedOwnerProof available, as on Darwin 25 and 27, and an observer that reports the effect present", async () => {
    let observation: "unobservable" | "present" = "unobservable";
    const state = stateAddon({
      root: join(ownedFolder("kernel-author-guide-state-"), "state"),
      report: "guide.pending",
      observers: { "guide.write": () => Promise.resolve(observation) },
    });
    const contract = kernel.contractFor({
      ...stateful(state),
      commands: [
        change(state, { readBack: false }),
        pending(undefined, undefined, state),
      ],
    });
    const run = kernel.runInProcess(contract, {
      emergencyRecord: state.emergencyRecord,
    });
    expect(await run(["change"])).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: { result: { causeCode: "DOMAIN_GUIDE_UNKNOWN" } },
    });
    const listed = state.report();
    expect(listed.ok).toBe(true);
    const operationId = listed.ok
      ? (listed.unfinished[0]?.operationId ?? "")
      : "";
    const history = await state.history(operationId);
    expect(history.ok).toBe(true);
    const revision = history.ok ? history.history.journal.revision : "";
    const capabilities = state.capabilities();
    const closeResults: unknown[] = [];
    const closer = kernel.changing({
      identity: "guide.close",
      route: ["close"],
      summary: "Close a case.",
      input: emptyInput,
      capabilities: {},
      effectClass: "repository-local",
      effects: ["guide.close"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_GUIDE_HELD",
      unresolvedCaseCause: "DOMAIN_GUIDE_UNRESOLVED",
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "guide.close",
          causeCode: "SUCCESS_COMPLETED",
          trigger: "Closed.",
          repairAction: null,
          guidance: { next: { kind: "done" } },
          independentObservable: "guide.close:done",
        }),
        kernel.station(causes, {
          ...refusalWords,
          commandIdentity: "guide.close",
          causeCode: "DOMAIN_GUIDE_HELD",
          independentObservable: "guide.close:held",
        }),
        kernel.station(causes, {
          ...refusalWords,
          commandIdentity: "guide.close",
          causeCode: "DOMAIN_GUIDE_UNRESOLVED",
          independentObservable: "guide.close:unresolved",
        }),
      ],
      run: async (_input, context) => {
        const closed = await state.close(context.state, {
          command: "guide.close",
          effect: "guide.close",
          operationId,
          closureId: "close-1",
          disposition: "completed",
          revision,
          reason: "Check close availability.",
        });
        closeResults.push(closed);
        return context.result(
          {
            commandIdentity: "guide.close",
            causeCode: "DOMAIN_GUIDE_UNRESOLVED",
          },
          { message: "Checked.", data: null, effects: unchanged },
        );
      },
    });
    const runClose = kernel.runInProcess(
      kernel.contractFor({
        ...stateful(state),
        commands: [closer, pending(undefined, undefined, state)],
      }),
      { emergencyRecord: state.emergencyRecord },
    );
    await runClose(["close"]);
    observation = "present";
    await runClose(["close"]);
    if (process.platform === "darwin")
      expect(capabilities.stoppedOwnerProof).toBe(
        ["25", "27"].includes(release().split(".")[0] ?? "")
          ? "available"
          : "unavailable",
      );
    const unqualified = {
      kind: "unavailable",
      reason: "stopped-owner-proof-unqualified",
    };
    expect(closeResults).toMatchObject(
      capabilities.stoppedOwnerProof === "available"
        ? [{ kind: "evidence-insufficient" }, { kind: "closed" }]
        : [unqualified, unqualified],
    );
  });

  const stopScript = (root: string) =>
    [
      `import * as kernel from ${JSON.stringify(join(repository, "kernel/src/kernel/index.ts"))};`,
      `import { stateAddon } from ${JSON.stringify(join(repository, "kernel/src/addons/state/index.ts"))};`,
      `const state = stateAddon({ root: ${JSON.stringify(root)}, report: "guide.pending" });`,
      'const look = { owner: "human", reason: "Look.", inspect: [{ kind: "command", command: "guide.pending", args: [] }] };',
      'const row = { outcome: "refused", transactionState: "unchanged", failureClass: "domain", exitCode: 3, retryable: false, guidance: "handoff" };',
      "const causes = { ...kernel.commonCauses, DOMAIN_GUIDE_HELD: row, DOMAIN_GUIDE_UNRESOLVED: row };",
      'const words = { retryDelayPolicy: { kind: "none" }, reachability: "required", unreachableRationale: null };',
      "const input = { arguments: [], options: [], constraints: [], deadlineSupported: false, additionalArguments: false, additionalOptions: false };",
      'const station = (causeCode, guidance) => kernel.station(causes, { ...words, commandIdentity: "guide.change", causeCode, trigger: causeCode, repairAction: guidance.next ? null : "Ask.", guidance, independentObservable: causeCode });',
      'const change = kernel.changing({ identity: "guide.change", route: ["change"], summary: "Change.", input, capabilities: {}, effectClass: "repository-local", effects: ["guide.write"], ifNoResult: state.descriptor.ifNoResult, heldLockCause: "DOMAIN_GUIDE_HELD", unresolvedCaseCause: "DOMAIN_GUIDE_UNRESOLVED",',
      '  stations: [station("SUCCESS_COMPLETED", { next: { kind: "done" } }), station("DOMAIN_GUIDE_HELD", { handoff: look }), station("DOMAIN_GUIDE_UNRESOLVED", { handoff: look })],',
      "  run: async (_input, context) => {",
      '    if (process.env.GUIDE_READY) { await Bun.write(process.env.GUIDE_READY, "ready\\n"); await new Promise(() => setInterval(() => undefined, 1000)); }',
      '    const outcome = await state.transaction(context.state, { command: "guide.change", scope: { resources: [{ resource: "guide", key: "one" }] } }, (t) => t.record("guide.write", () => Promise.resolve(), () => Promise.resolve(true)).then(() => undefined));',
      '    return context.result({ commandIdentity: "guide.change", causeCode: "SUCCESS_COMPLETED" }, { message: "Changed.", data: null, transaction: outcome.proof });',
      "  } });",
      'const pending = kernel.command({ identity: "guide.pending", route: ["pending"], summary: "Pending.", input, capabilities: {}, stations: [kernel.station(causes, { ...words, commandIdentity: "guide.pending", causeCode: "SUCCESS_UNCHANGED", trigger: "Read.", repairAction: null, guidance: { next: { kind: "instruction", text: "Look." } }, independentObservable: "read" })], run: (_input, context) => context.result({ commandIdentity: "guide.pending", causeCode: "SUCCESS_UNCHANGED" }, { message: "Read.", data: null, effects: { completed: [], remaining: [], uncertain: [], inventoryComplete: true } }) });',
      'await kernel.runProcess(kernel.contractFor({ cli: "guide", commands: [change, pending], causes, state: state.descriptor, installedAddons: ["state"] }), { emergencyRecord: state.emergencyRecord })(process.argv.slice(2));',
      "",
    ].join("\n");

  test(
    "changing.md: a stop before the transaction leaves nothing pending, and exits 143 for SIGTERM or 130 for Ctrl-C with nothing printed",
    async () => {
      const folder = ownedFolder("kernel-author-guide-stop-");
      const root = join(folder, "state");
      const script = join(folder, "guide.ts");
      write(folder, "guide.ts", stopScript(root));
      const env = Object.fromEntries(
        Object.entries(process.env).filter(([name]) => name !== "GUIDE_READY"),
      );
      const first = await spawnBounded(
        [process.execPath, script, "change", "--json"],
        { cwd: folder, env },
      );
      expect(first.exit).toBe(0);
      const stopped = [];
      for (const signal of ["SIGTERM", "SIGINT"] as const) {
        const ready = join(folder, `${signal}.ready`);
        const run = await spawnBounded(
          [process.execPath, script, "change", "--json"],
          {
            cwd: folder,
            env: { ...env, GUIDE_READY: ready },
            signalAt: { ledger: ready, line: "ready", signal },
          },
        );
        stopped.push({
          signal,
          ready: existsSync(ready),
          exit: run.exit,
          stdout: run.stdout,
          stderr: run.stderr,
        });
      }
      expect(stopped).toEqual([
        { signal: "SIGTERM", ready: true, exit: 143, stdout: "", stderr: "" },
        { signal: "SIGINT", ready: true, exit: 130, stdout: "", stderr: "" },
      ]);
      const report = stateAddon({ root, report: "guide.pending" }).report();
      expect(report).toEqual({ ok: true, unfinished: [] });
    },
    processWatchdog(3),
  );

  test(
    "changing.md: a stop inside the transaction during launch exits 143 with nothing printed, stops the launched program, leaves a case pending lists, and refuses the next change to that scope",
    async () => {
      const tree = await exampleTree();
      const home = ownedFolder("kernel-author-guide-mid-launch-stop-");
      const ledger = join(home, "ledger");
      const opener = join(home, "wait-opener.sh");
      await writeFile(
        opener,
        [
          "#!/bin/sh",
          'printf "pid %s\\nready\\n" "$$" > "$MOONS_LEDGER"',
          "sleep 60 &",
          "pid=$!",
          'wait "$pid"',
          "",
        ].join("\n"),
      );
      await chmod(opener, 0o755);
      let openerPid: number | undefined;
      try {
        const stopped = await spawnBounded(
          [process.execPath, "src/cli.ts", "visit", "venus", "--json"],
          {
            cwd: tree,
            env: {
              ...process.env,
              MOONS_HOME: home,
              MOONS_OPENER: opener,
              MOONS_LEDGER: ledger,
            },
            signalAt: { ledger, line: "ready", signal: "SIGTERM" },
          },
        );
        expect({
          exit: stopped.exit,
          stdout: stopped.stdout,
          stderr: stopped.stderr,
        }).toEqual({ exit: 143, stdout: "", stderr: "" });
        const pidLine = readFileSync(ledger, "utf8")
          .split("\n")
          .find((line) => line.startsWith("pid "));
        openerPid = pidLine ? Number(pidLine.slice(4)) : undefined;
        expect(Number.isSafeInteger(openerPid) && (openerPid ?? 0) > 0).toBe(
          true,
        );
        expect(await goneWithin(openerPid ?? -1, 2_000)).toBe(true);
        const checkEnv = {
          ...process.env,
          MOONS_HOME: home,
          MOONS_OPENER: "/usr/bin/true",
        };
        const listed = await spawnBounded(
          [process.execPath, "src/cli.ts", "pending", "--json"],
          { cwd: tree, env: checkEnv },
        );
        expect(listed.exit).toBe(0);
        expect(
          Reflect.get(Object(JSON.parse(listed.stdout)), "result"),
        ).toMatchObject({
          causeCode: "SUCCESS_UNCHANGED",
          data: {
            unfinished: [
              { planet: "venus", effects: ["planet.record", "viewer.launch"] },
            ],
          },
        });
        const blocked = await spawnBounded(
          [process.execPath, "src/cli.ts", "visit", "venus", "--json"],
          { cwd: tree, env: checkEnv },
        );
        expect(blocked.exit).toBe(3);
        expect(
          Reflect.get(Object(JSON.parse(blocked.stdout)), "result"),
        ).toMatchObject({
          outcome: "refused",
          causeCode: "DOMAIN_MOONS_VISIT_UNRESOLVED",
          transactionState: "unchanged",
        });
      } finally {
        if (openerPid !== undefined && openerPid > 0)
          signalGroupIfPresent(openerPid, "SIGKILL");
      }
    },
    processWatchdog(3),
  );

  test("changing.md: supersedeUnresolved closes an earlier unresolved case of the same command on the next run with outcome-unknown", async () => {
    const root = join(ownedFolder("kernel-author-guide-supersede-"), "state");
    const state = stateAddon({ root, report: "ag.pending" });
    const causes = {
      ...kernel.commonCauses,
      DOMAIN_AG_HELD: refusedHandoff,
      DOMAIN_AG_UNRESOLVED: refusedHandoff,
      DOMAIN_AG_UNKNOWN: {
        ...refusedHandoff,
        outcome: "failed",
        transactionState: "unknown",
      },
    } as const;
    const pendingStep = {
      kind: "command",
      command: "ag.pending",
      args: [],
    } as const;
    const handoff = {
      handoff: {
        owner: "human",
        reason: "Check pending.",
        inspect: [pendingStep],
      },
    } as const;
    let confirm = false;
    const pending = kernel.command({
      identity: "ag.pending",
      route: ["pending"],
      summary: "List unfinished runs.",
      input: emptyInput,
      capabilities: {},
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "ag.pending",
          causeCode: "SUCCESS_UNCHANGED",
          trigger: "Read.",
          repairAction: null,
          guidance: {
            next: { kind: "instruction", text: "Inspect unfinished cases." },
          },
          independentObservable: "ag.pending:read",
        }),
      ],
      run: (_input, context) =>
        context.result(
          { commandIdentity: "ag.pending", causeCode: "SUCCESS_UNCHANGED" },
          { message: "Read.", data: null, effects: unchanged },
        ),
    });
    const open = kernel.changing({
      identity: "ag.open",
      route: ["open"],
      summary: "Open a planet page.",
      input: emptyInput,
      capabilities: {},
      effectClass: "repository-local",
      effects: ["page.open"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_AG_HELD",
      unresolvedCaseCause: "DOMAIN_AG_UNRESOLVED",
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "ag.open",
          causeCode: "SUCCESS_COMPLETED",
          trigger: "Opened.",
          repairAction: null,
          guidance: { next: { kind: "done" } },
          independentObservable: "ag.open:done",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "ag.open",
          causeCode: "DOMAIN_AG_HELD",
          trigger: "Held.",
          repairAction: "Wait.",
          guidance: handoff,
          independentObservable: "ag.open:held",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "ag.open",
          causeCode: "DOMAIN_AG_UNRESOLVED",
          trigger: "Unresolved.",
          repairAction: "Inspect pending.",
          guidance: handoff,
          independentObservable: "ag.open:unresolved",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "ag.open",
          causeCode: "DOMAIN_AG_UNKNOWN",
          trigger: "Unknown.",
          repairAction: "Inspect pending.",
          guidance: handoff,
          independentObservable: "ag.open:unknown",
        }),
      ],
      run: async (_input, context) => {
        const outcome = await state.transaction(
          context.state,
          {
            command: "ag.open",
            scope: { resources: [{ resource: "planet", key: "earth" }] },
            supersedeUnresolved: true,
          },
          async (transaction) => {
            await transaction.record(
              "page.open",
              () => Promise.resolve(),
              () => Promise.resolve(confirm),
            );
          },
        );
        if (outcome.kind !== "ran")
          return context.result(
            { commandIdentity: "ag.open", causeCode: "DOMAIN_AG_UNRESOLVED" },
            { message: outcome.kind, data: null, effects: unchanged },
          );
        if (outcome.proof.transactionState === "completed")
          return context.result(
            { commandIdentity: "ag.open", causeCode: "SUCCESS_COMPLETED" },
            {
              message: outcome.proof.transactionState,
              data: { operationId: outcome.operationId },
              transaction: outcome.proof,
            },
          );
        return context.result(
          { commandIdentity: "ag.open", causeCode: "DOMAIN_AG_UNKNOWN" },
          {
            message: outcome.proof.transactionState,
            data: null,
            transaction: outcome.proof,
          },
        );
      },
    });
    const contract = kernel.contractFor({
      cli: "ag",
      commands: [pending, open],
      causes,
      state: state.descriptor,
      installedAddons: ["state"],
    });
    const run = kernel.runInProcess(contract, {
      emergencyRecord: state.emergencyRecord,
    });
    const first = await run(["open"]);
    expect(first).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: { result: { causeCode: "DOMAIN_AG_UNKNOWN" } },
    });
    const listed = state.report();
    expect(listed.ok).toBe(true);
    const oldId = listed.ok ? listed.unfinished[0]?.operationId : undefined;
    expect(oldId).toBeDefined();
    confirm = true;
    const second = await run(["open"]);
    expect(second).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          causeCode: "SUCCESS_COMPLETED",
          ...(oldId === undefined ? {} : { superseded: [oldId] }),
        },
      },
    });
    expect(state.report()).toEqual({ ok: true, unfinished: [] });
    if (oldId !== undefined)
      expect(await state.history(oldId)).toMatchObject({
        ok: true,
        history: {
          status: "closed",
          closure: {
            disposition: "outcome-unknown",
            qualification: supersededQualification,
          },
        },
      });
  });

  test("changing.md: declaration.revisions is recorded in history and returning before recording leaves transactionState unchanged", async () => {
    const root = join(ownedFolder("kernel-author-guide-revisions-"), "state");
    const state = stateAddon({ root, report: "rev.report" });
    const causes = {
      ...kernel.commonCauses,
      DOMAIN_REV_HELD: refusedHandoff,
      DOMAIN_REV_UNRESOLVED: refusedHandoff,
      DOMAIN_REV_STALE: {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "next",
      },
      DOMAIN_REV_UNKNOWN: {
        ...refusedHandoff,
        outcome: "failed",
        transactionState: "unknown",
      },
    } as const;
    const handoff = {
      handoff: {
        owner: "human",
        reason: "Check report.",
        inspect: [{ kind: "command", command: "rev.report", args: [] }],
      },
    } as const;
    const report = kernel.command({
      identity: "rev.report",
      route: ["report"],
      summary: "List unfinished runs.",
      input: emptyInput,
      capabilities: {},
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "rev.report",
          causeCode: "SUCCESS_UNCHANGED",
          trigger: "Read.",
          repairAction: null,
          guidance: {
            next: { kind: "instruction", text: "Inspect unfinished cases." },
          },
          independentObservable: "rev.report:read",
        }),
      ],
      run: (_input, context) =>
        context.result(
          { commandIdentity: "rev.report", causeCode: "SUCCESS_UNCHANGED" },
          { message: "Read.", data: null, effects: unchanged },
        ),
    });
    let moved = false;
    const update = kernel.changing({
      identity: "rev.update",
      route: ["update"],
      summary: "Update a document.",
      input: emptyInput,
      capabilities: {},
      effectClass: "repository-local",
      effects: ["doc.write"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_REV_HELD",
      unresolvedCaseCause: "DOMAIN_REV_UNRESOLVED",
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "rev.update",
          causeCode: "SUCCESS_COMPLETED",
          trigger: "Updated.",
          repairAction: null,
          guidance: { next: { kind: "done" } },
          independentObservable: "rev.update:done",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "rev.update",
          causeCode: "DOMAIN_REV_HELD",
          trigger: "Held.",
          repairAction: "Wait.",
          guidance: handoff,
          independentObservable: "rev.update:held",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "rev.update",
          causeCode: "DOMAIN_REV_UNRESOLVED",
          trigger: "Unresolved.",
          repairAction: "Inspect report.",
          guidance: handoff,
          independentObservable: "rev.update:unresolved",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "rev.update",
          causeCode: "DOMAIN_REV_STALE",
          trigger: "Moved.",
          repairAction: "Re-read and retry.",
          guidance: {
            next: { kind: "instruction", text: "Re-read and retry." },
          },
          independentObservable: "rev.update:stale",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "rev.update",
          causeCode: "DOMAIN_REV_UNKNOWN",
          trigger: "Unknown.",
          repairAction: "Inspect report.",
          guidance: handoff,
          independentObservable: "rev.update:unknown",
        }),
      ],
      run: async (_input, context) => {
        const outcome = await state.transaction(
          context.state,
          {
            command: "rev.update",
            scope: { resources: [{ resource: "doc", key: "alpha" }] },
            revisions: { "doc:alpha": "v1" },
          },
          async (transaction) => {
            if (moved) return;
            await transaction.record(
              "doc.write",
              () => Promise.resolve(),
              () => Promise.resolve(true),
            );
          },
        );
        if (outcome.kind !== "ran")
          return context.result(
            {
              commandIdentity: "rev.update",
              causeCode: "DOMAIN_REV_UNRESOLVED",
            },
            { message: outcome.kind, data: null, effects: unchanged },
          );
        if (outcome.proof.transactionState === "unchanged")
          return context.result(
            { commandIdentity: "rev.update", causeCode: "DOMAIN_REV_STALE" },
            { message: "Moved.", data: null, effects: unchanged },
          );
        if (outcome.proof.transactionState === "completed")
          return context.result(
            { commandIdentity: "rev.update", causeCode: "SUCCESS_COMPLETED" },
            {
              message: "Updated.",
              data: { operationId: outcome.operationId },
              transaction: outcome.proof,
            },
          );
        return context.result(
          { commandIdentity: "rev.update", causeCode: "DOMAIN_REV_UNKNOWN" },
          { message: "Unknown.", data: null, transaction: outcome.proof },
        );
      },
    });
    const contract = kernel.contractFor({
      cli: "rev",
      commands: [report, update],
      causes,
      state: state.descriptor,
      installedAddons: ["state"],
    });
    const run = kernel.runInProcess(contract, {
      emergencyRecord: state.emergencyRecord,
    });
    const first = await run(["update"]);
    expect(first).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: { result: { causeCode: "SUCCESS_COMPLETED" } },
    });
    const firstData: unknown =
      first.kind === "envelope" ? first.envelope.result.data : null;
    const opId: unknown =
      typeof firstData === "object" &&
      firstData !== null &&
      Object.hasOwn(firstData, "operationId")
        ? Reflect.get(firstData, "operationId")
        : undefined;
    expect(typeof opId).toBe("string");
    if (typeof opId === "string")
      expect(await state.history(opId)).toMatchObject({
        ok: true,
        history: { revisions: { "doc:alpha": "v1" } },
      });
    moved = true;
    expect(await run(["update"])).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: {
        result: {
          outcome: "refused",
          causeCode: "DOMAIN_REV_STALE",
          transactionState: "unchanged",
        },
      },
    });
    expect(state.report()).toEqual({ ok: true, unfinished: [] });
  });

  test("changing.md: state.history() returns declared key or path and facts, and example pending reads key directly", async () => {
    const changing = readFileSync(
      join(skillFolder, "references/changing.md"),
      "utf8",
    );
    const reportSection =
      changing.split("## The report command")[1]?.split("\n## ")[0] ?? "";
    expect(reportSection).toContain(
      "read each scope resource's declared\n  `key` or `path` directly (not from `keys`)",
    );
    expect(reportSection).toContain(
      "A host that prints history now prints absolute paths.",
    );
    const transactionSection =
      changing.split("## The transaction")[1]?.split("\n## ")[0] ?? "";
    expect(transactionSection).toContain(
      "`facts` is kept with the case and returned by `state.history(operationId)`\n  as `history.facts` (`null` when undeclared).",
    );
    const example = readFileSync(
      join(skillFolder, "references/example.md"),
      "utf8",
    );
    expect(example).toContain("?.key ?? null");
    expect(example).not.toContain('startsWith("key:")');

    const folder = ownedFolder("kernel-author-guide-history-fields-");
    const root = join(folder, "state");
    const target = join(folder, "target");
    await mkdir(target, { recursive: true });
    const state = stateAddon({ root, report: "hist.report" });
    const causes = {
      ...kernel.commonCauses,
      DOMAIN_HIST_HELD: refusedHandoff,
      DOMAIN_HIST_UNRESOLVED: refusedHandoff,
    } as const;
    const handoff = {
      handoff: {
        owner: "human",
        reason: "Check report.",
        inspect: [{ kind: "command", command: "hist.report", args: [] }],
      },
    } as const;
    const report = kernel.command({
      identity: "hist.report",
      route: ["report"],
      summary: "List unfinished runs.",
      input: emptyInput,
      capabilities: {},
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "hist.report",
          causeCode: "SUCCESS_UNCHANGED",
          trigger: "Read.",
          repairAction: null,
          guidance: {
            next: { kind: "instruction", text: "Inspect unfinished cases." },
          },
          independentObservable: "hist.report:read",
        }),
      ],
      run: (_input, context) =>
        context.result(
          { commandIdentity: "hist.report", causeCode: "SUCCESS_UNCHANGED" },
          { message: "Read.", data: null, effects: unchanged },
        ),
    });
    let withFactsId = "";
    let withoutFactsId = "";
    let includeFacts = true;
    const update = kernel.changing({
      identity: "hist.update",
      route: ["update"],
      summary: "Update a target.",
      input: emptyInput,
      capabilities: {},
      effectClass: "repository-local",
      effects: ["target.write"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_HIST_HELD",
      unresolvedCaseCause: "DOMAIN_HIST_UNRESOLVED",
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "hist.update",
          causeCode: "SUCCESS_COMPLETED",
          trigger: "Done.",
          repairAction: null,
          guidance: { next: { kind: "done" } },
          independentObservable: "hist.update:done",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "hist.update",
          causeCode: "DOMAIN_HIST_HELD",
          trigger: "Held.",
          repairAction: "Wait.",
          guidance: handoff,
          independentObservable: "hist.update:held",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "hist.update",
          causeCode: "DOMAIN_HIST_UNRESOLVED",
          trigger: "Unresolved.",
          repairAction: "Inspect.",
          guidance: handoff,
          independentObservable: "hist.update:unresolved",
        }),
      ],
      run: async (_input, context) => {
        const outcome = await state.transaction(
          context.state,
          {
            command: "hist.update",
            scope: {
              resources: [
                { resource: "folder", path: target },
                { resource: "planet", key: "earth" },
              ],
            },
            ...(includeFacts ? { facts: { planet: "earth" } } : {}),
          },
          async (transaction, published) => {
            if (includeFacts) withFactsId = published.operationId;
            else withoutFactsId = published.operationId;
            await transaction.record(
              "target.write",
              () => Promise.resolve(),
              () => Promise.resolve(true),
            );
          },
        );
        if (outcome.kind !== "ran") throw new Error(outcome.kind);
        return context.result(
          { commandIdentity: "hist.update", causeCode: "SUCCESS_COMPLETED" },
          { message: "Done.", data: null, transaction: outcome.proof },
        );
      },
    });
    const contract = kernel.contractFor({
      cli: "hist",
      commands: [report, update],
      causes,
      state: state.descriptor,
      installedAddons: ["state"],
    });
    const run = (argv: readonly string[]) =>
      kernel.runInProcess(contract, {
        emergencyRecord: state.emergencyRecord,
      })(argv);
    expect(await run(["update"])).toMatchObject({ exitCode: 0 });
    includeFacts = false;
    expect(await run(["update"])).toMatchObject({ exitCode: 0 });
    expect(await state.history(withFactsId)).toMatchObject({
      ok: true,
      history: {
        scope: {
          resources: [
            { resource: "folder", path: target },
            { resource: "planet", key: "earth" },
          ],
        },
        facts: { planet: "earth" },
      },
    });
    expect(await state.history(withoutFactsId)).toMatchObject({
      ok: true,
      history: { facts: null },
    });
  });

  test("testing.md: a fast local write whose operation throws inside transaction.record leaves transactionState unknown and an unresolved case, and another scope succeeds only in a writable parent folder", async () => {
    const folder = ownedFolder("kernel-author-guide-fast-local-");
    const blockedDir = join(folder, "blocked");
    const openDir = join(folder, "open");
    await mkdir(blockedDir);
    await mkdir(openDir);
    const blockedFile = join(blockedDir, "table.json");
    const blockedSibling = join(blockedDir, "other.json");
    const openFile = join(openDir, "table.json");
    await writeFile(blockedFile, '{"v":1}');
    await writeFile(blockedSibling, '{"v":1}');
    await writeFile(openFile, '{"v":1}');
    const state = stateAddon({
      root: join(folder, "state"),
      report: "fl.report",
    });
    const causes = {
      ...kernel.commonCauses,
      DOMAIN_FL_HELD: refusedHandoff,
      DOMAIN_FL_UNRESOLVED: refusedHandoff,
      DOMAIN_FL_UNKNOWN: {
        ...refusedHandoff,
        outcome: "failed",
        transactionState: "unknown",
      },
    } as const;
    const handoff = {
      handoff: {
        owner: "human",
        reason: "Inspect report.",
        inspect: [{ kind: "command", command: "fl.report", args: [] }],
      },
    } as const;
    const report = kernel.command({
      identity: "fl.report",
      route: ["report"],
      summary: "List unfinished runs.",
      input: emptyInput,
      capabilities: {},
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "fl.report",
          causeCode: "SUCCESS_UNCHANGED",
          trigger: "Read.",
          repairAction: null,
          guidance: {
            next: { kind: "instruction", text: "Inspect unfinished cases." },
          },
          independentObservable: "fl.report:read",
        }),
      ],
      run: (_input, context) =>
        context.result(
          { commandIdentity: "fl.report", causeCode: "SUCCESS_UNCHANGED" },
          { message: "Read.", data: null, effects: unchanged },
        ),
    });
    const writeTable = kernel.changing({
      identity: "fl.write",
      route: ["write"],
      summary: "Update a table.",
      input: {
        ...emptyInput,
        arguments: [
          {
            name: "target",
            summary: "Target file.",
            required: true,
            value: {
              kind: "string",
              minLength: 1,
              maxLength: 512,
              choices: null,
              pattern: null,
            },
          },
        ],
      },
      capabilities: {},
      effectClass: "repository-local",
      effects: ["table.write"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_FL_HELD",
      unresolvedCaseCause: "DOMAIN_FL_UNRESOLVED",
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "fl.write",
          causeCode: "SUCCESS_COMPLETED",
          trigger: "Written.",
          repairAction: null,
          guidance: { next: { kind: "done" } },
          independentObservable: "fl.write:done",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "fl.write",
          causeCode: "DOMAIN_FL_HELD",
          trigger: "Held.",
          repairAction: "Wait.",
          guidance: handoff,
          independentObservable: "fl.write:held",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "fl.write",
          causeCode: "DOMAIN_FL_UNRESOLVED",
          trigger: "Unresolved.",
          repairAction: "Inspect report.",
          guidance: handoff,
          independentObservable: "fl.write:unresolved",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "fl.write",
          causeCode: "DOMAIN_FL_UNKNOWN",
          trigger: "Unknown.",
          repairAction: "Inspect report.",
          guidance: handoff,
          independentObservable: "fl.write:unknown",
        }),
      ],
      run: async (input, context) => {
        const target = input.target;
        const before = await readFile(target, "utf8");
        const next = `${before}\n`;
        const outcome = await state.transaction(
          context.state,
          {
            command: "fl.write",
            scope: { resources: [{ resource: "table", key: target }] },
          },
          async (transaction) => {
            await transaction.record(
              "table.write",
              async () => {
                const temp = join(dirname(target), `.${basename(target)}.tmp`);
                await writeFile(temp, next);
                await rename(temp, target);
              },
              async () => (await readFile(target, "utf8")) === next,
            );
          },
        );
        if (outcome.kind !== "ran")
          return context.result(
            {
              commandIdentity: "fl.write",
              causeCode:
                outcome.kind === "held-lock"
                  ? "DOMAIN_FL_HELD"
                  : "DOMAIN_FL_UNRESOLVED",
            },
            { message: outcome.kind, data: null, effects: unchanged },
          );
        if (outcome.proof.transactionState === "completed")
          return context.result(
            { commandIdentity: "fl.write", causeCode: "SUCCESS_COMPLETED" },
            { message: "Written.", data: null, transaction: outcome.proof },
          );
        return context.result(
          { commandIdentity: "fl.write", causeCode: "DOMAIN_FL_UNKNOWN" },
          { message: "Unconfirmed.", data: null, transaction: outcome.proof },
        );
      },
    });
    const contract = kernel.contractFor({
      cli: "fl",
      commands: [report, writeTable],
      causes,
      state: state.descriptor,
      installedAddons: ["state"],
    });
    const run = kernel.runInProcess(contract, {
      emergencyRecord: state.emergencyRecord,
    });
    await chmod(blockedDir, 0o555);
    try {
      expect(await run(["write", blockedFile])).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            outcome: "failed",
            causeCode: "DOMAIN_FL_UNKNOWN",
            transactionState: "unknown",
            effects: {
              completed: [],
              remaining: [],
              uncertain: ["table.write"],
            },
          },
        },
      });
      expect(await run(["write", blockedFile])).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            outcome: "refused",
            causeCode: "DOMAIN_FL_UNRESOLVED",
            transactionState: "unchanged",
          },
        },
      });
      expect(state.report()).toMatchObject({
        ok: true,
        unfinished: [{ commandIdentity: "fl.write", effects: ["table.write"] }],
      });
      expect(await run(["write", openFile])).toMatchObject({
        kind: "envelope",
        exitCode: 0,
        envelope: { result: { causeCode: "SUCCESS_COMPLETED" } },
      });
      expect(await run(["write", blockedSibling])).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: {
          result: {
            outcome: "failed",
            causeCode: "DOMAIN_FL_UNKNOWN",
            transactionState: "unknown",
          },
        },
      });
    } finally {
      await chmod(blockedDir, 0o755);
    }
  });

  test(
    "source-layout.md: contractFor mounts factory commands with a literal report identity and merged cause tables, refuses used conflicting causes and foreign state descriptors, and silently overwrites unused causes",
    async () => {
      const packageCauses = {
        DOMAIN_PKG_BAD: {
          outcome: "refused",
          transactionState: "unchanged",
          failureClass: "domain",
          exitCode: 3,
          retryable: false,
          guidance: "next",
        },
        DOMAIN_PKG_UNUSED: {
          outcome: "refused",
          transactionState: "unchanged",
          failureClass: "domain",
          exitCode: 3,
          retryable: false,
          guidance: "next",
        },
      } as const;
      const sharedCheckFor = <const Cli extends string>(cli: Cli) =>
        kernel.command({
          identity: `${cli}.shared-check`,
          route: ["shared", "check"],
          summary: "Check shared item.",
          input: emptyInput,
          capabilities: {},
          stations: [
            kernel.station(packageCauses, {
              ...stationWords,
              commandIdentity: `${cli}.shared-check`,
              causeCode: "DOMAIN_PKG_BAD",
              trigger: "Bad.",
              repairAction: "Fix.",
              guidance: { next: { kind: "instruction", text: "Fix." } },
              independentObservable: `${cli}.shared-check:bad`,
            }),
          ],
          run: (_input, context) =>
            context.result(
              {
                commandIdentity: `${cli}.shared-check`,
                causeCode: "DOMAIN_PKG_BAD",
              },
              { message: "Bad.", data: null, effects: unchanged },
            ),
        });
      const mergedCauses = {
        ...kernel.commonCauses,
        ...packageCauses,
        DOMAIN_HOST_HELD: refusedHandoff,
        DOMAIN_HOST_UNRESOLVED: refusedHandoff,
      } as const;
      const mounted = kernel.contractFor({
        cli: "host",
        commands: [sharedCheckFor("host")],
        causes: mergedCauses,
      });
      expect(
        await kernel.runInProcess(mounted)(["shared", "check"]),
      ).toMatchObject({
        kind: "envelope",
        exitCode: 3,
        envelope: { result: { causeCode: "DOMAIN_PKG_BAD" } },
      });
      expect(() =>
        kernel.contractFor({
          cli: "host",
          commands: [sharedCheckFor("host")],
          causes: {
            ...kernel.commonCauses,
            ...packageCauses,
            DOMAIN_PKG_UNUSED: {
              ...packageCauses.DOMAIN_PKG_UNUSED,
              guidance: "handoff",
            },
          },
        }),
      ).not.toThrow();
      expect(() =>
        kernel.contractFor({
          cli: "host",
          commands: [sharedCheckFor("host")],
          causes: {
            ...kernel.commonCauses,
            ...packageCauses,
            DOMAIN_PKG_BAD: {
              ...packageCauses.DOMAIN_PKG_BAD,
              guidance: "handoff",
            },
          },
        }),
      ).toThrow("Station disagrees with the CLI cause owner.");
      const folder = ownedFolder("kernel-author-guide-mount-state-");
      const hostState = stateAddon({
        root: join(folder, "host-state"),
        report: "host.report",
      });
      const foreignState = stateAddon({
        root: join(folder, "foreign-state"),
        report: "host.report",
      });
      const report = kernel.command({
        identity: "host.report",
        route: ["report"],
        summary: "Report.",
        input: emptyInput,
        capabilities: {},
        stations: [
          kernel.station(mergedCauses, {
            ...stationWords,
            commandIdentity: "host.report",
            causeCode: "SUCCESS_UNCHANGED",
            trigger: "Read.",
            repairAction: null,
            guidance: {
              next: { kind: "instruction", text: "Inspect unfinished cases." },
            },
            independentObservable: "host.report:read",
          }),
        ],
        run: (_input, context) =>
          context.result(
            { commandIdentity: "host.report", causeCode: "SUCCESS_UNCHANGED" },
            { message: "Read.", data: null, effects: unchanged },
          ),
      });
      const actFor = <const Cli extends string, const Report extends string>(
        cli: Cli,
        state: ReturnType<typeof stateAddon>,
        reportIdentity: Report,
      ) => {
        const handoff = {
          handoff: {
            owner: "human",
            reason: "Inspect.",
            inspect: [{ kind: "command", command: reportIdentity, args: [] }],
          },
        } as const;
        return kernel.changing({
          identity: `${cli}.act`,
          route: ["act"],
          summary: "Act.",
          input: emptyInput,
          capabilities: {},
          effectClass: "repository-local",
          effects: ["act.write"],
          ifNoResult: state.descriptor.ifNoResult,
          heldLockCause: "DOMAIN_HOST_HELD",
          unresolvedCaseCause: "DOMAIN_HOST_UNRESOLVED",
          stations: [
            kernel.station(mergedCauses, {
              ...stationWords,
              commandIdentity: `${cli}.act`,
              causeCode: "SUCCESS_COMPLETED",
              trigger: "Done.",
              repairAction: null,
              guidance: { next: { kind: "done" } },
              independentObservable: `${cli}.act:done`,
            }),
            kernel.station(mergedCauses, {
              ...stationWords,
              commandIdentity: `${cli}.act`,
              causeCode: "DOMAIN_HOST_HELD",
              trigger: "Held.",
              repairAction: "Wait.",
              guidance: handoff,
              independentObservable: `${cli}.act:held`,
            }),
            kernel.station(mergedCauses, {
              ...stationWords,
              commandIdentity: `${cli}.act`,
              causeCode: "DOMAIN_HOST_UNRESOLVED",
              trigger: "Unresolved.",
              repairAction: "Inspect report.",
              guidance: handoff,
              independentObservable: `${cli}.act:unresolved`,
            }),
          ],
          run: (_input, context) =>
            Promise.resolve(
              context.result(
                {
                  commandIdentity: `${cli}.act`,
                  causeCode: "DOMAIN_HOST_HELD",
                },
                { message: "Held.", data: null, effects: unchanged },
              ),
            ),
        });
      };
      expect(() =>
        kernel.contractFor({
          cli: "host",
          commands: [report, actFor("host", hostState, "host.report")],
          causes: mergedCauses,
          state: hostState.descriptor,
          installedAddons: ["state"],
        }),
      ).not.toThrow();
      expect(() =>
        kernel.contractFor({
          cli: "host",
          commands: [report, actFor("host", foreignState, "host.report")],
          causes: mergedCauses,
          state: hostState.descriptor,
          installedAddons: ["state"],
        }),
      ).toThrow(
        "A changing command's ifNoResult step comes from a different state add-on descriptor.",
      );
      const consumer = ownedFolder("kernel-author-guide-mount-consumer-");
      const consumerModules = join(consumer, "node_modules");
      await mkdir(join(consumer, "src"));
      await mkdir(consumerModules);
      for (const name of await readdir(join(repository, "node_modules")))
        await symlink(
          join(repository, "node_modules", name),
          join(consumerModules, name),
        );
      await symlink(repository, join(consumerModules, packageName));
      await writeFile(
        join(consumer, "tsconfig.json"),
        JSON.stringify({
          extends: join(repository, "tsconfig.base.json"),
          include: ["src/**/*.ts"],
        }),
      );
      await writeFile(
        join(consumer, "eslint.config.mjs"),
        [
          `import { kernelLint } from "${packageName}/lint";`,
          "export default kernelLint({",
          "  rootDir: import.meta.dirname,",
          '  srcDir: "src",',
          "  testDirs: [],",
          '  addons: ["state"],',
          "});",
          "",
        ].join("\n"),
      );
      await writeFile(
        join(consumer, "src/mounted.ts"),
        [
          `import { changing, command, commonCauses, contractFor, station } from "${packageName}";`,
          `import type { CauseTable } from "${packageName}";`,
          `import { stateAddon } from "${packageName}/addons/state";`,
          'const row = { outcome: "refused", transactionState: "unchanged", failureClass: "domain", exitCode: 3, retryable: false, guidance: "handoff" } as const;',
          "const causes = { ...commonCauses, DOMAIN_PKG_HELD: row, DOMAIN_PKG_UNRESOLVED: row } as const satisfies CauseTable;",
          'const words = { retryDelayPolicy: { kind: "none" }, reachability: "required", unreachableRationale: null } as const;',
          "const noInput = { arguments: [], options: [], constraints: [], deadlineSupported: false, additionalArguments: false, additionalOptions: false } as const;",
          "const none = { completed: [], remaining: [], uncertain: [], inventoryComplete: true } as const;",
          "function actFor<const Cli extends string, const Report extends string>(cli: Cli, state: ReturnType<typeof stateAddon>, report: Report) {",
          '  const handoff = { handoff: { owner: "human", reason: "Inspect.", inspect: [{ kind: "command", command: report, args: [] }] } } as const;',
          "  return changing({",
          "    identity: `${cli}.act`,",
          '    route: ["act"],',
          '    summary: "Act.",',
          "    input: noInput,",
          "    capabilities: {},",
          '    effectClass: "repository-local",',
          '    effects: ["act.write"],',
          "    ifNoResult: state.descriptor.ifNoResult,",
          '    heldLockCause: "DOMAIN_PKG_HELD",',
          '    unresolvedCaseCause: "DOMAIN_PKG_UNRESOLVED",',
          "    stations: [",
          '      station(causes, { ...words, commandIdentity: `${cli}.act`, causeCode: "SUCCESS_COMPLETED" satisfies keyof typeof commonCauses, trigger: "Done.", repairAction: null, guidance: { next: { kind: "done" } }, independentObservable: `${cli}.act:done` }),',
          '      station(causes, { ...words, commandIdentity: `${cli}.act`, causeCode: "DOMAIN_PKG_HELD", trigger: "Held.", repairAction: "Wait.", guidance: handoff, independentObservable: `${cli}.act:held` }),',
          '      station(causes, { ...words, commandIdentity: `${cli}.act`, causeCode: "DOMAIN_PKG_UNRESOLVED", trigger: "Unresolved.", repairAction: "Inspect.", guidance: handoff, independentObservable: `${cli}.act:unresolved` }),',
          "    ],",
          '    run: (_input, context) => Promise.resolve(context.result({ commandIdentity: `${cli}.act`, causeCode: "DOMAIN_PKG_HELD" }, { message: "Held.", data: null, effects: none })),',
          "  });",
          "}",
          'const state = stateAddon({ root: "/tmp/mounted-state", report: "host.report" });',
          "const report = command({",
          '  identity: "host.report",',
          '  route: ["report"],',
          '  summary: "Report.",',
          "  input: noInput,",
          "  capabilities: {},",
          '  stations: [station(causes, { ...words, commandIdentity: "host.report", causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses, trigger: "Read.", repairAction: null, guidance: { next: { kind: "instruction", text: "Inspect." } }, independentObservable: "host.report:read" })],',
          '  run: (_input, context) => context.result({ commandIdentity: "host.report", causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses }, { message: "Read.", data: null, effects: none }),',
          "});",
          'export const contract = contractFor({ cli: "host", commands: [report, actFor("host", state, "host.report")], causes, state: state.descriptor, installedAddons: ["state"] });',
          "",
        ].join("\n"),
      );
      const checked = await typecheckTree(consumer);
      expect({
        exit: checked.exit,
        output: checked.stdout + checked.stderr,
      }).toEqual({
        exit: 0,
        output: "",
      });
      const linted = await new ESLint({ cwd: consumer }).lintFiles([
        "src/mounted.ts",
      ]);
      expect(
        linted.flatMap((result) =>
          result.messages.map(
            (message) => `${String(message.ruleId)} ${message.message}`,
          ),
        ),
      ).toEqual([]);
    },
    exampleBound,
  );

  test("stations.md: a read-only check command can return findings in data on exit 0 or on a carriesData domain refusal with exit 3", async () => {
    const causes = {
      ...kernel.commonCauses,
      DOMAIN_CHECK_FINDINGS: {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "next",
        carriesData: true,
      },
    } as const;
    const reportCheck = kernel.command({
      identity: "chk.report",
      route: ["report"],
      summary: "Report findings.",
      input: emptyInput,
      capabilities: {},
      run: (_input, context) =>
        context.result(
          { commandIdentity: "chk.report", causeCode: "SUCCESS_UNCHANGED" },
          {
            message: "1 finding.",
            data: { findings: ["missing title"] },
            effects: unchanged,
          },
        ),
    });
    const gateCheck = kernel.command({
      identity: "chk.gate",
      route: ["gate"],
      summary: "Refuse when findings exist.",
      input: emptyInput,
      capabilities: {},
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "chk.gate",
          causeCode: "SUCCESS_UNCHANGED",
          trigger: "No findings.",
          repairAction: null,
          guidance: { next: { kind: "done" } },
          independentObservable: "chk.gate:clean",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "chk.gate",
          causeCode: "DOMAIN_CHECK_FINDINGS",
          trigger: "One or more findings.",
          repairAction: "Fix each finding and run gate again.",
          guidance: {
            next: { kind: "instruction", text: "Fix each finding." },
          },
          independentObservable: "chk.gate:findings",
        }),
      ],
      run: (_input, context) =>
        context.result(
          { commandIdentity: "chk.gate", causeCode: "DOMAIN_CHECK_FINDINGS" },
          {
            message: "1 finding.",
            data: { findings: ["missing title"] },
            effects: unchanged,
          },
        ),
    });
    const contract = kernel.contractFor({
      cli: "chk",
      commands: [reportCheck, gateCheck],
      causes,
    });
    const run = kernel.runInProcess(contract);
    const reportResult = await run(["report"]);
    expect(reportResult).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          outcome: "success",
          causeCode: "SUCCESS_UNCHANGED",
          data: { findings: ["missing title"] },
        },
      },
    });
    const gateResult = await run(["gate"]);
    expect(gateResult).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: {
        result: {
          outcome: "refused",
          causeCode: "DOMAIN_CHECK_FINDINGS",
          data: { findings: ["missing title"] },
        },
      },
    });
    if (gateResult.kind === "envelope")
      expect(renderHuman("chk", gateResult.envelope)).toEqual([
        {
          stream: "stderr",
          text: "chk: 1 finding. [DOMAIN_CHECK_FINDINGS]\nRepair: Fix each finding and run gate again.\n",
        },
      ]);
  });

  test("commands.md: readRootedFile returns read, missing, or refused with all seven refusal reasons", async () => {
    const outer = ownedFolder("kernel-author-guide-rooted-");
    const root = join(outer, "root");
    const outside = join(outer, "outside.txt");
    const sub = join(root, "sub");
    await mkdir(sub, { recursive: true });
    await writeFile(outside, "out");
    await writeFile(join(root, "ok.txt"), "hello");
    await writeFile(join(root, "hard-target.txt"), "hard");
    await symlink(outside, join(root, "sym.txt"));
    await symlink(outer, join(root, "linked-dir"));
    linkSync(join(root, "hard-target.txt"), join(root, "hard.txt"));
    const ok = readRootedFile(root, "ok.txt", 16);
    expect(ok).toMatchObject({
      kind: "read",
      facts: { size: 5 },
    });
    if (ok.kind === "read") {
      expect(new TextDecoder("utf-8", { fatal: true }).decode(ok.bytes)).toBe(
        "hello",
      );
      expect(Object.keys(ok.facts).sort()).toEqual([
        "dev",
        "gid",
        "ino",
        "mode",
        "mtimeMs",
        "size",
        "uid",
      ]);
    }
    expect(readRootedFile(root, "absent.txt", 16)).toEqual({ kind: "missing" });
    const refusals = [
      ["../outside.txt", "parent-step"],
      [outside, "outside-root"],
      ["sym.txt", "symbolic-link"],
      ["linked-dir/outside.txt", "linked-folder"],
      ["hard.txt", "hard-link"],
      ["sub", "not-regular"],
      ["ok.txt", "over-limit"],
    ] as const;
    for (const [path, reason] of refusals) {
      const limit = reason === "over-limit" ? 2 : 16;
      const result = readRootedFile(root, path, limit);
      expect(result).toMatchObject({ kind: "refused", reason });
      if (result.kind === "refused")
        expect(result.message).toContain("Repair:");
    }
  });

  test("changing.md: xdgBaseFolder state root matches diagnosticsAddon custody layout under XDG_STATE_HOME", () => {
    const folder = ownedFolder("kernel-author-guide-xdg-");
    const stateHome = join(folder, "xdg-state");
    const home = join(folder, "home");
    const env = { XDG_STATE_HOME: stateHome, HOME: home };
    const base = xdgBaseFolder(env, "state");
    expect(base).toBe(stateHome);
    expect(locateDiagnostics(env, "moons")).toBe(
      join(stateHome, "my-agent-dojo", "moons", "diagnostics"),
    );
    expect(xdgBaseFolder({ HOME: home }, "state")).toBe(
      join(home, ".local", "state"),
    );
  });

  test("testing.md: --discover-all omits station prose that --discover-command includes, neither carries diagnostics even with diagnosticsAddon attached, and result.data stays identical across runs", async () => {
    const diagFolder = ownedFolder("kernel-author-guide-discover-diag-");
    const list = kernel.command({
      identity: "snap.list",
      route: ["list"],
      summary: "List items.",
      input: emptyInput,
      capabilities: { diagnostics: true },
      run: (_input, context) =>
        context.result(
          { commandIdentity: "snap.list", causeCode: "SUCCESS_UNCHANGED" },
          { message: "Listed.", data: [], effects: unchanged },
        ),
    });
    const contract = kernel.contractFor({
      cli: "snap",
      commands: [list],
      installedAddons: ["diagnostics"],
    });
    const run = kernel.runInProcess(contract, {
      addons: {
        diagnostics: diagnosticsAddon({
          cli: "snap",
          environment: { XDG_STATE_HOME: diagFolder },
        }),
      },
    });
    const first = await run(["--discover-all"]);
    const second = await run(["--discover-all"]);
    const single = await run(["--discover-command", "snap.list"]);
    const listed = await run(["list"]);
    expect(first.kind).toBe("envelope");
    expect(second.kind).toBe("envelope");
    expect(single.kind).toBe("envelope");
    expect(listed.kind).toBe("envelope");
    if (
      first.kind === "envelope" &&
      second.kind === "envelope" &&
      single.kind === "envelope" &&
      listed.kind === "envelope"
    ) {
      expect(Object.hasOwn(first.envelope, "diagnostics")).toBe(false);
      expect(Object.hasOwn(single.envelope, "diagnostics")).toBe(false);
      expect(Object.hasOwn(listed.envelope, "diagnostics")).toBe(true);
      expect(first.envelope.result.data).toEqual(second.envelope.result.data);
      expect(first.envelope.result.runId).not.toBe(
        second.envelope.result.runId,
      );
      expect(first.envelope.result.data).toMatchObject({
        stationProseSource:
          "Run --discover-command <identity> for trigger, guidance and repairAction.",
      });
      const ownField = (value: unknown, key: string): unknown =>
        typeof value === "object" && value !== null && Object.hasOwn(value, key)
          ? Reflect.get(value, key)
          : undefined;
      const allCommands = ownField(first.envelope.result.data, "commands");
      expect(Array.isArray(allCommands)).toBe(true);
      const listEntry: unknown = Array.isArray(allCommands)
        ? allCommands.find(
            (entry: unknown) =>
              ownField(ownField(entry, "command"), "commandIdentity") ===
              "snap.list",
          )
        : undefined;
      const allStations = ownField(listEntry, "stations");
      const firstAllStation: unknown = Array.isArray(allStations)
        ? allStations[0]
        : undefined;
      expect(
        typeof firstAllStation === "object" && firstAllStation !== null,
      ).toBe(true);
      if (typeof firstAllStation === "object" && firstAllStation !== null) {
        expect(Object.hasOwn(firstAllStation, "trigger")).toBe(false);
        expect(Object.hasOwn(firstAllStation, "guidance")).toBe(false);
        expect(Object.hasOwn(firstAllStation, "repairAction")).toBe(false);
      }
      const singleStations = ownField(single.envelope.result.data, "stations");
      const firstSingleStation: unknown = Array.isArray(singleStations)
        ? singleStations[0]
        : undefined;
      expect(
        typeof firstSingleStation === "object" && firstSingleStation !== null,
      ).toBe(true);
      if (
        typeof firstSingleStation === "object" &&
        firstSingleStation !== null
      ) {
        expect(Object.hasOwn(firstSingleStation, "trigger")).toBe(true);
        expect(Object.hasOwn(firstSingleStation, "guidance")).toBe(true);
        expect(Object.hasOwn(firstSingleStation, "repairAction")).toBe(true);
        expect(Object.hasOwn(firstSingleStation, "independentObservable")).toBe(
          false,
        );
      }
    }
  });

  test("commands.md: writeRootedFile writes one file inside a root and refuses what readRootedFile refuses", async () => {
    const commands = readFileSync(
      join(skillFolder, "references/commands.md"),
      "utf8",
    );
    const rootedFilesSection = (
      commands.split("## Rooted files")[1]?.split("\n## ")[0] ?? ""
    ).replace(/\s+/g, " ");
    expect(rootedFilesSection).toContain(
      "See [rooted files](rooted-file.md) for all options, defaults, and result variants.",
    );
    const rootedDoc = readFileSync(
      join(skillFolder, "references/rooted-file.md"),
      "utf8",
    ).replace(/\s+/g, " ");
    expect(rootedDoc).toContain(
      "`writeRootedFile(root, path, bytes, options?)` writes one file durably inside a root (exclusive temporary file, file `fsync`, atomic publication, parent folder `fsync`, and read-back verification), refusing what `readRootedFile` refuses.",
    );
    expect(rootedDoc).toContain(
      'When an explicit mode or `"keep"` (with an existing target) applies, `writeRootedFile` re-applies `fchmod` after the file `fsync`, checks the descriptor\'s mode, and runs a second `fsync` so the mode, including setuid and setgid, is synced before publication.',
    );
    expect(rootedDoc).toContain(
      '`step: "already-exists"` and `code: "EEXIST"`',
    );
    expect(rootedDoc).toContain(
      '`step` is `"unlink-temp"` (temporary file could not be removed after `link`), `"folder-sync"` (parent folder could not be synced), or `"read-back"` (bytes or expected mode did not match).',
    );

    const outer = ownedFolder("kernel-author-guide-rooted-write-");
    const root = join(outer, "root");
    const outside = join(outer, "outside.txt");
    const sub = join(root, "sub");
    await mkdir(sub, { recursive: true });
    await writeFile(outside, "out");
    await writeFile(join(root, "hard-target.txt"), "hard");
    await symlink(outside, join(root, "sym.txt"));
    await symlink(outer, join(root, "linked-dir"));
    linkSync(join(root, "hard-target.txt"), join(root, "hard.txt"));

    const payload = new TextEncoder().encode("written");
    const written = writeRootedFile(root, "ok.txt", payload);
    expect(written).toMatchObject({ kind: "written", facts: { size: 7 } });
    const readBack = readRootedFile(root, "ok.txt", 16);
    expect(readBack).toMatchObject({ kind: "read", bytes: payload });

    const privateFile = writeRootedFile(root, "private.txt", payload, {
      mode: 0o600,
    });
    expect(privateFile.kind).toBe("written");
    if (privateFile.kind === "written")
      expect(privateFile.facts.mode & 0o7777).toBe(0o600);
    const keptFile = writeRootedFile(root, "private.txt", payload, {
      mode: "keep",
    });
    expect(keptFile.kind).toBe("written");
    if (keptFile.kind === "written")
      expect(keptFile.facts.mode & 0o7777).toBe(0o600);
    const existsRefusal = writeRootedFile(root, "private.txt", payload, {
      createOnly: true,
    });
    expect(existsRefusal).toMatchObject({
      kind: "failed",
      step: "already-exists",
      code: "EEXIST",
    });

    const refusals = [
      ["../outside.txt", "parent-step"],
      [outside, "outside-root"],
      ["sym.txt", "symbolic-link"],
      ["linked-dir/outside.txt", "linked-folder"],
      ["hard.txt", "hard-link"],
      ["sub", "not-regular"],
    ] as const;
    for (const [path, reason] of refusals) {
      const result = writeRootedFile(root, path, payload);
      expect(result).toMatchObject({ kind: "refused", reason });
      if (result.kind === "refused")
        expect(result.message).toContain("Repair:");
    }
  });

  test("changing.md: the transaction proof covers only recorded work, read-back reads the real resource, and approval is opt-in", async () => {
    const changing = readFileSync(
      join(skillFolder, "references/changing.md"),
      "utf8",
    );
    const transactionSection = (
      changing.split("## The transaction")[1]?.split("\n## ")[0] ?? ""
    ).replace(/\s+/g, " ");
    expect(transactionSection).toContain(
      "The transaction's proof covers only what you record with `transaction.record`. Writing before it, or to a resource outside the declared scope, is not in the proof, and the state add-on gives no atomic replacement or rollback. For one file, call `writeRootedFile` inside the record (see [rooted files](rooted-file.md); mode, including setuid and setgid, is synced before publication).",
    );
    expect(transactionSection).toContain(
      'Approval is opt-in. A CLI lists `"approval"` beside `"state"` in `installedAddons`, and its setup\'s `addons.approval` is a run add-on whose `attach(run)` calls `approval({ operation: run.commandIdentity, runId: run.runId, store })`, because `approval(...)` builds one run\'s `{ runtime, capability }` and is not an add-on itself; a command that needs it declares `capabilities: { approval: true }` and an `approval: (input) => ApprovalRequest` callback, and passes `runtime(state.descriptor)` and its request into `state.transaction`, so the grant is used once under the coordination lock; `attach(run)` keeps `runtime(state.descriptor)` for the handler, because `context.approval` exposes only `check`.',
    );
    const readBackSection = (
      changing.split("## Read-back")[1]?.split("\n## ")[0] ?? ""
    ).replace(/\s+/g, " ");
    expect(readBackSection).toContain(
      "A read-back must read the real resource and compare it with what you meant to write; one that returns `true` without looking confirms a change that may never have happened; for one file, read it back with `readRootedFile`.",
    );

    const base = ownedFolder("kernel-author-guide-approval-wiring-");
    const stateRoot = join(base, "state");
    const grants = join(base, "grants");
    const consumed = join(base, "consumed");
    await mkdir(grants, { recursive: true, mode: 0o700 });
    await mkdir(consumed, { recursive: true, mode: 0o700 });
    const store = { grants, consumed };
    const state = stateAddon({ root: stateRoot, report: "approved.pending" });
    const runtimeBox: { runtime?: kernel.ApprovalRuntime } = {};
    const causes = {
      ...kernel.commonCauses,
      DOMAIN_APPROVED_HELD: refusedHandoff,
      DOMAIN_APPROVED_UNRESOLVED: refusedHandoff,
      DOMAIN_APPROVED_UNAVAILABLE: refusedHandoff,
      DOMAIN_APPROVED_UNCONFIRMED: {
        ...refusedHandoff,
        outcome: "failed",
        transactionState: "unknown",
      },
    } as const;
    const handoff = {
      handoff: {
        owner: "human",
        reason: "Check pending.",
        inspect: [{ kind: "command", command: "approved.pending", args: [] }],
      },
    } as const;
    const stringValue = {
      kind: "string",
      minLength: 1,
      maxLength: 64,
      choices: null,
      pattern: null,
    } as const;
    const requestFor = (preview: string): kernel.ApprovalRequest => ({
      authority: contract.boundary.authority("operator"),
      resource: contract.boundary.resource("doc"),
      resourceRevision: "v1",
      effects: ["doc.write"],
      preview,
    });
    const pending = kernel.command({
      identity: "approved.pending",
      route: ["pending"],
      summary: "List unfinished writes.",
      input: emptyInput,
      capabilities: {},
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "approved.pending",
          causeCode: "SUCCESS_UNCHANGED",
          trigger: "Listed unfinished writes.",
          repairAction: null,
          guidance: {
            next: { kind: "instruction", text: "Check each unfinished write." },
          },
          independentObservable: "approved.pending:listed",
        }),
      ],
      run: (_input, context) =>
        context.result(
          {
            commandIdentity: "approved.pending",
            causeCode: "SUCCESS_UNCHANGED",
          },
          { message: "Listed.", data: { unfinished: [] }, effects: unchanged },
        ),
    });
    const apply = kernel.changing({
      identity: "approved.apply",
      route: ["apply"],
      summary: "Apply an approved write.",
      input: {
        ...emptyInput,
        arguments: [
          {
            name: "preview",
            summary: "Grant preview.",
            required: true,
            value: stringValue,
          },
        ],
      },
      capabilities: { approval: true },
      effectClass: "repository-local",
      effects: ["doc.write"],
      ifNoResult: state.descriptor.ifNoResult,
      heldLockCause: "DOMAIN_APPROVED_HELD",
      unresolvedCaseCause: "DOMAIN_APPROVED_UNRESOLVED",
      approval: (input) => requestFor(String(input.preview)),
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "approved.apply",
          causeCode: "SUCCESS_COMPLETED",
          trigger: "Write confirmed.",
          repairAction: null,
          guidance: { next: { kind: "done" } },
          independentObservable: "approved.apply:completed",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "approved.apply",
          causeCode: "DOMAIN_APPROVED_HELD",
          trigger: "Another run holds the lock.",
          repairAction: "Wait and retry.",
          guidance: handoff,
          independentObservable: "approved.apply:held",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "approved.apply",
          causeCode: "DOMAIN_APPROVED_UNRESOLVED",
          trigger: "An earlier run is unresolved.",
          repairAction: "Run pending.",
          guidance: handoff,
          independentObservable: "approved.apply:unresolved",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "approved.apply",
          causeCode: "DOMAIN_APPROVED_UNAVAILABLE",
          trigger: "State or approval unavailable.",
          repairAction: "Check state.",
          guidance: handoff,
          independentObservable: "approved.apply:unavailable",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "approved.apply",
          causeCode: "DOMAIN_APPROVED_UNCONFIRMED",
          trigger: "Write unconfirmed.",
          repairAction: "Run pending.",
          guidance: handoff,
          independentObservable: "approved.apply:unconfirmed",
        }),
      ],
      run: async (input, context) => {
        const preview = String(input.preview);
        const runtime = runtimeBox.runtime;
        if (runtime === undefined)
          throw new Error("Expected approval runtime from attach(run).");
        const outcome = await state.transaction(
          context.state,
          {
            command: "approved.apply",
            scope: { resources: [{ resource: "doc", key: "doc-1" }] },
            approval: { runtime, request: requestFor(preview) },
          },
          async (transaction) => {
            await transaction.record(
              "doc.write",
              () => Promise.resolve(),
              () => Promise.resolve(true),
            );
          },
        );
        if (outcome.kind !== "ran") {
          const causeCode =
            outcome.kind === "held-lock"
              ? "DOMAIN_APPROVED_HELD"
              : outcome.kind === "unresolved-case"
                ? "DOMAIN_APPROVED_UNRESOLVED"
                : "DOMAIN_APPROVED_UNAVAILABLE";
          return context.result(
            { commandIdentity: "approved.apply", causeCode },
            {
              message: "Refused.",
              data: null,
              effects: unchanged,
            },
          );
        }
        if (outcome.proof.transactionState === "completed")
          return context.result(
            {
              commandIdentity: "approved.apply",
              causeCode: "SUCCESS_COMPLETED",
            },
            {
              message: "Applied.",
              data: { preview },
              transaction: outcome.proof,
            },
          );
        return context.result(
          {
            commandIdentity: "approved.apply",
            causeCode: "DOMAIN_APPROVED_UNCONFIRMED",
          },
          {
            message: "Unconfirmed.",
            data: null,
            transaction: outcome.proof,
          },
        );
      },
    });
    const contract = kernel.contractFor({
      cli: "approved",
      commands: [apply, pending],
      causes,
      state: state.descriptor,
      installedAddons: ["state", "approval"],
    });
    const approvalRunAddon: kernel.RunAddon<kernel.ApprovalCapability> = {
      attach(run) {
        const instance = approval({
          operation: run.commandIdentity,
          runId: run.runId,
          store,
        });
        runtimeBox.runtime = instance.runtime(state.descriptor);
        return {
          capability: instance.capability,
          settle: () => Promise.resolve(true),
          killNow: () => {},
        };
      },
    };
    const run = kernel.runInProcess(contract, {
      emergencyRecord: state.emergencyRecord,
      addons: { approval: approvalRunAddon },
    });

    const unapproved = await run(["apply", "grant-1"]);
    expect(unapproved).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: {
        result: {
          outcome: "refused",
          causeCode: "DOMAIN_AUTHORITY_REQUIRED",
        },
      },
    });

    await writeFile(
      grantLocation(store, "grant-1"),
      JSON.stringify({
        format: "contract3.approval-grant",
        version: 1,
        operation: "approved.apply",
        preview: "grant-1",
        authority: "operator",
        resource: "doc",
        resourceRevision: "v1",
        effects: ["doc.write"],
        expiresAt: Date.now() + 60_000,
      }),
      { mode: 0o600 },
    );

    const first = await run(["apply", "grant-1"]);
    expect(first).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: {
        result: {
          outcome: "success",
          causeCode: "SUCCESS_COMPLETED",
          transactionState: "completed",
        },
      },
    });

    const second = await run(["apply", "grant-1"]);
    expect(second).toMatchObject({
      kind: "envelope",
      exitCode: 3,
      envelope: {
        result: {
          outcome: "refused",
          causeCode: "DOMAIN_AUTHORITY_REQUIRED",
        },
      },
    });
  });

  test("changing.md and testing.md: keep full prose for launch read-back, supersedeUnresolved, and fast repository-local testing", () => {
    const changing = readFileSync(
      join(skillFolder, "references/changing.md"),
      "utf8",
    );
    const readBackSection = (
      changing.split("## Read-back")[1]?.split("\n## ")[0] ?? ""
    ).replace(/\s+/g, " ");
    expect(readBackSection).toContain(
      "and `undefined` details are not confirmed",
    );
    expect(readBackSection).toContain(
      "An unresolved case is left for `viewer.launch` only if the launcher cannot be seen to stop",
    );

    const healingSection = (
      changing
        .split("## Healing an unresolved case on the next run")[1]
        ?.split("\n## ")[0] ?? ""
    ).replace(/\s+/g, " ");
    expect(healingSection).toContain("honours locks");
    expect(healingSection).toContain(
      "recording each closed id at the link commit point",
    );

    const testing = readFileSync(
      join(skillFolder, "references/testing.md"),
      "utf8",
    );
    const testingSection = (
      testing.split("## Testing a changing command")[1]?.split("\n## ")[0] ?? ""
    ).replace(/\s+/g, " ");
    expect(testingSection).toContain("(which replaces a symlink)");
    expect(testingSection).toContain(
      "(a second scope in the `0o555` folder fails too)",
    );
  });

  test("changing.md: describes checking the opener inside visit's handler with boundary.path and no start-up check", () => {
    const changing = readFileSync(
      join(skillFolder, "references/changing.md"),
      "utf8",
    );
    const readBackSection = (
      changing.split("## Read-back")[1]?.split("\n## ")[0] ?? ""
    ).replace(/\s+/g, " ");
    expect(readBackSection).toContain("boundary.path");
    expect(readBackSection).toContain("DOMAIN_MOONS_OPENER_INVALID");
    expect(readBackSection).toContain("inside its handler");
    expect(readBackSection).not.toContain("contract.boundary.path(opener)");
    expect(readBackSection).not.toContain("when the CLI starts");
  });

  test("stations.md: reachability required is not a start-up check", async () => {
    const causes = {
      ...kernel.commonCauses,
      DOMAIN_UNREACHED_STATION: {
        outcome: "refused",
        transactionState: "unchanged",
        failureClass: "domain",
        exitCode: 3,
        retryable: false,
        guidance: "next",
      },
    } as const;
    const ping = kernel.command({
      identity: "reach.ping",
      route: ["ping"],
      summary: "Always succeed even with a required station never returned.",
      input: emptyInput,
      capabilities: {},
      stations: [
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "reach.ping",
          causeCode: "SUCCESS_UNCHANGED",
          trigger: "Ping ran.",
          repairAction: null,
          guidance: { next: { kind: "done" } },
          independentObservable: "reach.ping:ok",
        }),
        kernel.station(causes, {
          ...stationWords,
          commandIdentity: "reach.ping",
          causeCode: "DOMAIN_UNREACHED_STATION",
          trigger: "Never returned by handler.",
          repairAction: "Nothing to repair.",
          guidance: { next: { kind: "instruction", text: "Check ping." } },
          independentObservable: "reach.ping:unreached",
        }),
      ],
      run: (_input, context) =>
        context.result(
          { commandIdentity: "reach.ping", causeCode: "SUCCESS_UNCHANGED" },
          { message: "Ok.", data: null, effects: unchanged },
        ),
    });
    const contract = kernel.contractFor({
      cli: "reach",
      commands: [ping],
      causes,
    });
    const ran = await kernel.runInProcess(contract)(["ping"]);
    expect(ran).toMatchObject({
      kind: "envelope",
      exitCode: 0,
      envelope: { result: { causeCode: "SUCCESS_UNCHANGED" } },
    });
  });

  test("testing.md: runInProcess returns kind stopped after a stop signal, writes an emergency record only when setup.emergencyRecord is supplied, and calls onCrash on an uncaught error", async () => {
    const ping = kernel.command({
      identity: "life.ping",
      route: ["ping"],
      summary: "Ping.",
      input: emptyInput,
      capabilities: {},
      run: (_input, context) =>
        context.result(
          { commandIdentity: "life.ping", causeCode: "SUCCESS_UNCHANGED" },
          { message: "Ok.", data: null, effects: unchanged },
        ),
    });
    const contract = kernel.contractFor({ cli: "life", commands: [ping] });
    const stopRecorder = recordingHost();
    const runStop = runInProcessOn(contract, {}, () => stopRecorder.host);
    expect(await runStop(["ping"])).toMatchObject({
      kind: "envelope",
      exitCode: 0,
    });
    stopRecorder.signal("SIGTERM");
    expect(await runStop(["ping"])).toMatchObject({
      kind: "stopped",
      signal: "SIGTERM",
    });

    const crashInFlight = async (options: {
      readonly error: Error;
      readonly emergencyRecord?: (facts: {
        readonly commandIdentity: string | null;
      }) => void;
      readonly onEvent?: (event: string) => void;
    }) => {
      const entered = deferred();
      const crashed = deferred();
      const recorder = recordingHost();
      const errors: unknown[] = [];
      const hold = kernel.command({
        identity: "life.hold",
        route: ["hold"],
        summary: "Hold until aborted.",
        input: emptyInput,
        capabilities: {},
        run: async (_input, context) => {
          entered.resolve();
          await aborted(context.signal);
          return context.result(
            { commandIdentity: "life.hold", causeCode: "SUCCESS_UNCHANGED" },
            { message: "Ok.", data: null, effects: unchanged },
          );
        },
      });
      const holdContract = kernel.contractFor({
        cli: "life",
        commands: [hold],
      });
      const runHold = runInProcessOn(
        holdContract,
        {
          ...(options.emergencyRecord === undefined
            ? {}
            : { emergencyRecord: options.emergencyRecord }),
          onCrash: (error) => {
            options.onEvent?.("onCrash");
            errors.push(error);
            crashed.resolve();
          },
        },
        () => recorder.host,
      );
      const pending = runHold(["hold"]);
      await entered.promise;
      recorder.crash(options.error);
      await crashed.promise;
      await pending;
      return { errors, writes: recorder.writes };
    };

    const boomWithout = new Error("planted crash without hook");
    const withoutResult = await crashInFlight({ error: boomWithout });
    expect(withoutResult).toEqual({ errors: [boomWithout], writes: [] });

    const events: string[] = [];
    const recorded: (string | null)[] = [];
    const boomWith = new Error("planted crash with hook");
    const withResult = await crashInFlight({
      error: boomWith,
      emergencyRecord: (facts) => {
        events.push("emergencyRecord");
        recorded.push(facts.commandIdentity);
      },
      onEvent: (event) => {
        events.push(event);
      },
    });
    expect(withResult).toEqual({ errors: [boomWith], writes: [] });
    expect(events).toEqual(["emergencyRecord", "onCrash"]);
    expect(recorded).toEqual(["life.hold"]);
  });

  test("changing.md and menu.md: document that the menu add-on refuses inside a state transaction", () => {
    const changingGuide = readFileSync(
      join(skillFolder, "references/changing.md"),
      "utf8",
    );
    const menuGuide = readFileSync(
      join(skillFolder, "references/menu.md"),
      "utf8",
    );
    const transactionSection = (
      changingGuide.split("## The transaction")[1]?.split("\n## ")[0] ?? ""
    ).replace(/\s+/g, " ");
    const refusal =
      "No menu opens while a state transaction holds its coordination lock. Repair: ask before state.transaction opens, as changing.md says.";

    expect(changingGuide).not.toContain(
      "A reviewer refuses look-ups or prompts inside `work`; no check sees them.",
    );
    expect(changingGuide).toContain(refusal);
    expect(menuGuide).toContain(refusal);
    expect(transactionSection).toContain(
      "A reviewer refuses look-ups and prompts inside `work`.",
    );
    expect(transactionSection).toContain(
      "is the one prompt the kernel checks itself",
    );
    expect(transactionSection).toContain(
      "look-ups and other prompts still have no runtime check.",
    );
  });
});
