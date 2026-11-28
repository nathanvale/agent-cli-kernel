import { expect, test } from "bun:test";
import { ESLint, type Linter } from "eslint";
import tseslint from "typescript-eslint";
import { loadFallowTargets } from "../../../config/comment-directives.mjs";
import kernelRepositoryRuleSet from "../../../config/kernel-repository-rules.mjs";
import templateRuleSet from "../../../config/template-rules.mjs";
import {
  commentCases,
  commentRefusalCases,
  directiveReasonProblem,
  directiveReasonRepair,
  fullCommentMessage,
  fullDirectiveReasonMessage,
  kernelOnlyDirectiveRefusalCases,
  supportedFallowTargets,
  templateDirectiveRefusalCases,
  templateProbeSamples,
} from "../../support/lint-comment-cases.ts";
import {
  hits,
  messages,
  root,
  templateSourceFile,
} from "../../support/template-lint.ts";

const withExport = (comment: string) => `${comment}\nexport const a = 1;`;

const refusedProseLookalikes = [
  withExport(
    "// global state is fine here: resolution runs once.\n// TODO remove the cast once the adapter types land.",
  ),
  withExport("// global state is fine here."),
  withExport("// globals are shared here."),
  withExport("// exported from index."),
  withExport("// eslint is strict here."),
  withExport("// eslint-disable TODO smuggled prose"),
  withExport("// eslint-enable TODO smuggled prose"),
  withExport("// eslint-foo bar"),
  withExport("// eslint-disable-foo bar"),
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
] as const;

const refusedDirectiveLookalikes = [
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
  withExport("// @ts-nocheck"),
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
        const found = (await messages(filePath, code)).filter(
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
) {
  return new ESLint({
    cwd: root,
    overrideConfigFile: true,
    overrideConfig: [
      {
        files: ["**/*.ts"],
        languageOptions: { parser: tseslint.parser },
        plugins: { repository: plugin },
        rules: { "repository/no-comments": ruleConfig },
      },
    ],
  });
}

for (const item of templateDirectiveRefusalCases)
  test(`no-comments refuses template directive case: ${item.name}`, async () => {
    const found = await hits("no-comments", templateSourceFile, item.code);
    expect(found).toHaveLength(1);
    expect(found[0]?.line).toBe(1);
    expect(found[0]?.message).toStartWith(directiveReasonProblem);
    expect(found[0]?.message).toContain(`Repair: ${directiveReasonRepair}`);
  });

for (const item of kernelOnlyDirectiveRefusalCases)
  test(`no-comments keeps kernel-only refusal: ${item.name}`, async () => {
    const found = await hits("no-comments", templateSourceFile, item.code);
    expect(found).toHaveLength(1);
    expect(found[0]?.line).toBe(1);
    expect(found[0]?.message).toStartWith(directiveReasonProblem);
    expect(found[0]?.message).toContain(`Repair: ${directiveReasonRepair}`);
  });

async function assertBiomeLintCase(
  disallowed: ESLint,
  allowed: ESLint,
  code: string,
) {
  const [refused] = await disallowed.lintText(code, {
    filePath: templateSourceFile,
  });
  expect(refused?.messages).toHaveLength(1);
  expect(refused?.messages[0]?.line).toBe(1);
  expect(refused?.messages[0]?.message).toStartWith(directiveReasonProblem);
  expect(refused?.messages[0]?.message).toContain(
    `Repair: ${directiveReasonRepair}`,
  );

  const [admitted] = await allowed.lintText(code, {
    filePath: templateSourceFile,
  });
  expect(admitted?.messages ?? []).toEqual([]);
}

test("no-comments enforces allowBiomeLint option for Biome lint ignores", async () => {
  const biomeLintCases = [
    "// biome-ignore lint/style/useConst: the fixture needs it\nexport let a = 1;",
    "// biome-ignore lint: the fixture needs it\nexport let a = 1;",
    "// biome-ignore format lint/style/useConst: the fixture needs it\nexport let a = 1;",
  ];
  const biomeFormat =
    "// biome-ignore format: the fixture needs it\nexport const a = 1;";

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
    const [formatWhenOff] = await disallowed.lintText(biomeFormat, {
      filePath: templateSourceFile,
    });
    expect(formatWhenOff?.messages ?? []).toEqual([]);
    const [formatWhenOn] = await allowed.lintText(biomeFormat, {
      filePath: templateSourceFile,
    });
    expect(formatWhenOn?.messages ?? []).toEqual([]);
  }
});

test("no-comments checks every line of a comment block for directives", async () => {
  const mixedBlocks = [
    "// Platform: Bun drains spawn pipes.\n// @ts-ignore the fixture needs it\nexport const a = 1;",
    "/* Platform: Bun drains spawn pipes.\n   @ts-ignore the fixture needs it */\nexport const a = 1;",
    "// Platform: Bun drains spawn pipes.\n/// @ts-ignore the fixture needs it\nexport const a = 1;",
  ];
  for (const code of mixedBlocks) {
    const found = await hits("no-comments", templateSourceFile, code);
    expect(found).toHaveLength(1);
    expect(found[0]?.line).toBe(1);
    expect(found[0]?.message).toStartWith(directiveReasonProblem);
    expect(found[0]?.message).toContain(`Repair: ${directiveReasonRepair}`);
  }
});

test("no-comments matches template probe verdicts under allowBiomeLint: false", async () => {
  const linter = noCommentsLinter(templateRuleSet, [
    "error",
    { allowBiomeLint: false },
  ]);
  const actual = [];
  for (const [code] of templateProbeSamples) {
    const [result] = await linter.lintText(code, {
      filePath: templateSourceFile,
    });
    actual.push([
      code,
      (result?.messages.length ?? 0) > 0 ? "REFUSED" : "admitted",
    ]);
  }
  expect(actual).toEqual(
    templateProbeSamples.map(([code, verdict]) => [code, verdict]),
  );
});
