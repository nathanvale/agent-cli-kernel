import { expect, test } from "bun:test";
import { ESLint } from "eslint";
import kernelRepositoryRules from "../../../config/kernel-repository-rules.mjs";
import {
  linterForRule,
  syntaxLinter,
  syntaxParser,
  typeAwareRepositoryRules,
} from "../../support/syntax-lint.ts";
import { root } from "../../support/template-lint.ts";

const inOperator =
  'export const has = (value: object) => "toString" in value;\n';

test("the syntax linter refuses a rule that reads types, and names the repair", async () => {
  const linter = new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.ts"],
        languageOptions: {
          parser: syntaxParser,
          parserOptions: { tsconfigRootDir: root },
        },
        plugins: { repository: kernelRepositoryRules },
        rules: { "repository/no-in-operator": "error" },
      },
    ],
  });
  let refusal = "";
  try {
    await linter.lintText(inOperator, { filePath: "scripts/doctor.ts" });
  } catch (error) {
    refusal = error instanceof Error ? error.message : String(error);
  }
  expect(refusal).toContain(
    "A lint rule read type information from the syntax linter, which has none. Repair: add the rule to typeAwareRepositoryRules in tests/support/syntax-lint.ts, so its tests use the typed linter.",
  );
});

test("a rule that reads types gets the typed linter, and any other rule the syntax linter", () => {
  const typed = new ESLint({ cwd: root });
  const syntax = syntaxLinter(root);
  const linterFor = linterForRule(typed, syntax);
  for (const rule of [
    ...typeAwareRepositoryRules,
    "@typescript-eslint/no-unsafe-return",
  ])
    expect(linterFor(rule)).toBe(typed);
  expect(linterFor("repository/no-comments")).toBe(syntax);
});
