import { expect, test } from "bun:test";
import { ESLint } from "eslint";
import {
  linterForRule,
  syntaxLinter,
  typeAwareRepositoryRules,
  typeReaders,
} from "../../support/syntax-lint.ts";
import { root } from "../../support/template-lint.ts";

const refusal =
  "A lint rule read type information from the syntax linter, which has none. Repair: add the rule to typeAwareRepositoryRules in tests/support/syntax-lint.ts, so linterForRule gives its tests the typed linter, and pass linterForRule's choice in any test that names the syntax linter itself.";

async function refusalFrom(linter: ESLint): Promise<string> {
  try {
    await linter.lintText(
      'export const has = (value: object) => "toString" in value;\n',
      { filePath: "scripts/doctor.ts" },
    );
  } catch (error) {
    return error instanceof Error ? error.message : String(error);
  }
  return "the syntax linter did not refuse";
}

test("the syntax linter refuses a repository rule that reads types, and names the repair", async () => {
  const linter = syntaxLinter(root, [
    { files: ["**/*.ts"], rules: { "repository/no-in-operator": "error" } },
  ]);
  expect(await refusalFrom(linter)).toContain(refusal);
});

for (const reader of typeReaders)
  test(`the syntax linter refuses a rule that reads ${reader}`, async () => {
    const linter = syntaxLinter(root, [
      {
        files: ["**/*.ts"],
        plugins: {
          probe: {
            rules: {
              reads: {
                create({ sourceCode }) {
                  const services: unknown = Reflect.get(
                    sourceCode,
                    "parserServices",
                  );
                  if (typeof services === "object" && services !== null)
                    Reflect.get(services, reader);
                  return {};
                },
              },
            },
          },
        },
        rules: { "probe/reads": "error" },
      },
    ]);
    expect(await refusalFrom(linter)).toContain(refusal);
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
