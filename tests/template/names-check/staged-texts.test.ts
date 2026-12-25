import { expect, test } from "bun:test";
import { stagedText } from "../../../scripts/glossary.ts";
import { stagedTextsAt } from "../../../scripts/staged-texts.ts";
import { git } from "../../support/git-fixture.ts";
import {
  namesCheckFixture,
  put,
  thrownBy,
  withGitProgram,
} from "./names-check-fixture.ts";

const { emptyRepository, folder } = namesCheckFixture();

function readStaged(root: string, paths: readonly string[], bound?: number) {
  return stagedTextsAt(root, paths, (path) => stagedText(root, path), bound);
}

test("a batch read of staged files returns each staged text, whatever its path holds", () => {
  const root = emptyRepository();
  const texts = new Map([
    ["src/a.ts", "staged\n\n"],
    ["src/empty.ts", ""],
    ["src/caf\u00e9 with space.ts", "caf\u00e9\n"],
    ["src/new\nline.ts", "newline\n"],
  ]);
  for (const [path, text] of texts) {
    put(root, path, text);
    git(root, "add", "--", path);
  }
  put(root, "src/a.ts", "working\n");
  expect(readStaged(root, [...texts.keys()])).toEqual(texts);
});

test("a batch read that git never answers stops at its bound, and names the command, the cause and the repair", async () => {
  const root = emptyRepository();
  const { message, milliseconds } = await withGitProgram(
    folder(),
    "exec sleep 4",
    () => {
      const started = performance.now();
      const message = thrownBy(() => readStaged(root, ["src/a.ts"], 300));
      return { message, milliseconds: performance.now() - started };
    },
  );
  expect(milliseconds).toBeGreaterThanOrEqual(300 - 100);
  expect(milliseconds).toBeLessThan(300 + 1_500);
  expect(message).toBe(
    `names check: git cat-file --batch did not exit within 300 ms while it read the staged files. Repair: find what holds git in ${root} (a stale index.lock, a hung hook or a stalled disk), then run the check again.`,
  );
});

test("a batch read that git fails names the command and git's reason", async () => {
  const root = emptyRepository();
  const message = await withGitProgram(
    folder(),
    'echo "fatal: broken index" >&2\nexit 3',
    () => thrownBy(() => readStaged(root, ["src/a.ts"])),
  );
  expect(message).toBe(
    "names check: git cat-file --batch could not read the staged files. Repair: resolve git's failure and run the check again. fatal: broken index",
  );
});
