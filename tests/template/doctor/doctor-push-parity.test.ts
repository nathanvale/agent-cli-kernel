import { createHash } from "node:crypto";
import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  fixtureGitMilliseconds,
  gitOutput,
} from "../../support/git-fixture.ts";

const root = join(import.meta.dir, "../../..");
const sourceFile = "tests/template/doctor/doctor-push-source.json";
const templateParityTimeout = 2 * fixtureGitMilliseconds + 5_000;

type Difference = {
  readonly template: string;
  readonly kernel: string;
  readonly reason: string;
};

type CopiedEntry = {
  readonly templatePath: string;
  readonly kernelPath: string;
  readonly templateText: string;
  readonly templateSha256: string;
  readonly differences: readonly Difference[];
};

type PushSourceRecord = {
  readonly repository: string;
  readonly commit: string;
  readonly reason: string;
  readonly pushCheck: CopiedEntry;
  readonly pullRequestGuide: CopiedEntry;
};

function read(path: string): string {
  return readFileSync(join(root, path), "utf8");
}

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

function readSource(): PushSourceRecord {
  return JSON.parse(read(sourceFile)) as PushSourceRecord;
}

function expectedKernelText(entry: CopiedEntry): string {
  let expected = entry.templateText;
  for (const difference of entry.differences) {
    expect(difference.reason.trim().length).toBeGreaterThan(0);
    expect(difference.kernel).not.toBe(difference.template);
    expect(expected).toContain(difference.template);
    expected = expected.replace(difference.template, difference.kernel);
  }
  return expected;
}

describe("doctor push parity with bun-typescript-template", () => {
  test("the recorded template slices match their SHA-256 hashes and name the source commit", () => {
    const record = readSource();

    expect(record.repository).toBe("nathanvale/bun-typescript-template");
    expect(record.commit).toMatch(/^[0-9a-f]{40}$/);
    expect(record.reason.trim().length).toBeGreaterThan(0);
    expect(sha256(record.pushCheck.templateText)).toBe(
      record.pushCheck.templateSha256,
    );
    expect(sha256(record.pullRequestGuide.templateText)).toBe(
      record.pullRequestGuide.templateSha256,
    );
  });

  test("scripts/doctor.ts matches the recorded template push check after applying named differences", () => {
    const record = readSource();
    const expected = expectedKernelText(record.pushCheck);

    expect(read(record.pushCheck.kernelPath)).toContain(expected);
  });

  test("docs/agents/pull-requests.md carries the recorded template bullet word for word in the same position", () => {
    const record = readSource();
    const expected = expectedKernelText(record.pullRequestGuide);
    const guide = read(record.pullRequestGuide.kernelPath);

    expect(record.pullRequestGuide.differences).toEqual([]);
    expect(guide).toContain(
      `- Bring the branch up to date by merging \`main\` into it. Never rebase or\n  force-push.\n${expected}\n`,
    );
  });

  const templateRepository = process.env["TEMPLATE_REPOSITORY"];

  test.skipIf(templateRepository === undefined)(
    "with a template checkout, the recorded slices match the template at the recorded commit",
    () => {
      const record = readSource();
      for (const entry of [record.pushCheck, record.pullRequestGuide]) {
        const templateFile = gitOutput(
          String(templateRepository),
          "show",
          `${record.commit}:${entry.templatePath}`,
        );
        expect(templateFile).toContain(entry.templateText);
      }
    },
    templateParityTimeout,
  );
});
