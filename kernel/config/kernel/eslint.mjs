import js from "@eslint/js";
import tseslint from "typescript-eslint";
import { readFileSync } from "node:fs";
import { isAbsolute, resolve } from "node:path";
import kernelRules, { holdsKernelSource } from "./eslint-rules.mjs";

const stateFactoryProperty = {
  property: "stateAddon",
  message: "Only the state add-on folder may author the state add-on factory.",
};
const loggingImports = {
  group: [
    "@logtape/*",
    "pino",
    "pino-*",
    "winston",
    "winston-*",
    "bunyan",
    "log4js",
    "loglevel",
    "consola",
    "signale",
  ],
  message: "Only the diagnostics add-on imports a logging library.",
};
const logTapePackages = {
  group: [
    ...loggingImports.group.filter((name) => name !== "@logtape/*"),
    "@logtape/*",
    "!@logtape/logtape",
    "!@logtape/redaction",
  ],
};
const stateIndexOnly = {
  regex: "(?:^|/)addons/state/(?!index\\.(?:ts|mts|cts)$)",
  message:
    "Code outside the state add-on imports it through its public index only; its fixture and internals are test-only or internal.",
};
const fileLockStateReach = {
  regex: "(?:^|/)addons/state/(?!(?:index|qualification)\\.(?:ts|mts|cts)$)",
  message:
    "Code outside the state add-on imports it through its public index only; shared/file-lock.ts also reaches addons/state/qualification.ts.",
};
const kernelIndexOnly = {
  regex: "(?:^|/)kernel/(?!index\\.(?:ts|mts|cts)$)",
  message:
    "Code outside the kernel imports the kernel through its public index only.",
};
const terminalStatusReach = {
  regex: "(?:^|/)kernel/(?!(?:index|terminal-status)\\.(?:ts|mts|cts)$)",
  message:
    "Code outside the kernel imports the kernel through its public index only; the menu and diagnostics add-ons also reach the terminal status registry, kernel/terminal-status.ts.",
};
const testingReach = {
  regex:
    "(?:^|/)kernel/(?!(?:index|lifecycle|recorded-host)\\.(?:ts|mts|cts)$)",
  message:
    "Code outside the kernel imports the kernel through its public index only; shared/testing.ts also reaches kernel/lifecycle.ts and kernel/recorded-host.ts.",
};
const testImports = { group: ["**/tests/**"] };
const childProcessImports = {
  group: ["node:child_process", "child_process"],
  allowTypeImports: true,
};
const ffiMessage =
  "bun:ffi belongs only to the state add-on's linux-flock.ts and darwin-system.ts, and the shared linux-broker-ffi.ts and file-lock.ts.";
const ffiPath = { name: "bun:ffi", message: ffiMessage };
const ffiImport = {
  selector:
    "ImportExpression:matches([source.value='bun:ffi'], [source.quasis.0.value.cooked='bun:ffi'])",
  message: ffiMessage,
};
const literalMessage =
  "Code outside the kernel and the state add-on imports them through their public index only, by a literal specifier: no computed or template-literal import(), require, createRequire or import.meta.require.";
const canonicalMessage =
  "Code outside the kernel and the state add-on imports them through their public index only, spelled canonically: no doubled slash, no leading ./ before .., and no . or .. segment inside a path.";
const reachability = [
  {
    selector: "ImportExpression:not([source.type='Literal'])",
    message: literalMessage,
  },
  {
    selector:
      ":matches(CallExpression[callee.name='require'], CallExpression[callee.name='createRequire'], MemberExpression[object.type='MetaProperty'][property.name='require'])",
    message: literalMessage,
  },
  {
    selector:
      "ImportExpression[source.value=/\\x2f\\x2f|\\x2f[.]\\x2f|^[.]\\x2f[.][.]\\x2f/]",
    message: canonicalMessage,
  },
  {
    selector:
      "ImportExpression[source.value=/^[.][.]\\x2fstate\\x2f(?!index[.](ts|mts|cts)$)/]",
    message:
      "Code outside the state add-on imports it through its public index only.",
  },
];
const runInProcessCallee =
  "CallExpression[callee.type='CallExpression']:matches([callee.callee.type='Identifier'][callee.callee.name='runInProcess'], [callee.callee.type='MemberExpression'][callee.callee.computed=false][callee.callee.property.name='runInProcess'], [callee.callee.type='MemberExpression'][callee.callee.computed=true][callee.callee.property.value='runInProcess'], [callee.callee.type='MemberExpression'][callee.callee.computed=true][callee.callee.property.type='TemplateLiteral'][callee.callee.property.expressions.length=0][callee.callee.property.quasis.0.value.cooked='runInProcess'])";
const jsonFlagLiteral =
  ":matches(Literal[value='--json'], TemplateLiteral[expressions.length=0][quasis.0.value.cooked='--json'])";
const runInProcessJsonFlag = {
  selector: `:matches(${runInProcessCallee} > ArrayExpression.arguments:first-child, ${runInProcessCallee} > TSAsExpression.arguments:first-child > ArrayExpression.expression) > ${jsonFlagLiteral}`,
  message:
    "runInProcess always returns the envelope, so drop --json; to test plain output, use runProcessRecorded from agent-cli-kernel/testing.",
};
const programProperties = [
  { object: "Bun", property: "spawn" },
  { object: "Bun", property: "spawnSync" },
  { object: "Bun", property: "$" },
];
const rules = {
  "no-restricted-properties": ["error", stateFactoryProperty],
  "@typescript-eslint/no-explicit-any": "error",
  "@typescript-eslint/no-non-null-assertion": "error",
  "@typescript-eslint/consistent-type-assertions": [
    "error",
    { assertionStyle: "never" },
  ],
  "@typescript-eslint/no-unnecessary-type-parameters": "error",
  "@typescript-eslint/switch-exhaustiveness-check": [
    "error",
    { considerDefaultExhaustiveForUnions: false },
  ],
  "@typescript-eslint/ban-ts-comment": [
    "error",
    {
      "ts-expect-error": true,
      "ts-ignore": true,
      "ts-nocheck": true,
      "ts-check": false,
    },
  ],
  "no-restricted-syntax": [
    "error",
    {
      selector:
        "CallExpression[callee.object.name='Object']:matches([callee.property.name='assign'], [callee.computed=true][callee.property.value='assign'])",
      message:
        "Contract values cannot use Object.assign; aliases remain a runtime/review obligation.",
    },
    {
      selector: "TSTypePredicate",
      message: "Type predicates belong only to the rooted validation folder.",
    },
  ],
  "no-console": "error",
};
function hostRules({
  banFfi = true,
  logging = loggingImports,
  kernelReach = kernelIndexOnly,
  stateReach = stateIndexOnly,
} = {}) {
  return {
    "no-restricted-syntax": [
      ...rules["no-restricted-syntax"],
      ...(banFfi ? [ffiImport] : []),
      ...reachability,
      {
        selector:
          "ImportExpression[source.value=/(^|\\x2f)kernel\\x2f(?!index[.](ts|mts|cts)$)/]",
        message:
          "Code outside the kernel imports the kernel through its public index only.",
      },
      {
        selector:
          "ImportExpression[source.value=/(^|\\x2f)addons\\x2fstate\\x2f(?!index[.](ts|mts|cts)$)/]",
        message:
          "Code outside the state add-on imports it through its public index only.",
      },
    ],
    "no-restricted-imports": [
      "error",
      {
        paths: [
          ...(banFfi ? [ffiPath] : []),
          {
            name: "node:module",
            importNames: ["createRequire"],
            allowTypeImports: true,
            message: literalMessage,
          },
          {
            name: "module",
            importNames: ["createRequire"],
            allowTypeImports: true,
            message: literalMessage,
          },
        ],
        patterns: [
          testImports,
          childProcessImports,
          kernelReach,
          logging,
          stateReach,
          {
            regex:
              "//|/\\.(?:/|$)|^\\./\\.\\.(?:/|$)|(?:^|/)(?!\\.\\.?/)[^/]+/\\.\\.(?:/|$)",
            message: canonicalMessage,
          },
          {
            regex: "^\\.\\./state/(?!index\\.(?:ts|mts|cts)$)",
            message:
              "Code outside the state add-on imports it through its public index only; its fixture and internals are test-only or internal.",
          },
        ],
      },
    ],
  };
}
const declaration = JSON.parse(
  readFileSync(new URL("./kernel-declaration.json", import.meta.url), "utf8"),
);
const declaredAddons = Object.keys(declaration.addons);
const ts = "**/*.{ts,mts,cts}";

const text = (value) => typeof value === "string" && value !== "";
const globPattern = /[*?[\]{}()|!+@]/;
const invalidSegments = new Set(["", ".", ".."]);
const exactFileRules = (option) => [
  [text, () => `${option} entries must be non-empty strings`],
  [
    (entry) => !entry.startsWith("/") && !isAbsolute(entry),
    (entry) =>
      `${option} entry "${entry}" must be a relative path, not absolute`,
  ],
  [
    (entry) => !entry.includes("\\"),
    (entry) => `${option} entry "${entry}" must use forward slashes only`,
  ],
  [
    (entry) => !globPattern.test(entry),
    (entry) =>
      `${option} entry "${entry}" must be an exact file path without glob metacharacters or extglob characters (* ? [ ] { } ( ) | ! + @)`,
  ],
  [
    (entry) =>
      entry.split("/").every((segment) => !invalidSegments.has(segment)),
    (entry) =>
      `${option} entry "${entry}" must not contain empty, ".", or ".." path segments`,
  ],
  [
    (entry, srcDir) => entry.startsWith(`${srcDir}/`),
    (entry, srcDir) => `${option} entry "${entry}" must be under "${srcDir}/"`,
  ],
  [
    (entry) => entry.endsWith(".ts"),
    (entry) => `${option} entry "${entry}" must end with ".ts"`,
  ],
];
const runLoggingFolders = ["kernel", "addons"];
const exactFileOptions = {
  allowBunSecrets: {
    rules: exactFileRules("allowBunSecrets"),
    place: () => "",
    example: "adapters/keychain-adapter.ts",
  },
  allowLogTape: {
    rules: [
      ...exactFileRules("allowLogTape"),
      [
        (entry, srcDir) =>
          runLoggingFolders.every(
            (folder) => !entry.startsWith(`${srcDir}/${folder}/`),
          ),
        (entry, srcDir) =>
          `allowLogTape entry "${entry}" must not be in the kernel's source ("${srcDir}/kernel/") or an add-on folder ("${srcDir}/addons/"), where the diagnostics add-on owns run logging`,
      ],
    ],
    place: (srcDir) => `, outside "${srcDir}/kernel/" and "${srcDir}/addons/"`,
    example: "tool-call-log.ts",
  },
};
const settingRules = {
  rootDir: [
    (value) => text(value) && isAbsolute(value),
    "the absolute folder that holds tsconfig.json",
  ],
  srcDir: [
    (value) => text(value) && !isAbsolute(value) && !value.endsWith("/"),
    'the source folder relative to the folder ESLint runs in, such as "src"',
  ],
  testDirs: [
    (value) => Array.isArray(value) && value.every(text),
    "the test folders, or [] when there are none",
  ],
  addons: [
    (value) => value === "all" || Array.isArray(value),
    '"all" or the selected add-on names',
  ],
};

function checkExactFile(option, entry, srcDir, seen, repair) {
  for (const [holds, describe] of exactFileOptions[option].rules)
    if (!holds(entry, srcDir))
      throw new Error(`kernelLint: ${describe(entry, srcDir)}. ${repair}`);
  if (seen.has(entry))
    throw new Error(
      `kernelLint: ${option} entry "${entry}" is duplicated. ${repair}`,
    );
}

const isNonEmptyArray = (value) => Array.isArray(value) && value.length > 0;

function validateExactFiles(option, value, srcDir) {
  if (value === undefined) return Object.freeze([]);
  const { place, example } = exactFileOptions[option];
  const repair = `Repair: pass a non-empty array of unique exact relative .ts file paths under "${srcDir}/"${place(srcDir)} (for example ["${srcDir}/${example}"]).`;
  if (!isNonEmptyArray(value))
    throw new Error(
      `kernelLint: ${option} must be a non-empty array of exact .ts file paths under "${srcDir}/". ${repair}`,
    );
  const seen = new Set();
  for (const entry of value) {
    checkExactFile(option, entry, srcDir, seen, repair);
    seen.add(entry);
  }
  return Object.freeze([...seen]);
}

function bunSecretsBlocks(allowBunSecrets, repository) {
  if (allowBunSecrets.length === 0) return [];
  return [
    {
      files: [...allowBunSecrets],
      linterOptions: { noInlineConfig: true },
      plugins: { repository },
      rules: {
        "repository/no-process-reach": ["error", { allowBunSecrets: true }],
      },
    },
  ];
}

function logTapeBlocks(allowLogTape) {
  if (allowLogTape.length === 0) return [];
  return [
    {
      files: [...allowLogTape],
      linterOptions: { noInlineConfig: true },
      rules: hostRules({
        logging: {
          ...logTapePackages,
          message:
            "A file named in allowLogTape imports only @logtape/logtape and @logtape/redaction; every other logging library belongs to the diagnostics add-on.",
        },
      }),
    },
  ];
}

function testJsonFlagBlocks(testDirs) {
  if (testDirs.length === 0) return [];
  return [
    {
      files: testDirs.map((dir) => `${dir}/${ts}`),
      rules: {
        "no-restricted-syntax": [
          ...rules["no-restricted-syntax"],
          runInProcessJsonFlag,
        ],
      },
    },
  ];
}

function settingsOf(options = {}) {
  const {
    rootDir,
    srcDir,
    testDirs,
    addons,
    plugin,
    allowBunSecrets,
    allowLogTape,
  } = options;
  const given = { rootDir, srcDir, testDirs, addons };

  for (const [name, [holds, what]] of Object.entries(settingRules))
    if (!holds(given[name]))
      throw new Error(`kernelLint needs ${name}: ${what}.`);
  const selected = addons === "all" ? declaredAddons : addons;
  const unknown = selected.find((name) => !declaredAddons.includes(name));
  if (unknown !== undefined)
    throw new Error(
      `kernelLint: add-on "${unknown}" is not declared in kernel-declaration.json. Declared: ${declaredAddons.join(", ")}.`,
    );
  const repository = plugin ?? kernelRules;
  const replaced = Object.keys(kernelRules.rules).find(
    (id) => repository.rules?.[id] !== kernelRules.rules[id],
  );
  if (replaced !== undefined)
    throw new Error(
      `kernelLint: the plugin must hold the kernel's own ${replaced} rule. Spread the kernel's rules after your own.`,
    );
  return {
    ...given,
    addons: selected,
    repository,
    allowBunSecrets: validateExactFiles(
      "allowBunSecrets",
      allowBunSecrets,
      srcDir,
    ),
    allowLogTape: validateExactFiles("allowLogTape", allowLogTape, srcDir),
  };
}

export function kernelLint(options) {
  const {
    rootDir,
    srcDir,
    testDirs,
    addons,
    repository,
    allowBunSecrets,
    allowLogTape,
  } = settingsOf(options);
  const own = holdsKernelSource(resolve(rootDir, srcDir));
  const selected = (name) => own && addons.includes(name);
  const kernelOnly = (...blocks) => (own ? blocks : []);
  const kernelPaths = (...paths) => (own ? paths : []);
  const source = `${srcDir}/${ts}`;
  const boundary = `${srcDir}/kernel/validation/${ts}`;
  const ffiRoutes = [
    `${srcDir}/addons/state/linux-flock.ts`,
    `${srcDir}/addons/state/darwin-system.ts`,
  ];
  const brokerFfiRoute = `${srcDir}/shared/linux-broker-ffi.ts`;
  const brokerSocketRoute = `${srcDir}/shared/linux-broker-socket.ts`;
  const fileLockRoute = `${srcDir}/shared/file-lock.ts`;
  const addon = (name) => `${srcDir}/addons/${name}/${ts}`;
  const when = (name, block) => (selected(name) ? [block] : []);
  return tseslint.config(
    {
      files: [`${srcDir}/**/*.{js,mjs,cjs,jsx,tsx}`],
      linterOptions: { noInlineConfig: true },
      languageOptions: {
        parser: tseslint.parser,
        parserOptions: { tsconfigRootDir: rootDir },
      },
      plugins: { repository },
      rules: { "repository/typescript-source": "error" },
    },
    {
      files: [source, ...testDirs.map((dir) => `${dir}/${ts}`)],
      linterOptions: { noInlineConfig: true },
      extends: [
        js.configs.recommended,
        ...tseslint.configs.recommendedTypeChecked,
      ],
      languageOptions: {
        parserOptions: {
          projectService: true,
          tsconfigRootDir: rootDir,
        },
      },
      settings: { kernel: { srcDir } },
      rules,
    },
    {
      files: [source],
      plugins: { repository },
      rules: {
        "repository/no-domain-output": "error",
        "repository/no-stdin-read": "error",
        "repository/no-process-reach": "error",
        "repository/no-locale-compare": "error",
        "no-restricted-syntax": [...rules["no-restricted-syntax"], ffiImport],
        "no-restricted-imports": [
          "error",
          {
            paths: [ffiPath],
            patterns: [testImports, childProcessImports, loggingImports],
          },
        ],
        "no-restricted-properties": [
          "error",
          ...programProperties,
          stateFactoryProperty,
        ],
      },
    },
    ...bunSecretsBlocks(allowBunSecrets, repository),
    {
      files: [source],
      ignores: kernelPaths(
        `${srcDir}/kernel/**`,
        brokerFfiRoute,
        fileLockRoute,
        ...(selected("state") ? ffiRoutes : []),
      ),
      rules: hostRules(),
    },
    ...logTapeBlocks(allowLogTape),
    ...when("state", {
      files: ffiRoutes,
      rules: hostRules({ banFfi: false }),
    }),
    ...kernelOnly(
      {
        files: [brokerFfiRoute],
        rules: hostRules({ banFfi: false }),
      },
      {
        files: [fileLockRoute],
        rules: hostRules({ banFfi: false, stateReach: fileLockStateReach }),
      },
      {
        files: [brokerSocketRoute],
        plugins: { repository },
        rules: {
          "repository/no-process-reach": ["error", { allowBunSockets: true }],
        },
      },
    ),
    ...kernelOnly({
      files: [`${srcDir}/kernel/index.ts`],
      rules: {
        "no-restricted-properties": ["error", ...programProperties],
        "no-restricted-syntax": [
          ...rules["no-restricted-syntax"],
          ffiImport,
          {
            selector:
              ":matches(MemberExpression[property.name='stateAddon'], MemberExpression[computed=true][property.value='stateAddon']):not(AssignmentExpression[operator='='][left.object.name='contractFor'][left.property.name='stateAddon'][right.name='createStateAddon'] > MemberExpression.left)",
            message:
              "Only the state add-on factory declaration may name stateAddon here.",
          },
          {
            selector:
              "ObjectPattern > :matches(Property[key.name='stateAddon'], Property[key.value='stateAddon'])",
            message:
              "Only the state add-on may extract the state add-on factory.",
          },
        ],
      },
    }),
    ...kernelOnly({
      files: [boundary],
      rules: {
        "@typescript-eslint/consistent-type-assertions": "off",
        "no-restricted-syntax": [
          "error",
          {
            selector:
              ":matches(TSAsExpression, TSTypeAssertion):not([typeAnnotation.type='TSTypeReference']):not([typeAnnotation.typeName.name='const'])",
            message: "Only a named boundary brand assertion is allowed.",
          },
          {
            selector:
              ":matches(TSAsExpression, TSTypeAssertion)[typeAnnotation.type='TSTypeReference']:not([typeAnnotation.typeName.name=/^(AuthorityId|ResourceId|ParsedPath)$/]):not([typeAnnotation.typeName.name='const'])",
            message: "Whole-result and arbitrary assertions are forbidden.",
          },
          {
            selector:
              "CallExpression[callee.object.name='Object']:matches([callee.property.name='assign'], [callee.computed=true][callee.property.value='assign'])",
            message: "Object.assign is forbidden.",
          },
          ffiImport,
        ],
      },
    }),
    ...testJsonFlagBlocks(testDirs),
    ...(testDirs.length === 0 || !own
      ? []
      : [
          {
            files: testDirs.map((dir) => `${dir}/locks/${ts}`),
            rules: {
              "@typescript-eslint/ban-ts-comment": [
                "error",
                {
                  "ts-expect-error": "allow-with-description",
                  "ts-ignore": true,
                  "ts-nocheck": true,
                  "ts-check": false,
                },
              ],
            },
          },
        ]),
    ...when("diagnostics", {
      files: [addon("diagnostics")],
      rules: hostRules({
        logging: { ...logTapePackages, message: loggingImports.message },
        kernelReach: terminalStatusReach,
      }),
    }),
    ...when("menu", {
      files: [addon("menu")],
      rules: hostRules({ kernelReach: terminalStatusReach }),
    }),
    ...when("state", {
      files: [addon("state")],
      rules: { "no-restricted-properties": ["error", ...programProperties] },
    }),
    ...when("programs", {
      files: [addon("programs")],
      rules: {
        "no-restricted-properties": [
          "error",
          ...programProperties.filter((entry) => entry.property !== "spawn"),
          stateFactoryProperty,
        ],
      },
    }),
    ...kernelOnly({
      files: [`${srcDir}/kernel/process-host.ts`],
      rules: {
        "repository/no-domain-output": "off",
        "repository/no-stdin-read": "off",
      },
    }),
    ...kernelOnly({
      files: [`${srcDir}/shared/testing.ts`],
      rules: hostRules({ kernelReach: testingReach }),
    }),
    {
      files: [source],
      ignores: kernelPaths(
        `${srcDir}/kernel/**`,
        ...addons.map((name) => `${srcDir}/addons/${name}/**`),
      ),
      plugins: { repository },
      rules: {
        "repository/no-in-operator": "error",
        "repository/cause-literal-owner": "error",
      },
    },
  );
}
