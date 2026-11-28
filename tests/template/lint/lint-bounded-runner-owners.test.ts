import { expect, test } from "bun:test";
import { ESLint, type Linter } from "eslint";
import tseslint from "typescript-eslint";
import kernelRepositoryRuleSet from "../../../config/kernel-repository-rules.mjs";
import templateRuleSet from "../../../config/template-rules.mjs";
import { root } from "../../support/template-lint.ts";

function boundedRunnerLinter(
  plugin: typeof templateRuleSet | typeof kernelRepositoryRuleSet,
  ruleConfig: Linter.RuleEntry,
) {
  return new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.ts"],
        languageOptions: { parser: tseslint.parser },
        plugins: { repository: plugin },
        rules: {
          "repository/tests-use-bounded-runner": ruleConfig,
        },
      },
    ],
  });
}

test("tests-use-bounded-runner normalizes dot-slash and backslash owner paths", async () => {
  const customOwner = "tests/support/test-folder.ts";
  const spawnCode =
    'export const run = () => Bun.spawn(["git", "status"], { stdout: "pipe" });';
  for (const owner of [
    "./tests/support/test-folder.ts",
    "tests\\support\\test-folder.ts",
    ".\\tests\\support\\test-folder.ts",
  ]) {
    for (const plugin of [templateRuleSet, kernelRepositoryRuleSet]) {
      const configured = boundedRunnerLinter(plugin, [
        "error",
        { owners: [owner] },
      ]);
      const [admitted] = await configured.lintText(spawnCode, {
        filePath: customOwner,
      });
      expect(admitted?.messages ?? []).toEqual([]);
    }
  }
});

const invalidBoundedRunnerConfigs: readonly [string, Linter.RuleEntry][] = [
  ["missing option", "error"],
  ["empty option tuple", ["error"]],
  ["empty object", ["error", {}]],
  ["non-array owners", ["error", { owners: "tests/support/test-folder.ts" }]],
  ["null option", ["error", null]],
  ["null owners", ["error", { owners: null }]],
  ["non-string owner item", ["error", { owners: [123] }]],
  ["empty string owner", ["error", { owners: [""] }]],
  ["blank owner", ["error", { owners: ["   "] }]],
  ["root owner", ["error", { owners: ["/"] }]],
  [
    "extra key",
    ["error", { owners: ["/tests/support/test-folder.ts"], extra: true }],
  ],
  ["empty owners array", ["error", { owners: [] }]],
];

for (const [label, ruleConfig] of invalidBoundedRunnerConfigs)
  test(`tests-use-bounded-runner refuses malformed owners option: ${label}`, async () => {
    const configured = boundedRunnerLinter(templateRuleSet, ruleConfig);
    const error = await configured
      .lintText("export const value = 1;", {
        filePath: "tests/support/test-folder.ts",
      })
      .then(
        () => undefined,
        (caught: unknown) => caught,
      );
    expect(error instanceof Error ? error.message : "").toContain(
      'Key "rules": Key "repository/tests-use-bounded-runner":',
    );
  });
