import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

const repository = join(import.meta.dir, "../..");
const lintPackage = "typescript-eslint";

function declared(section: string): string {
  const manifest: unknown = JSON.parse(
    readFileSync(join(repository, "package.json"), "utf8"),
  );
  const versions: unknown = Reflect.get(Object(manifest), section);
  const version: unknown = Reflect.get(Object(versions), lintPackage);
  if (typeof version !== "string")
    throw new Error(`package.json ${section} has no ${lintPackage} string.`);
  return version;
}

function admitted(range: string, versions: readonly string[]): string[] {
  return versions.filter((version) => Bun.semver.satisfies(version, range));
}

const minors = Array.from({ length: 40 }, (_, index) => 73 + index * 7);
const patches = [0, 1, 19];
const laterMajors = [9, 10, 11, 20];
const laterMinors = [0, 1, 73];
const earlierMinors = Array.from({ length: 73 }, (_, minor) => minor);
const earlierPatches = [0, 1, 19, 99];
const earlierMajors = [0, 1, 7];

describe("the kernel package's typescript-eslint peer dependency", () => {
  const range = declared("peerDependencies");

  test("admits 8.73.0 and 8.74.0", () => {
    expect(admitted(range, ["8.73.0", "8.74.0"])).toEqual(["8.73.0", "8.74.0"]);
  });

  test("refuses 8.72.0 and 8.72.99", () => {
    expect(admitted(range, ["8.72.0", "8.72.99"])).toEqual([]);
  });

  test("refuses 9.0.0", () => {
    expect(admitted(range, ["9.0.0"])).toEqual([]);
  });

  test("admits every generated 8.x release from 8.73.0 on", () => {
    const releases = minors.flatMap((minor) =>
      patches.map((patch) => `8.${minor}.${patch}`),
    );
    expect(releases).toHaveLength(120);
    expect(admitted(range, releases)).toEqual(releases);
  });

  test("refuses every generated 8.x release before 8.73.0", () => {
    const releases = earlierMinors.flatMap((minor) =>
      earlierPatches.map((patch) => `8.${minor}.${patch}`),
    );
    expect(releases).toHaveLength(292);
    expect(admitted(range, releases)).toEqual([]);
  });

  test("refuses every generated release of an earlier major version", () => {
    const releases = earlierMajors.flatMap((major) =>
      laterMinors.flatMap((minor) =>
        patches.map((patch) => `${major}.${minor}.${patch}`),
      ),
    );
    expect(releases).toHaveLength(27);
    expect(admitted(range, releases)).toEqual([]);
  });

  test("refuses every generated release of a later major version", () => {
    const releases = laterMajors.flatMap((major) =>
      laterMinors.flatMap((minor) =>
        patches.map((patch) => `${major}.${minor}.${patch}`),
      ),
    );
    expect(releases).toHaveLength(36);
    expect(admitted(range, releases)).toEqual([]);
  });

  test("admits the exact version the kernel repository develops against", () => {
    const pin = declared("devDependencies");
    expect(pin).toMatch(/^\d+\.\d+\.\d+$/);
    expect(admitted(range, [pin])).toEqual([pin]);
  });
});
