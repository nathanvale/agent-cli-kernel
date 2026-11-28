import { commentCases } from "./lint-comment-cases.ts";
import { templateSourceFile } from "./template-lint.ts";

const templateTestFile = "tests/template/doctor/doctor.test.ts";

export const templateSuiteRepairs = [
  ["// Loop over the names.\nexport const a = 1;", "Repair: say this in code"],
  [
    "// @ts-ignore:\nexport const a = 1;",
    "give the reason after the directive",
  ],
  [
    "// This follows an accepted decision.\nexport const a = 1;",
    "cite the decision by its id or ruling date",
  ],
  [
    "// Platform: Avoid collisions when the parser normalizes text.\nexport const a = 1;",
    "name the platform or tool the fact belongs to",
  ],
  [
    "// biome-ignore lint/style/useConst: the fixture needs it\nexport const a = 1;",
    "Biome's linter is off here",
  ],
] as const;

export function templateSuiteRefusalCases(): readonly (readonly [
  string,
  string,
  readonly number[],
])[] {
  const suppressions = [
    "// @ts-expect-error",
    "// @ts-expect-error:",
    "// @ts-ignore",
    "// @ts-ignore:",
    "// @ts-nocheck",
    "// @ts-nocheck:",
    "// @ts-ignore-me",
    "// biome-ignore format:",
    "// biome-ignore-all format:",
  ].map((open) => [templateSourceFile, open, " ", "", true] as const);
  const biomeLint = [
    "// biome-ignore lint/style/useConst:",
    "// biome-ignore lint:",
    "// biome-ignore-all lint/style/useConst:",
    "// biome-ignore-start format:",
    "// biome-ignore-end lint/style/useConst:",
  ].map((open) => [templateSourceFile, open, " ", "", false] as const);
  const fallow = [
    "// fallow-ignore-next-line unused-export",
    "// fallow-ignore-file unused-export",
    "// fallow-ignore unused-export",
  ].map((open) => [templateSourceFile, open, " -- ", "", true] as const);
  const eslintInline = [
    ["/* eslint-disable", " */"],
    ["/* eslint-disable repository/no-comments", " */"],
    ['/* eslint "repository/no-comments": "off"', " */"],
    ["/* global foo", " */"],
    ["/* exported foo", " */"],
    ["console.log(1); // eslint-disable-line", ""],
    ["// eslint-disable-next-line no-console", ""],
    ["// eslint-enable no-console", ""],
  ].flatMap(([open, close]) =>
    [templateSourceFile, templateTestFile].map(
      (path) => [path, open, " -- ", close, false] as const,
    ),
  );
  const reasons = ["", ".", "the fixture needs it"];
  const narration = "\n// Loop over the names because it is clearer.";
  const generated = [
    ...suppressions,
    ...biomeLint,
    ...fallow,
    ...eslintInline,
  ].flatMap(([path, open, separator, close, admits]) =>
    reasons.flatMap((reason) =>
      ["", narration].map((after) => {
        const said = reason === "" ? "" : `${separator}${reason}`;
        const code = `${open}${said}${close}${after}\nexport const a = 1;`;
        const admitted = admits && reason === reasons[2] && after === "";
        const lines = admitted ? [] : close !== "" && after ? [1, 2] : [1];
        return [path, code, lines] as const;
      }),
    ),
  );
  const platform = "Platform: Bun supplies the types used here.";
  const shapes = [
    [(d: string) => `// ${d}`, true],
    [(d: string) => `/* ${d} */`, true],
    [
      (d: string) =>
        `/* ${d}\n   Loop over the names because it is clearer. */`,
    ],
    [(d: string) => `/* ${platform}\n   ${d} */`],
    [(d: string) => `/**\n * ${d}\n */`],
    [(d: string) => `/// ${d}`],
    [(d: string) => `// ${platform}\n/// ${d}`],
    [(d: string) => `// ${platform}\n// ${d}`],
    [(d: string) => `export const b = 1; // ${d}`],
    [(d: string) => `/* ${d} */ export const b = 1;`],
  ] as const;
  const read = [
    "@ts-expect-error the fixture needs it",
    "@ts-ignore the fixture needs it",
    "biome-ignore format: the fixture needs it",
    "fallow-ignore-next-line unused-export -- the fixture needs it",
  ].map((directive) => [directive, true] as const);
  const unread = [
    "biome-ignore lint/style/useConst: the fixture needs it",
    "@ts-skip the fixture needs it",
  ].map((directive) => [directive, false] as const);
  const shapeRefusals = [...read, ...unread].flatMap(([directive, readHere]) =>
    shapes.map(([shape, alone]) => {
      const admitted = readHere && alone === true;
      const code = `${shape(directive)}\nexport const a = 1;`;
      return [templateSourceFile, code, admitted ? [] : [1]] as const;
    }),
  );
  const standalone: readonly (readonly [string, string, readonly number[]])[] =
    [
      [
        templateSourceFile,
        `// @ts-check${narration}\nexport const a = 1;`,
        [1],
      ],
      [
        templateSourceFile,
        "// @ts-check\n// @ts-ignore\nexport const a = 1;",
        [1],
      ],
      [
        templateSourceFile,
        "// Platform: Bun drains spawn pipes.\n// @ts-ignore\nexport const a = 1;",
        [1],
      ],
      [
        templateSourceFile,
        "// global note: bump this when the schema changes\n// TODO remove after the next release\nexport const a = 1;",
        [1],
      ],
      [
        templateSourceFile,
        "// eslint-tolerant hack: keep it\n// TODO remove after the next release\nexport const a = 1;",
        [1],
      ],
      [
        templateSourceFile,
        '/// <reference types="bun" />\nexport const a = 1;',
        [1],
      ],
    ];
  return [
    ...commentCases,
    ...generated,
    ...standalone,
    ...shapeRefusals,
  ].filter(([, , lines]) => lines.length > 0);
}
