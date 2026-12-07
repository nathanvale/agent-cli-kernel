import { afterAll, describe, expect, test } from "bun:test";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { scenarioOf } from "../../../skills/verify-cli/helper/scenario.ts";
import { scenarioSettings } from "../../../skills/verify-cli/scenario-settings.ts";
import {
  field,
  ownedFolder,
  releaseWorlds,
  repository,
  skill,
} from "./harness.ts";

const commands = [
  "ready",
  "probe",
  "sweep",
  "findings",
  "launch",
  "drive",
  "report",
  "cleanup",
  "pending",
  "forensics",
  "drive-scenarios",
];

function text(path: string): string {
  return readFileSync(join(skill, path), "utf8");
}

function headings(markdown: string, level: string): string[] {
  return markdown
    .split("\n")
    .filter((line) => line.startsWith(`${level} `))
    .map((line) => line.slice(level.length + 1));
}

function featureFiles(): string[] {
  return [...text("features/README.md").matchAll(/\]\(([a-z-]+\.md)\)/g)].map(
    (match) => match[1] ?? "",
  );
}

afterAll(releaseWorlds);

describe("the skill document", () => {
  test("the skill document has pstack's shape", () => {
    const document = text("SKILL.md");
    expect(document).toContain("\nname: verify-cli\n");
    expect(headings(document, "##")).toEqual([
      "Launch",
      "Doctor",
      "Drive",
      "Evidence",
      "Cleanup",
      "Helpers",
    ]);
    expect(featureFiles()).toEqual([
      "help-and-usage.md",
      "read-only-command.md",
      "changing-command.md",
      "approval-without-state.md",
      "check-command.md",
      "every-scenario.md",
      "forensics.md",
    ]);
    for (const file of featureFiles()) {
      const feature = text(join("features", file));
      expect(headings(feature, "#")).toHaveLength(1);
      expect(headings(feature, "##")).toEqual([
        "Sub-features",
        "How to get to it (user POV)",
        "Driving it with verify-cli",
        "Gotchas",
      ]);
    }
  });

  test("every command the documents show is one the helper declares", () => {
    const shown = [
      "SKILL.md",
      "features/README.md",
      ...featureFiles().map((file) => join("features", file)),
    ].flatMap((path) =>
      [...text(path).matchAll(/(?:verify\.ts|^\| `)\s*([a-z][a-z-]*)\b/gm)].map(
        (match) => match[1] ?? "",
      ),
    );
    expect(shown.length).toBeGreaterThan(10);
    expect(shown.filter((word) => !commands.includes(word))).toEqual([]);
  });

  test("every scenario a feature file shows is a valid scenario", () => {
    const blocks = featureFiles()
      .flatMap((file) =>
        [
          ...text(join("features", file)).matchAll(/```json\n([\s\S]*?)```/g),
        ].map((match) => match[1] ?? ""),
      )
      .filter((block) => block.includes('"verify-scenario/1"'));
    expect(blocks).toHaveLength(3);
    for (const block of blocks)
      expect(() => scenarioOf(JSON.parse(block))).not.toThrow();
  });

  test("every scenario settings a feature file shows are valid settings", () => {
    const blocks = featureFiles()
      .flatMap((file) =>
        [
          ...text(join("features", file)).matchAll(/```json\n([\s\S]*?)```/g),
        ].map((match) => match[1] ?? ""),
      )
      .filter((block) => block.includes('"verify-scenario-settings/1"'));
    expect(blocks).toHaveLength(1);
    for (const block of blocks) {
      const folder = ownedFolder("kernel-settings-document-");
      mkdirSync(join(folder, "scenarios"));
      const scenarios = field(JSON.parse(block), "scenarios");
      const names =
        typeof scenarios === "object" && scenarios !== null
          ? Object.keys(scenarios)
          : [];
      for (const name of names)
        writeFileSync(join(folder, "scenarios", `${name}.json`), "{}\n");
      writeFileSync(join(folder, "scenario-settings.json"), block);
      const read = scenarioSettings(
        join(folder, "scenario-settings.json"),
        folder,
      );
      expect(read.kind === "refused" ? read.message : read.kind).toBe("read");
    }
  });

  test("AGENTS.md points agents to the forensics command under Checks", () => {
    const agents = readFileSync(join(repository, "AGENTS.md"), "utf8");
    expect(agents).toContain("skills/verify-cli/verify.ts forensics");
    expect(agents).toContain("skills/verify-cli/features/forensics.md");
  });

  test("forensics feature page uses the full copy-pasteable bun invocation", () => {
    const doc = text("features/forensics.md");
    const full =
      "bun node_modules/agent-cli-kernel/skills/verify-cli/verify.ts forensics";
    for (const target of ["run", "state", "diagnostics", "approval"])
      expect(doc).toContain(`${full} ${target}`);
    const commandLines = doc
      .split("\n")
      .filter((line) => line.includes("verify.ts forensics"));
    expect(commandLines.length).toBeGreaterThanOrEqual(6);
    for (const line of commandLines) expect(line).toContain(full);
  });
});
