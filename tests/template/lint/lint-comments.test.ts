import { expect, test } from "bun:test";
import { ESLint, type Linter } from "eslint";
import tseslint from "typescript-eslint";
import { loadFallowTargets } from "../../../config/comment-directives.mjs";
import kernelRepositoryRuleSet from "../../../config/kernel-repository-rules.mjs";
import templateRuleSet from "../../../config/template-rules.mjs";
import {
  commentCases,
  commentRefusalCases,
  fullCommentMessage,
  fullDirectiveReasonMessage,
  fullDirectiveReasonMessageFor,
  kernelOnlyDirectiveRefusalCases,
  laterLineEslintDirectiveCases,
  nonLetterReasonDirectiveCases,
  supportedFallowTargets,
  templateDirectiveRefusalCases,
  templateProbeSamples,
} from "../../support/lint-comment-cases.ts";
import {
  templateSuiteRefusalCases,
  templateSuiteRepairs,
} from "../../support/lint-comment-template-cases.ts";
import {
  hits,
  messages,
  root,
  syntax,
  templateSourceFile,
} from "../../support/template-lint.ts";

const withExport = (comment: string) => `${comment}\nexport const a = 1;`;

const refusedProseLookalikes = [
  withExport("// eslint-foo bar"),
  withExport("// eslint-disable-foo bar"),
] as const;

const refusedDirectiveLookalikes = [
  withExport(
    "// global state is fine here: resolution runs once.\n// TODO remove the cast once the adapter types land.",
  ),
  withExport("// global state is fine here."),
  withExport("// globals are shared here."),
  withExport("// exported from index."),
  withExport("// eslint is strict here."),
  withExport("// eslint-disable TODO smuggled prose"),
  withExport("// eslint-enable TODO smuggled prose"),
  withExport("/* eslint-disable TODO smuggled prose */"),
  withExport("/* global state is fine here. */"),
  withExport("/* exported from index. */"),
  withExport("/* eslint is strict here. */"),
  withExport("// eslint-disable"),
  withExport("// eslint-enable"),
  withExport("// eslint no-console: off"),
  withExport("// global foo"),
  withExport("// globals foo"),
  withExport("// exported a"),
  withExport("/* globals */"),
  withExport("/* exported */"),
  withExport("// @ts-nocheck"),
  withExport("// @ts-foo bar"),
  withExport("// @ts-expect-errors bar"),
  withExport("// biome-ignore-foo bar"),
  withExport("// fallow-ignore-foo bar"),
  withExport("// @ts-expect-error: bad type\n// TODO remove this cast"),
  withExport("// eslint-disable-next-line no-console\n// TODO remove this"),
  withExport("// biome-ignore format: keep table aligned\n// TODO clean up"),
  withExport(
    "// fallow-ignore-next-line unused-export -- kept for api\n// TODO clean up",
  ),
  withExport("/* @ts-expect-error: bad type\n   TODO remove this */"),
  withExport(
    "/* biome-ignore format: keep table\u2028TODO remove this cast */",
  ),
  withExport(
    "/* biome-ignore format: keep table\u2029TODO remove this cast */",
  ),
  withExport("/* fallow-ignore-next-line is how you hide a finding. */"),
  withExport("// fallow-ignore-next-line is how you hide a finding."),
  withExport("// fallow-ignore unused-export"),
  withExport("// fallow-ignore-next-line unused -- kept for api"),
  withExport("/* @ts-nocheck prose */"),
  withExport("/* @ts-check prose */"),
  withExport("/* @ts-nocheck */"),
  withExport("/* @ts-check */"),
  withExport("// @ts-nocheck prose"),
  withExport("// @ts-check prose"),
  withExport("// biome-ignore format"),
  withExport("// biome-ignore prose without colon"),
  withExport("// biome-ignore-all foo: reason"),
  "export const a = 1; /* fallow-ignore-file -- prose */",
  "/* fallow-ignore-file -- prose */ export const b = 1;",
  "export const a = 1; /* fallow-ignore-next-line unused-export -- prose */",
  "/* fallow-ignore-next-line unused-export -- prose */ export const b = 1;",
  withExport(
    "// biome-ignore lint/remove/thisCast: prose must not become permission",
  ),
  withExport("// biome-ignore lint/fakeGroup: prose"),
  withExport("// biome-ignore lint/style/fakeRule: prose"),
  withExport("// biome-ignore assist/source: prose"),
  withExport("// biome-ignore assist/source/fakeAction: prose"),
  withExport("// biome-ignore lint/style/useConst lint/style/fakeRule: prose"),
  withExport("// biome-ignore lint/style/useConst prose: reason"),
  withExport("// fallow-ignore-next-line this-is-plain-prose"),
  withExport("// fallow-ignore-file this-is-plain-prose"),
  withExport(
    "// fallow-ignore-next-line unused-exports -- plural is not accepted",
  ),
  withExport(
    "// fallow-ignore-next-line unused-optional-dependency -- not parsed by fallow",
  ),
  withExport(
    "// fallow-ignore-next-line unused-optional-deps -- not parsed by fallow",
  ),
  withExport(
    "// fallow-ignore-next-line boundary-coverage -- not parsed by fallow",
  ),
  withExport(
    "// fallow-ignore-next-line boundary-coverage-violations -- wrong alias",
  ),
  withExport(
    "// fallow-ignore-next-line sql-injection -- must use security-sink",
  ),
  withExport(
    "// fallow-ignore-next-line high-complexity -- must use complexity",
  ),
  withExport("// fallow-ignore-next-line unused-export, fake-target -- mixed"),
  withExport("// fallow-ignore-next-line policy-violation:bad -- missing rule"),
  withExport("// fallow-ignore-next-line unused-export --"),
] as const;

const admittedDirectives = [
  withExport("// @ts-expect-error -- lock test"),
  withExport("// @ts-expect-error: lock test"),
  withExport("// @ts-ignore reason"),
  withExport("// @ts-check"),
  withExport("// biome-ignore format: keep table"),
  withExport("// biome-ignore lint/style/useConst: keep binding mutable"),
  withExport(
    "// biome-ignore lint/style/useConst lint/suspicious/noExplicitAny: reason",
  ),
  withExport(
    "// biome-ignore lint/style/useConst(foo) lint/suspicious/noExplicitAny: reason",
  ),
  withExport("// biome-ignore assist/source/organizeImports: preserve order"),
  withExport("// fallow-ignore-next-line -- blanket reason"),
  withExport("// fallow-ignore-next-line complexity -- kept complex"),
  withExport("// fallow-ignore-file complexity -- kept complex"),
  withExport(
    "// fallow-ignore-next-line unused-export, complexity -- combined",
  ),
  withExport(
    "// fallow-ignore-next-line policy-violation:pack/rule -- scoped rule",
  ),
  withExport("// fallow-ignore-next-line unused-export -- kept for api"),
  withExport("// fallow-ignore-file unused-export -- kept for api"),
  withExport("/* fallow-ignore-file unused-export -- kept for api */"),
  withExport("  /* fallow-ignore-next-line unused-export -- kept for api */"),
  ...supportedFallowTargets.map((target) =>
    withExport(`// fallow-ignore-next-line ${target} -- supported`),
  ),
  withExport("// eslint-disable-next-line no-console"),
  withExport(
    "// eslint-disable-next-line @typescript-eslint/consistent-type-assertions",
  ),
  "export const a = 1; // eslint-disable-line no-console",
  withExport("/* eslint-disable */"),
  withExport("/* eslint-enable */"),
  withExport("/* eslint no-console: off */"),
  withExport("/* global foo */"),
  withExport("/* globals foo */"),
  withExport("/* exported a */"),
] as const;

for (const [filePath, code, lines] of commentCases)
  test(`no-comments ${lines.length > 0 ? "refuses" : "admits"} ${JSON.stringify(code)} in ${filePath}`, async () => {
    const found = await hits("no-comments", filePath, code);
    expect(found.map(({ line }) => line)).toEqual([...lines]);
    for (const { message } of found)
      expect(message).toContain(
        "say this in code (a clearer name, a type, a test title, or a lint rule whose message states the constraint), then delete the comment.",
      );
  });

for (const item of commentRefusalCases)
  test(`no-comments refuses a ${item.name} with the template message`, async () => {
    const found = await hits("no-comments", templateSourceFile, item.code);
    expect(found).toHaveLength(1);
    expect(found[0]?.line).toBe(1);
    expect(found[0]?.message).toStartWith(item.problem);
    expect(found[0]?.message).toContain(item.repair);
  });

test("no-comments refuses directive-lookalike prose and trailing lines in template files, and admits exact directives", async () => {
  expect([...loadFallowTargets()].sort()).toEqual([...supportedFallowTargets]);
  for (const code of refusedProseLookalikes) {
    expect(await hits("no-comments", templateSourceFile, code)).toEqual([
      { line: 1, message: fullCommentMessage },
    ]);
  }
  for (const code of refusedDirectiveLookalikes) {
    expect(await hits("no-comments", templateSourceFile, code)).toEqual([
      { line: 1, message: fullDirectiveReasonMessage },
    ]);
  }
  for (const code of admittedDirectives) {
    expect(await hits("no-comments", templateSourceFile, code)).toEqual([]);
  }
});

const inlineDirectivePaths = [
  templateSourceFile,
  "scripts/read-file.ts",
  "tests/template/doctor/doctor.test.ts",
  "config/template-rules.mjs",
  "eslint.config.mjs",
  "kernel/src/addons/menu/index.ts",
  "tests/kernel/lint-rules.test.ts",
  "skills/verify-cli/helper/place.ts",
] as const;

const noInlineMessage = (directive: string) =>
  `'${directive}' has no effect because you have 'noInlineConfig' setting in your config.`;

const inlineDirectiveMembers = [
  ...[
    "/* eslint-disable */",
    "// eslint-disable-next-line repository/no-in-operator -- Hack: silence rule",
    "/* eslint-disable-next-line repository/no-in-operator -- Hack: silence rule */",
    "/* eslint-enable */",
    "/* eslint no-console: off */",
    "/* global x */",
    "/* globals x */",
    "/* globals */",
    "/* exported a */",
    "/* exported */",
  ].map((d) => [withExport(d), noInlineMessage(d)] as const),
  [
    "export const a = 1; // eslint-disable-line no-console",
    noInlineMessage("// eslint-disable-line no-console"),
  ],
  [
    "export const a = 1; /* eslint-disable-line no-console */",
    noInlineMessage("/* eslint-disable-line no-console */"),
  ],
] as const;

const inlineDirectiveLintBound = 60_000;

test(
  "noInlineConfig refuses every inline ESLint directive across all repository paths and keeps rules active",
  async () => {
    for (const filePath of inlineDirectivePaths) {
      for (const [code, expectedMessage] of inlineDirectiveMembers) {
        const found = (await messages(filePath, code, syntax)).filter(
          ({ ruleId }) => ruleId === null,
        );
        expect(found).toEqual([
          { ruleId: null, line: 1, message: expectedMessage },
        ]);
      }
    }
    const planted = await messages(
      "scripts/read-file.ts",
      [
        "export function errorCode(error: unknown): boolean {",
        '  if (typeof error !== "object" || error === null) return false;',
        "  // eslint-disable-next-line repository/no-in-operator -- Hack: silence rule",
        '  return "code" in error;',
        "}",
      ].join("\n"),
    );
    expect(planted.map(({ ruleId, line }) => [ruleId, line])).toEqual([
      [null, 3],
      ["repository/no-in-operator", 4],
    ]);
    expect(
      await messages(
        "scripts/read-file.ts",
        [
          "export function errorCode(error: unknown): boolean {",
          '  if (typeof error !== "object" || error === null) return false;',
          '  return Object.hasOwn(error, "code");',
          "}",
        ].join("\n"),
      ),
    ).toEqual([]);
  },
  inlineDirectiveLintBound,
);

function noCommentsLinter(
  plugin: typeof templateRuleSet | typeof kernelRepositoryRuleSet,
  ruleConfig: Linter.RuleEntry,
  noInlineConfig = false,
) {
  return new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.ts"],
        languageOptions: { parser: tseslint.parser },
        linterOptions: { noInlineConfig },
        plugins: { repository: plugin },
        rules: { "repository/no-comments": ruleConfig },
      },
    ],
  });
}

async function lintMessages(linter: ESLint, filePath: string, code: string) {
  const [result] = await linter.lintText(code, { filePath });
  return (result?.messages ?? []).map(({ ruleId, line, message }) => ({
    ruleId,
    line,
    message,
  }));
}

async function noCommentsHits(filePath: string, code: string) {
  return (await messages(filePath, code, syntax)).filter(
    ({ ruleId }) => ruleId === "repository/no-comments",
  );
}

for (const item of templateDirectiveRefusalCases)
  test(`no-comments refuses template directive case: ${item.name}`, async () => {
    expect(await noCommentsHits(templateSourceFile, item.code)).toEqual([
      {
        ruleId: "repository/no-comments",
        line: 1,
        message: fullDirectiveReasonMessage,
      },
    ]);
  });

for (const item of kernelOnlyDirectiveRefusalCases)
  test(`no-comments keeps kernel-only refusal: ${item.name}`, async () => {
    expect(await noCommentsHits(templateSourceFile, item.code)).toEqual([
      {
        ruleId: "repository/no-comments",
        line: 1,
        message: fullDirectiveReasonMessage,
      },
    ]);
  });

async function assertBiomeLintCase(
  disallowed: ESLint,
  allowed: ESLint,
  code: string,
) {
  expect(await lintMessages(disallowed, templateSourceFile, code)).toEqual([
    {
      ruleId: "repository/no-comments",
      line: 1,
      message: fullDirectiveReasonMessageFor(false),
    },
  ]);

  expect(await lintMessages(allowed, templateSourceFile, code)).toEqual([]);
}

test("no-comments enforces allowBiomeLint option for Biome lint ignores", async () => {
  const biomeLintCases = [
    "// biome-ignore lint/style/useConst: the fixture needs it\nexport let a = 1;",
    "// biome-ignore lint: the fixture needs it\nexport let a = 1;",
    "// biome-ignore format lint/style/useConst: the fixture needs it\nexport let a = 1;",
    "// biome-ignore parse: the fixture needs it\nexport const a = 1;",
    "// biome-ignore assist/source/organizeImports: the fixture needs it\nexport const a = 1;",
    "// biome-ignore-start format: the fixture needs it\nexport const a = 1;",
    "// biome-ignore-end format: the fixture needs it\nexport const a = 1;",
  ];
  const biomeFormat =
    "// biome-ignore format: the fixture needs it\nexport const a = 1;";
  const malformedBiomeLint =
    "// biome-ignore lint/style/useConst:\nexport let a = 1;";

  for (const plugin of [templateRuleSet, kernelRepositoryRuleSet]) {
    const disallowed = noCommentsLinter(plugin, [
      "error",
      { allowBiomeLint: false },
    ]);
    const allowed = noCommentsLinter(plugin, [
      "error",
      { allowBiomeLint: true },
    ]);
    for (const code of biomeLintCases) {
      await assertBiomeLintCase(disallowed, allowed, code);
    }
    expect(
      await lintMessages(disallowed, templateSourceFile, biomeFormat),
    ).toEqual([]);
    expect(
      await lintMessages(allowed, templateSourceFile, biomeFormat),
    ).toEqual([]);
    expect(
      await lintMessages(allowed, templateSourceFile, malformedBiomeLint),
    ).toEqual([
      {
        ruleId: "repository/no-comments",
        line: 1,
        message: fullDirectiveReasonMessageFor(true),
      },
    ]);
  }
});

test("no-comments checks every line of a comment block for directives", async () => {
  const mixedBlocks = [
    "// Platform: Bun drains spawn pipes.\n// @ts-ignore the fixture needs it\nexport const a = 1;",
    "/* Platform: Bun drains spawn pipes.\n   @ts-ignore the fixture needs it */\nexport const a = 1;",
    "// Platform: Bun drains spawn pipes.\n/// @ts-ignore the fixture needs it\nexport const a = 1;",
    ...laterLineEslintDirectiveCases,
  ];
  for (const code of mixedBlocks) {
    expect(await noCommentsHits(templateSourceFile, code)).toEqual([
      {
        ruleId: "repository/no-comments",
        line: 1,
        message: fullDirectiveReasonMessage,
      },
    ]);
  }
});

test("no-comments refuses directive reasons with no letters", async () => {
  for (const code of nonLetterReasonDirectiveCases) {
    expect(await noCommentsHits(templateSourceFile, code)).toEqual([
      {
        ruleId: "repository/no-comments",
        line: 1,
        message: fullDirectiveReasonMessage,
      },
    ]);
  }
});

const invalidNoCommentsConfigs: readonly [string, Linter.RuleEntry, string][] =
  [
    [
      "missing option",
      "error",
      'Key "rules": Key "repository/no-comments":\n\tValue [] should NOT have fewer than 1 items.\n',
    ],
    [
      "empty option tuple",
      ["error"],
      'Key "rules": Key "repository/no-comments":\n\tValue [] should NOT have fewer than 1 items.\n',
    ],
    [
      "extra option object",
      ["error", { allowBiomeLint: true }, {}],
      'Key "rules": Key "repository/no-comments":\n\tValue [{"allowBiomeLint":true},{}] should NOT have more than 1 items.\n',
    ],
    [
      "empty object",
      ["error", {}],
      'Key "rules": Key "repository/no-comments":\n\tValue {} should have required property \'allowBiomeLint\'.\n',
    ],
    [
      "non-boolean allowBiomeLint",
      ["error", { allowBiomeLint: "yes" }],
      'Key "rules": Key "repository/no-comments":\n\tValue "yes" should be boolean.\n',
    ],
    [
      "null allowBiomeLint",
      ["error", { allowBiomeLint: null }],
      'Key "rules": Key "repository/no-comments":\n\tValue null should be boolean.\n',
    ],
    [
      "extra key",
      ["error", { allowBiomeLint: true, extra: true }],
      'Key "rules": Key "repository/no-comments":\n\tValue {"allowBiomeLint":true,"extra":true} should NOT have additional properties.\n\t\tUnexpected property "extra". Expected properties: "allowBiomeLint".\n',
    ],
  ];

for (const [label, ruleConfig, expectedMessage] of invalidNoCommentsConfigs)
  test(`no-comments refuses malformed allowBiomeLint option: ${label}`, () => {
    const configured = noCommentsLinter(templateRuleSet, ruleConfig);
    return expect(
      configured.lintText("export const value = 1;", {
        filePath: templateSourceFile,
      }),
    ).rejects.toThrow(expectedMessage);
  });

test("no-comments matches template probe verdicts under allowBiomeLint: false", async () => {
  const linter = noCommentsLinter(templateRuleSet, [
    "error",
    { allowBiomeLint: false },
  ]);
  for (const [code, verdict, expectedMessage] of templateProbeSamples) {
    const found = await lintMessages(linter, templateSourceFile, code);
    if (verdict === "REFUSED") {
      expect(found).toEqual([
        {
          ruleId: "repository/no-comments",
          line: 1,
          message: expectedMessage,
        },
      ]);
    } else {
      expect(found).toEqual([]);
    }
  }
});

test("no-comments refuses every case the template refuses under allowBiomeLint: false and noInlineConfig: true", async () => {
  const linter = noCommentsLinter(
    templateRuleSet,
    ["error", { allowBiomeLint: false }],
    true,
  );
  for (const [filePath, code, lines] of templateSuiteRefusalCases()) {
    const found = await lintMessages(linter, filePath, code);
    expect([...new Set(found.map(({ line }) => line))]).toEqual([...lines]);
    for (const { ruleId } of found) {
      expect(ruleId === "repository/no-comments" || ruleId === null).toBe(true);
    }
  }
  for (const [code, repair] of templateSuiteRepairs) {
    const found = await lintMessages(linter, templateSourceFile, code);
    expect(found).toHaveLength(1);
    expect(found[0]?.ruleId).toBe("repository/no-comments");
    expect(found[0]?.line).toBe(1);
    expect(found[0]?.message).toContain(repair);
  }
  expect(
    await lintMessages(
      linter,
      templateSourceFile,
      "/* eslint-disable */\nexport const a = 1;",
    ),
  ).toEqual([
    {
      ruleId: null,
      line: 1,
      message: noInlineMessage("/* eslint-disable */"),
    },
  ]);
});
