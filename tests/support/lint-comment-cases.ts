import { templateSourceFile } from "./template-lint.ts";

export const supportedFallowTargets = [
  "absent-component-prop",
  "absent-component-props",
  "added-dependency",
  "added-suppression",
  "boundary-call-violation",
  "boundary-call-violations",
  "boundary-calls",
  "boundary-violation",
  "catalog",
  "circular-dependencies",
  "circular-dependency",
  "code-duplication",
  "complexity",
  "constant-parameter",
  "constant-parameters",
  "coverage-gaps",
  "css-broken-reference",
  "css-dead-surface",
  "css-duplicate-block",
  "css-selector-complexity",
  "css-token-drift",
  "deprecated-export-in-use",
  "dev-dependency-in-production",
  "diverged-clone-sibling",
  "duplicate-export",
  "duplicate-export-alias",
  "duplicate-export-aliases",
  "duplicate-prop-shape",
  "duplicate-prop-shapes",
  "dynamic-segment-name-conflict",
  "dynamic-segment-name-conflicts",
  "empty-catalog",
  "empty-catalog-group",
  "empty-catalog-groups",
  "feature-flag",
  "invalid-client-export",
  "invalid-client-exports",
  "misconfigured-dependency-override",
  "misconfigured-dependency-overrides",
  "misconfigured-override",
  "misconfigured-overrides",
  "misplaced-directive",
  "misplaced-directives",
  "missing-suppression-reason",
  "missing-suppression-reasons",
  "mixed-client-server-barrel",
  "mixed-client-server-barrels",
  "package-cycle",
  "package-cycles",
  "policy-violation",
  "policy-violations",
  "private-type-leak",
  "prop-drilling",
  "re-export-cycle",
  "re-export-cycles",
  "reexport-cycle",
  "reexport-cycles",
  "route-collision",
  "route-collisions",
  "security-client-server-leak",
  "security-sink",
  "stale-suppression",
  "test-only-branch",
  "test-only-dependency",
  "thin-wrapper",
  "thin-wrappers",
  "type-only-dependency",
  "unlisted-binary",
  "unlisted-dependency",
  "unproduced-catch-tag",
  "unproduced-catch-tags",
  "unprovided-inject",
  "unprovided-injects",
  "unrendered-component",
  "unrendered-components",
  "unresolved-catalog",
  "unresolved-catalog-reference",
  "unresolved-catalog-references",
  "unresolved-import",
  "unused-catalog-entries",
  "unused-catalog-entry",
  "unused-class-member",
  "unused-component-emit",
  "unused-component-emits",
  "unused-component-input",
  "unused-component-inputs",
  "unused-component-output",
  "unused-component-outputs",
  "unused-component-prop",
  "unused-component-props",
  "unused-dependency",
  "unused-dependency-override",
  "unused-dependency-overrides",
  "unused-dev-dependencies",
  "unused-dev-dependency",
  "unused-dev-deps",
  "unused-effect-layer",
  "unused-effect-layers",
  "unused-enum-member",
  "unused-export",
  "unused-file",
  "unused-load-data-key",
  "unused-load-data-keys",
  "unused-namespace-member",
  "unused-namespace-members",
  "unused-override",
  "unused-overrides",
  "unused-server-action",
  "unused-server-actions",
  "unused-store-member",
  "unused-store-members",
  "unused-svelte-event",
  "unused-svelte-events",
  "unused-tagged-error",
  "unused-tagged-errors",
  "unused-type",
  "weakened-tests",
] as const;

export const commentCases = [
  [templateSourceFile, "// Loop over the names.\nexport const a = 1;", [1]],
  [
    templateSourceFile,
    "// A workaround until the parser is fixed:\n// it drops the last token.\nexport const a = 1;",
    [1],
  ],
  [
    "tests/template/doctor/doctor.test.ts",
    "/* Narration */ export const a = 1;",
    [1],
  ],
  [
    templateSourceFile,
    "/** Adds one. */\nexport const add = (n: number) => n + 1;",
    [1],
  ],
  [
    templateSourceFile,
    "// Note.\n// Platform: Bun drains spawn pipes.\nexport const a = 1;",
    [1],
  ],
  [templateSourceFile, "export const a = 1; // trailing narration", [1]],
  [
    templateSourceFile,
    "// Note.\n// SAFETY: the parser checked the shape.\nconst x = y as Foo;",
    [1],
  ],
  [templateSourceFile, "// SAFETY:\nconst x = y as Foo;", [1]],
  [templateSourceFile, "// SAFETY: nothing here is cast.\nconst x = y;", [1]],
  [
    templateSourceFile,
    "// SAFETY: a const assertion needs no proof.\nconst x = y as const;",
    [1],
  ],
  [
    templateSourceFile,
    "// SAFETY: a blank line detaches this from the cast.\n\nconst x = y as Foo;",
    [1],
  ],
  [
    templateSourceFile,
    "const a = 1; // SAFETY: trailing the previous line.\nconst x = y as Foo;",
    [1],
  ],
  [
    templateSourceFile,
    "// SAFETY: the cast is two statements down.\nconst a = 1;\nconst x = y as Foo;",
    [1],
  ],
  [
    templateSourceFile,
    "// platform: lower case is not the marker\nexport const a = 1;",
    [1],
  ],
  [
    templateSourceFile,
    "// Platform: Avoid collisions even when the parser normalizes escaped literal text.\nexport const a = 1;",
    [1],
  ],
  [
    templateSourceFile,
    "// Platform: Resolved, so fileSeparation judges real directories.\nexport const a = 1;",
    [1],
  ],
  [
    templateSourceFile,
    "// Platform: the lint-view parser overflows its stack\n// on deep nesting.\nexport const a = 1;",
    [1],
  ],
  [
    templateSourceFile,
    "// This follows an accepted decision.\nexport const a = 1;",
    [1],
  ],
  [
    templateSourceFile,
    "// The station (accepted decisions of 17:06 and 17:24, form H)\n// declares the ruled words.\nexport const a = 1;",
    [1],
  ],
  [
    templateSourceFile,
    "// Accepted decision (Nathan, in chat): keep the loop.\nexport const a = 1;",
    [1],
  ],
  [
    templateSourceFile,
    "// Platform: Bun drains spawn pipes.\nexport const a = 1;",
    [],
  ],
  [
    templateSourceFile,
    "// Platform: EPERM is another user's live process; only ESRCH\n// proves it is gone.\nexport const a = 1;",
    [],
  ],
  [
    templateSourceFile,
    "// Platform: <sys/file.h> LOCK_EX LOCK_NB\nexport const a = 1;",
    [],
  ],
  [
    templateSourceFile,
    "// Platform: A Map keeps names such as __proto__ as data.\nexport const a = 1;",
    [],
  ],
  [
    templateSourceFile,
    "// Platform: Every object type resolves the Object.prototype members.\nexport const a = 1;",
    [],
  ],
  [
    templateSourceFile,
    "// Platform: existsSync follows a symlink; lstatSync reads the link.\nexport const a = 1;",
    [],
  ],
  [
    templateSourceFile,
    "// Platform: a write follows a symbolic link at the path.\nexport const a = 1;",
    [],
  ],
  [
    templateSourceFile,
    "// Platform: Both compilers skip type checking when a file fails to parse.\nexport const a = 1;",
    [],
  ],
  [
    templateSourceFile,
    "// Interface: a host passes the descriptor\n// to contractFor.\nexport const a = 1;",
    [],
  ],
  [
    "tests/template/doctor/doctor.test.ts",
    "// The accepted\n// decision N4a keeps the line on stdout.\nexport const a = 1;",
    [],
  ],
  [
    templateSourceFile,
    "// Accepted decision (Nathan, 19 November 2026, 12:08 AEDT): at most\n// 64 moves per hold.\nexport const a = 1;",
    [],
  ],
  [
    templateSourceFile,
    "// Accepted decision (Command Contract 3 question 4): the summary is\n// any proof the add-on issued.\nexport const a = 1;",
    [],
  ],
  [
    templateSourceFile,
    "// O_CLOEXEC is set here (accepted decision BN-03).\nexport const a = 1;",
    [],
  ],
  [
    templateSourceFile,
    "// eslint-disable-next-line no-console\nconsole.log(1);",
    [],
  ],
  [
    templateSourceFile,
    "// SAFETY: the parser checked the shape.\nconst x = y as Foo;",
    [],
  ],
  [
    templateSourceFile,
    "export function f(y: unknown) {\n  // SAFETY: the caller passes a Foo.\n  return y as Foo;\n}",
    [],
  ],
  [
    templateSourceFile,
    "// SAFETY: the parser checked the shape.\nexport const x = y as Foo;",
    [],
  ],
  [
    templateSourceFile,
    "// SAFETY: the parser checked the shape,\n// so every key is present.\nconst x = y as Foo;",
    [],
  ],
  [
    templateSourceFile,
    "// SAFETY: the cast sits in the second argument.\nconsole.log(1, y as Foo);",
    [],
  ],
  [
    templateSourceFile,
    'export const text = "// not a comment";\nexport const tpl = `/* nor this */`;',
    [],
  ],
] as const;

export const commentRefusalCases = [
  {
    name: "Platform: comment naming no platform or tool",
    code: "// Platform: Avoid collisions when the parser normalizes text.\nexport const a = 1;",
    problem:
      "This Platform: comment names no platform or tool to check it against.",
    repair:
      "Repair: name the platform or tool the fact belongs to (for example Bun, git, macOS, Linux, POSIX, TypeScript or a JavaScript built-in such as Map); if the fact is about this repository's own code, ",
  },
  {
    name: "accepted decision comment citing no id or ruling date",
    code: "// This follows an accepted decision.\nexport const a = 1;",
    problem: "This comment names an accepted decision but cites none.",
    repair:
      "Repair: cite the decision by its id or ruling date right after the words (accepted decision N4a, or Accepted decision (Nathan, 19 November 2026, 12:08 AEDT), or Accepted decision (Command Contract 3 question 4)); if no ruling exists, ",
  },
] as const;

const directiveReasonProblem =
  "Without its exact form, its own line and a reason in words, nobody can tell whether this directive holds.";

const directiveReasonRepair = (allowBiomeLint: boolean) =>
  `give the reason after the directive, alone on its line (fallow-ignore-next-line kind -- reason, @ts-expect-error reason, ${
    allowBiomeLint
      ? "biome-ignore format: reason, biome-ignore lint/...: reason"
      : "biome-ignore format: reason; Biome's linter is off here, so delete biome-ignore lint"
  }) or fix what it suppresses and `;

const commentBody =
  "Keep a comment only when its first word is Platform: (behaviour of a runtime, operating system or tool this repository cannot change) or Interface: (a public contract the types cannot state), or when it cites an accepted decision (AGENTS.md, Authority), or when it opens with SAFETY: and a justification, on its own lines directly above the statement that holds a type cast (as T, not as const).";
const commentTail =
  "say this in code (a clearer name, a type, a test title, or a lint rule whose message states the constraint), then delete the comment.";

export const fullCommentMessage = `A comment reads as permission, and the next agent builds on it. ${commentBody} Repair: ${commentTail}`;

export const fullDirectiveReasonMessageFor = (allowBiomeLint: boolean) =>
  `${directiveReasonProblem} ${commentBody} Repair: ${directiveReasonRepair(allowBiomeLint)}${commentTail}`;

export const fullDirectiveReasonMessage = fullDirectiveReasonMessageFor(true);

export const templateDirectiveRefusalCases = [
  {
    name: "bare @ts-ignore",
    code: "// @ts-ignore\nexport const a = 1;",
  },
  {
    name: "bare @ts-expect-error",
    code: "// @ts-expect-error\nexport const a = 1;",
  },
  {
    name: "Fallow ignore with no -- reason",
    code: "// fallow-ignore-next-line unused-export\nexport const a = 1;",
  },
  {
    name: "directive trailing code",
    code: "export const b = 1; // @ts-ignore the fixture needs it",
  },
  {
    name: "directive on a later line of a comment block",
    code: "// Platform: Bun drains spawn pipes.\n// @ts-ignore the fixture needs it\nexport const a = 1;",
  },
] as const;

export const laterLineEslintDirectiveCases = [
  "// Platform: Bun drains spawn pipes.\n// eslint-disable\nexport const a = 1;",
  "// Platform: Bun drains spawn pipes.\n// eslint-enable\nexport const a = 1;",
  "// Platform: Bun drains spawn pipes.\n// global foo\nexport const a = 1;",
  "// Platform: Bun drains spawn pipes.\n// exported foo\nexport const a = 1;",
  "/* Platform: Bun drains spawn pipes.\n * eslint-disable-next-line no-console\n */\nexport const a = 1;",
  "/* Platform: Bun drains spawn pipes.\n   eslint-disable no-console */\nexport const a = 1;",
] as const;

export const nonLetterReasonDirectiveCases = [
  "// @ts-ignore .\nexport const a = 1;",
  "// @ts-ignore:\nexport const a = 1;",
  "// fallow-ignore-next-line unused-export -- .\nexport const a = 1;",
  "// biome-ignore format: .\nexport const a = 1;",
  "// biome-ignore format: 123\nexport const a = 1;",
] as const;

export const kernelOnlyDirectiveRefusalCases = [
  {
    name: "@ts-nocheck with trailing reason",
    code: "// @ts-nocheck: reason\nexport const a = 1;",
  },
  {
    name: "@ts-ignore-me lookalike",
    code: "// @ts-ignore-me reason\nexport const a = 1;",
  },
  {
    name: "bare fallow-ignore without scope",
    code: "// fallow-ignore unused-export -- reason\nexport const a = 1;",
  },
] as const;

export const templateProbeSamples = [
  [
    "// @ts-ignore\nexport const a = 1;",
    "REFUSED",
    fullDirectiveReasonMessageFor(false),
  ],
  [
    "// @ts-expect-error\nexport const a = 1;",
    "REFUSED",
    fullDirectiveReasonMessageFor(false),
  ],
  [
    "// fallow-ignore-next-line unused-export\nexport const a = 1;",
    "REFUSED",
    fullDirectiveReasonMessageFor(false),
  ],
  [
    "export const b = 1; // @ts-ignore the fixture needs it",
    "REFUSED",
    fullDirectiveReasonMessageFor(false),
  ],
  [
    "// biome-ignore lint/style/useConst: the fixture needs it\nexport let a = 1;",
    "REFUSED",
    fullDirectiveReasonMessageFor(false),
  ],
  [
    "// Platform: Bun drains spawn pipes.\n// @ts-ignore\nexport const a = 1;",
    "REFUSED",
    fullDirectiveReasonMessageFor(false),
  ],
  ["// Platform: Bun drains spawn pipes.\nexport const a = 1;", "admitted", ""],
  ["// just a note\nexport const a = 1;", "REFUSED", fullCommentMessage],
] as const;
