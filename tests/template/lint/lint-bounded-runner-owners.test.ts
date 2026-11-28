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

const invalidBoundedRunnerConfigs: readonly [
  string,
  Linter.RuleEntry,
  string,
][] = [
  [
    "missing option",
    "error",
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue [] should NOT have fewer than 1 items.\n',
  ],
  [
    "empty option tuple",
    ["error"],
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue [] should NOT have fewer than 1 items.\n',
  ],
  [
    "extra option object",
    ["error", { owners: ["/tests/support/test-folder.ts"] }, {}],
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue [{"owners":["/tests/support/test-folder.ts"]},{}] should NOT have more than 1 items.\n',
  ],
  [
    "empty object",
    ["error", {}],
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue {} should have required property \'owners\'.\n',
  ],
  [
    "non-array owners",
    ["error", { owners: "tests/support/test-folder.ts" }],
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue "tests/support/test-folder.ts" should be array.\n',
  ],
  [
    "null option",
    ["error", null],
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue null should be object.\n',
  ],
  [
    "null owners",
    ["error", { owners: null }],
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue null should be array.\n',
  ],
  [
    "non-string owner item",
    ["error", { owners: [123] }],
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue 123 should be string.\n',
  ],
  [
    "empty string owner",
    ["error", { owners: [""] }],
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue "" should NOT be shorter than 1 characters.\n',
  ],
  [
    "blank owner",
    ["error", { owners: ["   "] }],
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue "   " should match pattern "[^\\s./\\\\]".\n',
  ],
  [
    "root owner",
    ["error", { owners: ["/"] }],
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue "/" should match pattern "[^\\s./\\\\]".\n',
  ],
  [
    "extra key",
    ["error", { owners: ["/tests/support/test-folder.ts"], extra: true }],
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue {"owners":["/tests/support/test-folder.ts"],"extra":true} should NOT have additional properties.\n\t\tUnexpected property "extra". Expected properties: "owners".\n',
  ],
  [
    "empty owners array",
    ["error", { owners: [] }],
    'Key "rules": Key "repository/tests-use-bounded-runner":\n\tValue [] should NOT have fewer than 1 items.\n',
  ],
];

for (const [label, ruleConfig, expectedMessage] of invalidBoundedRunnerConfigs)
  test(`tests-use-bounded-runner refuses malformed owners option: ${label}`, () => {
    const configured = boundedRunnerLinter(templateRuleSet, ruleConfig);
    return expect(
      configured.lintText("export const value = 1;", {
        filePath: "tests/support/test-folder.ts",
      }),
    ).rejects.toThrow(expectedMessage);
  });
