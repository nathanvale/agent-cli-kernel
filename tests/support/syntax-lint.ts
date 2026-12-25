import { ESLint } from "eslint";
import tseslint from "typescript-eslint";

export const typeAwareRepositoryRules = [
  "repository/cause-literal-owner",
  "repository/no-in-operator",
] as const;

const typeAwareRules: ReadonlySet<string> = new Set([
  ...typeAwareRepositoryRules,
  ...Object.keys(tseslint.configs.disableTypeChecked.rules ?? {}),
]);

const typesRefused =
  "A lint rule read type information from the syntax linter, which has none. Repair: add the rule to typeAwareRepositoryRules in tests/support/syntax-lint.ts, so its tests use the typed linter.";

const parseSyntax: (code: string, options: unknown) => object =
  tseslint.parser.parseForESLint.bind(tseslint.parser);

export const syntaxParser = {
  meta: { name: "syntax-lint-parser", version: "1.0.0" },
  parseForESLint(code: string, options: unknown) {
    const parsed = parseSyntax(code, options);
    const services: unknown = Reflect.get(parsed, "services");
    return {
      ...parsed,
      services: Object.defineProperty(Object.assign({}, services), "program", {
        get: () => {
          throw new Error(typesRefused);
        },
      }),
    };
  },
};

export function syntaxLinter(cwd: string): ESLint {
  return new ESLint({
    cwd,
    overrideConfig: [
      {
        files: ["**/*.{ts,mts,cts}"],
        languageOptions: {
          parser: syntaxParser,
          parserOptions: { projectService: false },
        },
        rules: Object.fromEntries(
          [...typeAwareRules].map((rule) => [rule, "off"] as const),
        ),
      },
    ],
  });
}

export function linterForRule(
  typed: ESLint,
  syntax: ESLint,
): (ruleId: string) => ESLint {
  return (ruleId) => (typeAwareRules.has(ruleId) ? typed : syntax);
}
