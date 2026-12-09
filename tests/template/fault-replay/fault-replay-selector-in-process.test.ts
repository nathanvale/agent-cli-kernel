import { describe, expect, test } from "bun:test";
import {
  formatSelection,
  isFullSha,
  selectEverythingFiles,
  selectEverythingPrefixes,
  selectFaults,
  selectorGitMilliseconds,
} from "../../../scripts/fault-replay-selector.ts";
import {
  type Fault,
  faultsTouchedSince,
  plantedFaultGitMilliseconds,
  readRecords,
} from "../../../scripts/planted-faults.ts";
import { write } from "../../support/fixture-files.ts";
import {
  commit,
  fixtureGitMilliseconds,
  gitOutput,
} from "../../support/git-fixture.ts";
import {
  createPlantedFaultFixture,
  headOf,
  recorded,
  rejection,
} from "../../support/planted-fault-in-process-fixture.ts";

const { isolated, planted } = createPlantedFaultFixture();
const mixedFixtureGitCalls = 28;
const touchedSinceGivenChangedCalls = 10;
const touchedSinceDirectCalls = 11;
const timeoutHeadroom = 5_000;

function sequentialTimeout(
  fixtureCalls: number,
  selectorCalls: number,
  plantedFaultCalls = 0,
): number {
  return (
    fixtureCalls * fixtureGitMilliseconds +
    selectorCalls * selectorGitMilliseconds +
    plantedFaultCalls * plantedFaultGitMilliseconds() +
    timeoutHeadroom
  );
}

const parseFailureCases = [
  ["TypeScript syntax error", "src/alpha.ts", "export const broken = (\n"],
  ["invalid JSON", "docs/sample.json", "{ not valid json\n"],
  ["invalid YAML", "docs/sample.yml", "key: [unterminated\n"],
] as const;

const selectEverythingPaths = [
  ...[...selectEverythingFiles],
  ...selectEverythingPrefixes.map((prefix) => `${prefix}sample.ts`),
];

const generatedCases: readonly Readonly<Record<string, string>>[] = [
  { "README.md": "docs only\n" },
  { "src/alpha.ts": "export const alpha = 100;\n" },
  { "src/beta.ts": "export const beta = 200;\n" },
  {
    "src/alpha.ts": "export const alpha = 101;\n",
    "src/beta.ts": "export const beta = 201;\n",
  },
  { "tests/template/beta.test.ts": "export const b = 99;\n" },
  { "config/rule.mjs": "export const rule = 1;\n" },
  { "package.json": '{ "name": "fixture" }\n' },
  { "src/alpha.ts": "export const broken = (\n" },
];

const generatedCaseFixtureCalls = generatedCases.reduce(
  (sum, files) => sum + 1 + Object.keys(files).length + 3,
  0,
);

const toolingA: Fault = {
  id: "aaa1111-tooling-a",
  patch: "tests/planted-faults/patches/aaa1111-tooling-a.patch",
  testFile: "tests/template/alpha.test.ts",
  title: "^A\\.checks ",
  source: "aaa1111 fix: alpha",
};

const toolingB: Fault = {
  id: "bbb2222-tooling-b",
  patch: "tests/planted-faults/patches/bbb2222-tooling-b.patch",
  testFile: "tests/template/beta.test.ts",
  title: "^B\\.checks ",
  source: "bbb2222 fix: beta",
};

const patchA = `diff --git a/src/alpha.ts b/src/alpha.ts
--- a/src/alpha.ts
+++ b/src/alpha.ts
@@ -1 +1 @@
-export const alpha = 1;
+export const alpha = 2;
`;

const patchB = `diff --git a/src/beta.ts b/src/beta.ts
--- a/src/beta.ts
+++ b/src/beta.ts
@@ -1 +1 @@
-export const beta = 1;
+export const beta = 2;
`;

function mixedFixture() {
  const fixture = planted();
  commit(fixture.root, "add tooling faults and scripts", {
    "src/alpha.ts": "export const alpha = 1;\n",
    "src/beta.ts": "export const beta = 1;\n",
    "scripts/shared-helper.ts": "export const shared = 1;\n",
    "scripts/leaf-helper.ts":
      'import { shared } from "./shared-helper.ts";\nexport const leaf = shared + 1;\n',
    "scripts/unreferenced.ts": "export const unused = 1;\n",
    "tests/template/alpha.test.ts":
      'import { leaf } from "../../scripts/leaf-helper.ts";\nexport const a = leaf;\n',
    "tests/template/beta.test.ts": "export const b = 2;\n",
    [toolingA.patch]: patchA,
    [toolingB.patch]: patchB,
  });
  recorded(fixture.root, [fixture.fault, toolingA, toolingB]);
  return {
    root: fixture.root,
    kernelId: fixture.id,
    allIds: [fixture.id, toolingA.id, toolingB.id].toSorted(),
    base: headOf(fixture.root),
  };
}

function mergeBranchOntoMain(
  root: string,
  branchFiles: Readonly<Record<string, string>>,
  mainFiles?: Readonly<Record<string, string>>,
): { readonly firstParent: string } {
  gitOutput(root, "checkout", "--quiet", "-b", "feature");
  commit(root, "feature change", branchFiles);
  gitOutput(root, "checkout", "--quiet", "main");
  if (mainFiles !== undefined) commit(root, "main advances", mainFiles);
  const firstParent = headOf(root);
  gitOutput(
    root,
    "merge",
    "--quiet",
    "--no-ff",
    "-m",
    "merge feature",
    "feature",
  );
  return { firstParent };
}

describe("fault-replay selector", () => {
  test(
    "selects from HEAD^1, matches faultsTouchedSince, and prints selected, reason, and rerun with full sha",
    async () => {
      const { root, kernelId } = mixedFixture();
      const { firstParent } = mergeBranchOntoMain(
        root,
        { "src/alpha.ts": "export const alpha = 10;\n" },
        { "src/beta.ts": "export const beta = 20;\n" },
      );

      const { result } = await isolated(() =>
        selectFaults(root, {
          base: "HEAD^1",
          shard: { part: 1, parts: 1 },
          records: readRecords,
          touchedSince: faultsTouchedSince,
        }),
      );

      expect<string>(result.baseSha).toBe(firstParent);
      expect(isFullSha(result.baseSha)).toBe(true);
      expect(result.decision.kind).toBe("narrowed");
      expect(result.ids.toSorted()).toEqual([kernelId, toolingA.id].toSorted());

      const { result: touched } = await isolated(() =>
        faultsTouchedSince(root, "HEAD^1"),
      );
      expect(touched).toEqual([toolingA.id]);
      for (const id of touched) expect(result.ids).toContain(id);

      const lines = formatSelection(result).split("\n");
      expect(lines).toEqual([
        `selected: ${result.ids.length} faults`,
        `reason: ${result.reason}`,
        `rerun: bun run fault-replay --shard 1/1 --tooling-changed-since ${firstParent}`,
      ]);
    },
    sequentialTimeout(
      mixedFixtureGitCalls + 12,
      3,
      touchedSinceGivenChangedCalls + touchedSinceDirectCalls,
    ),
  );

  test(
    "selects everything when a changed file cannot be parsed",
    async () => {
      for (const [label, path, broken] of parseFailureCases) {
        const { root, allIds, base } = mixedFixture();
        commit(root, `break ${label}`, { [path]: broken });

        const { result } = await isolated(() =>
          selectFaults(root, {
            base,
            records: readRecords,
            touchedSince: faultsTouchedSince,
          }),
        );

        expect(result.decision.kind).toBe("all");
        expect(result.ids.toSorted()).toEqual(allIds);
        expect(result.reason).toContain("parse failure");
        expect(result.reason).toContain(path);
      }
    },
    sequentialTimeout(
      parseFailureCases.length * (mixedFixtureGitCalls + 4),
      parseFailureCases.length * 3,
    ),
  );

  test(
    "selects everything when a changed file is in the select-everything files or prefixes",
    async () => {
      const validContent = (path: string): string => {
        if (path.endsWith(".json")) return "{}\n";
        if (path.endsWith(".yml") || path.endsWith(".yaml"))
          return "key: value\n";
        if (path.endsWith(".toml")) return "key = 1\n";
        return "export const x = 1;\n";
      };

      for (const path of selectEverythingPaths) {
        const { root, allIds, base } = mixedFixture();
        commit(root, `touch ${path}`, { [path]: validContent(path) });

        const { result } = await isolated(() =>
          selectFaults(root, {
            base,
            records: readRecords,
            touchedSince: faultsTouchedSince,
          }),
        );

        expect(result.decision.kind).toBe("all");
        expect(result.ids.toSorted()).toEqual(allIds);
        expect(result.reason).toBe(`changed shared configuration (${path})`);
      }
    },
    sequentialTimeout(
      selectEverythingPaths.length * (mixedFixtureGitCalls + 4),
      selectEverythingPaths.length * 3,
    ),
  );

  test(
    "selects everything when a changed scripts/ file is in a fault test's closure, and narrows when it is not",
    async () => {
      const { root, kernelId, allIds, base } = mixedFixture();
      commit(root, "touch unreferenced script", {
        "scripts/unreferenced.ts": "export const unused = 2;\n",
      });

      const narrowed = (
        await isolated(() =>
          selectFaults(root, {
            base,
            records: readRecords,
            touchedSince: faultsTouchedSince,
          }),
        )
      ).result;
      expect(narrowed.decision.kind).toBe("narrowed");
      expect(narrowed.ids).toEqual([kernelId]);

      const afterUnreferenced = headOf(root);
      commit(root, "touch transitive script in closure", {
        "scripts/shared-helper.ts": "export const shared = 2;\n",
      });

      const broadened = (
        await isolated(() =>
          selectFaults(root, {
            base: afterUnreferenced,
            records: readRecords,
            touchedSince: faultsTouchedSince,
          }),
        )
      ).result;
      expect(broadened.decision.kind).toBe("all");
      expect(broadened.ids.toSorted()).toEqual(allIds);
      expect(broadened.reason).toContain("scripts/shared-helper.ts");
    },
    sequentialTimeout(
      mixedFixtureGitCalls + 9,
      6,
      touchedSinceGivenChangedCalls,
    ),
  );

  test(
    "selects everything when a changed path is untracked at both ends",
    async () => {
      const { root, allIds, base } = mixedFixture();
      write(root, "scratch/ephemeral.ts", "export const e = 1;\n");

      const { result } = await isolated(() =>
        selectFaults(root, {
          base,
          records: readRecords,
          touchedSince: faultsTouchedSince,
          changedFiles: ["scratch/ephemeral.ts"],
        }),
      );

      expect(result.decision.kind).toBe("all");
      expect(result.ids.toSorted()).toEqual(allIds);
      expect(result.reason).toContain("untracked");
      expect(result.reason).toContain("scratch/ephemeral.ts");
    },
    sequentialTimeout(mixedFixtureGitCalls, 2),
  );

  test(
    "never selects fewer faults than faultsTouchedSince across generated combinations of changes",
    async () => {
      const { root, kernelId } = mixedFixture();

      for (const [index, files] of generatedCases.entries()) {
        const base = headOf(root);
        commit(root, `generated case ${index}`, files);
        const { result } = await isolated(() =>
          selectFaults(root, {
            base,
            shard: { part: 1, parts: 1 },
            records: readRecords,
            touchedSince: faultsTouchedSince,
          }),
        );
        const { result: expectedTouched } = await isolated(() =>
          faultsTouchedSince(root, base),
        );
        for (const id of expectedTouched) expect(result.ids).toContain(id);
        expect(result.ids).toContain(kernelId);

        const lines = formatSelection(result).split("\n");
        expect(lines).toHaveLength(3);
        expect(lines[0]).toMatch(/^selected: \d+ faults$/);
        expect(lines[1]).toMatch(/^reason: .+$/);
        expect(lines[2]).toBe(
          `rerun: bun run fault-replay --shard 1/1 --tooling-changed-since ${base}`,
        );
      }
    },
    sequentialTimeout(
      mixedFixtureGitCalls + generatedCaseFixtureCalls,
      generatedCases.length * 3,
      generatedCases.length *
        (touchedSinceGivenChangedCalls + touchedSinceDirectCalls),
    ),
  );

  test(
    "refuses a base commit git cannot resolve, naming it and a repair",
    async () => {
      const { root } = mixedFixture();
      expect(
        await rejection(
          isolated(() =>
            selectFaults(root, {
              base: "no-such-commit",
              records: readRecords,
              touchedSince: faultsTouchedSince,
            }),
          ),
        ),
      ).toBe(
        "no-such-commit is not a commit in this repository. Repair: pass a commit or branch, such as HEAD^1 or origin/main.",
      );
    },
    sequentialTimeout(mixedFixtureGitCalls, 1),
  );
});
