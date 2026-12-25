import { ESLint, type Linter } from "eslint";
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
  "A lint rule read type information from the syntax linter, which has none. Repair: add the rule to typeAwareRepositoryRules in tests/support/syntax-lint.ts, so linterForRule gives its tests the typed linter, and pass linterForRule's choice in any test that names the syntax linter itself.";

export const typeReaders = [
  "program",
  "getContextualType",
  "getResolvedSignature",
  "getSymbolAtLocation",
  "getTypeAtLocation",
  "getTypeFromTypeNode",
  "getTypeOfSymbolAtLocation",
] as const;

const parseSyntax: (code: string, options: unknown) => object =
  tseslint.parser.parseForESLint.bind(tseslint.parser);

const syntaxParser = {
  meta: { name: "syntax-lint-parser", version: "1.0.0" },
  parseForESLint(code: string, options: unknown) {
    const parsed = parseSyntax(code, options);
    const given: unknown = Reflect.get(parsed, "services");
    const services: object = Object.assign({}, given);
    for (const reader of typeReaders)
      Object.defineProperty(services, reader, {
        get: () => {
          throw new Error(typesRefused);
        },
      });
    return { ...parsed, services };
  },
};

export function syntaxLinter(
  cwd: string,
  added: readonly Linter.Config[] = [],
): ESLint {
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
      ...added,
    ],
  });
}

export function linterForRule(
  typed: ESLint,
  syntax: ESLint,
): (ruleId: string) => ESLint {
  return (ruleId) => (typeAwareRules.has(ruleId) ? typed : syntax);
}
