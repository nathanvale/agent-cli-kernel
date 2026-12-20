import { describe, expect, test } from "bun:test";
import {
  appendFileSync,
  chmodSync,
  closeSync,
  existsSync,
  fchmodSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  statSync,
  symlinkSync,
  truncateSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { basename, join, sep } from "node:path";
import {
  readRootedFile,
  writeRootedFile,
} from "../../kernel/src/shared/rooted-file.ts";
import { writeRootedFile as publicWriteRootedFile } from "../../kernel/src/shared/rooted-file-entry.ts";
import { ownedFolders } from "../support/fixture-files.ts";
import { spawnBounded } from "./kernel-repair/swarm-process.ts";

const folder = ownedFolders();
const limitBytes = 1024;
const text = (bytes: Uint8Array) => new TextDecoder().decode(bytes);
const encode = (value: string) => new TextEncoder().encode(value);
function codedError(code: string, message: string): Error {
  const error: Error & { code?: string } = new Error(message);
  error.code = code;
  return error;
}

describe("readRootedFile", () => {
  test("refuses every link and escape class member with its full Repair message", () => {
    const base = folder("rooted-file-class-");
    const root = join(base, "root");
    const realBase = realpathSync.native(base);
    const realRoot = join(realBase, "root");
    const outsideDir = join(base, "outside");
    const outsideFile = join(outsideDir, "secret.txt");
    mkdirSync(root, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outsideFile, "secret");

    const fileLink = join(root, "file-link.txt");
    symlinkSync(outsideFile, fileLink);

    const danglingLink = join(root, "dangling.txt");
    symlinkSync(join(outsideDir, "missing.txt"), danglingLink);

    const hardLink = join(root, "hard-link.txt");
    linkSync(outsideFile, hardLink);

    const linkedDir = join(root, "linked");
    symlinkSync(outsideDir, linkedDir);

    const cases = [
      {
        name: "symbolic-link to outside file",
        path: "file-link.txt",
        reason: "symbolic-link",
        message: `file-link.txt is a symbolic link. Repair: replace the link with a regular file inside ${realRoot}.`,
      },
      {
        name: "dangling symbolic-link",
        path: "dangling.txt",
        reason: "symbolic-link",
        message: `dangling.txt is a symbolic link. Repair: replace the link with a regular file inside ${realRoot}.`,
      },
      {
        name: "hard-link",
        path: "hard-link.txt",
        reason: "hard-link",
        message:
          "hard-link.txt is a hard link (link count 2). Repair: replace it with a copy, or remove the other link.",
      },
      {
        name: "linked-folder",
        path: "linked/secret.txt",
        reason: "linked-folder",
        message: `linked/secret.txt crosses linked folder ${join(realRoot, "linked")}. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
      },
      {
        name: "relative parent-step escape",
        path: "../outside/secret.txt",
        reason: "parent-step",
        message:
          '../outside/secret.txt contains a ".." segment. Repair: pass the path as written, without "..".',
      },
      {
        name: "absolute outside-root path",
        path: outsideFile,
        reason: "outside-root",
        message: `${outsideFile} is outside root ${realRoot}. Repair: pass a path inside ${realRoot}.`,
      },
    ] as const;

    for (const row of cases) {
      expect(readRootedFile(root, row.path, limitBytes)).toEqual({
        kind: "refused",
        path: row.path,
        reason: row.reason,
        message: row.message,
      });
    }
  });

  test("admits honest controls: plain file, nested plain file, and root given through a linked path", () => {
    const base = folder("rooted-file-honest-");
    const realRoot = join(base, "real-root");
    const nestedDir = join(realRoot, "nested", "deep");
    mkdirSync(nestedDir, { recursive: true });
    writeFileSync(join(realRoot, "plain.txt"), "plain-body");
    writeFileSync(join(nestedDir, "leaf.txt"), "nested-body");

    const linkedRoot = join(base, "linked-root");
    symlinkSync(realRoot, linkedRoot);

    const plain = readRootedFile(realRoot, "plain.txt", limitBytes);
    expect(plain.kind).toBe("read");
    if (plain.kind === "read") {
      expect(text(plain.bytes)).toBe("plain-body");
      expect(plain.facts.size).toBe(10);
    }

    const nested = readRootedFile(realRoot, "nested/deep/leaf.txt", limitBytes);
    expect(nested.kind).toBe("read");
    if (nested.kind === "read") expect(text(nested.bytes)).toBe("nested-body");

    const viaLinkedRootRelative = readRootedFile(
      linkedRoot,
      "plain.txt",
      limitBytes,
    );
    expect(viaLinkedRootRelative.kind).toBe("read");
    if (viaLinkedRootRelative.kind === "read")
      expect(text(viaLinkedRootRelative.bytes)).toBe("plain-body");

    const viaLinkedRootAbsolute = readRootedFile(
      linkedRoot,
      join(linkedRoot, "nested/deep/leaf.txt"),
      limitBytes,
    );
    expect(viaLinkedRootAbsolute.kind).toBe("read");
    if (viaLinkedRootAbsolute.kind === "read")
      expect(text(viaLinkedRootAbsolute.bytes)).toBe("nested-body");

    const physicalRoot = realpathSync.native(realRoot);
    const overlappingAlias = join(physicalRoot, "alias");
    symlinkSync(".", overlappingAlias);
    const viaOverlappingAliasAbsolute = readRootedFile(
      overlappingAlias,
      join(overlappingAlias, "plain.txt"),
      limitBytes,
    );
    expect(viaOverlappingAliasAbsolute.kind).toBe("read");
    if (viaOverlappingAliasAbsolute.kind === "read")
      expect(text(viaOverlappingAliasAbsolute.bytes)).toBe("plain-body");
  });

  test("resolves a root containing a symbolic link followed by .. to its physical folder", () => {
    const base = folder("rooted-file-physical-root-");
    const topRoot = join(base, "top", "root");
    const deep = join(topRoot, "deep");
    mkdirSync(deep, { recursive: true });
    writeFileSync(join(topRoot, "f.txt"), "IN_ROOT");
    writeFileSync(join(base, "f.txt"), "OUTSIDE");

    const alias = join(base, "alias");
    symlinkSync(deep, alias);

    const physicalViaDotDot = readRootedFile(
      `${alias}/..`,
      "f.txt",
      limitBytes,
    );
    expect(physicalViaDotDot.kind).toBe("read");
    if (physicalViaDotDot.kind === "read")
      expect(text(physicalViaDotDot.bytes)).toBe("IN_ROOT");
  });

  test("declines .. after a linked, real, or absent folder as parent-step", () => {
    const base = folder("rooted-file-linked-parent-step-");
    const root = join(base, "root");
    mkdirSync(join(root, "nested"), { recursive: true });
    mkdirSync(join(base, "outside"));
    writeFileSync(join(root, "plain.txt"), "INSIDE");
    writeFileSync(join(base, "plain.txt"), "OUTSIDE");
    symlinkSync("../outside", join(root, "middle"));

    for (const path of [
      "middle/../plain.txt",
      `${root}/middle/../plain.txt`,
      "nested/../plain.txt",
      `${root}/nested/../plain.txt`,
      "absent/../plain.txt",
    ]) {
      expect(readRootedFile(root, path, limitBytes)).toEqual({
        kind: "refused",
        path,
        reason: "parent-step",
        message: `${path} contains a ".." segment. Repair: pass the path as written, without "..".`,
      });
    }
  });

  test("reads a plain nested path a/b.txt", () => {
    const base = folder("rooted-file-plain-nested-");
    const root = join(base, "root");
    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a", "b.txt"), "body");

    const result = readRootedFile(root, "a/b.txt", limitBytes);
    expect(result.kind).toBe("read");
    if (result.kind === "read") {
      expect(text(result.bytes)).toBe("body");
      expect(result.facts.size).toBe(4);
    }
  });

  test("declines relative path a/../a/b.txt with parent-step", () => {
    const base = folder("rooted-file-rel-parent-step-");
    const root = join(base, "root");
    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a", "b.txt"), "body");

    expect(readRootedFile(root, "a/../a/b.txt", limitBytes)).toEqual({
      kind: "refused",
      path: "a/../a/b.txt",
      reason: "parent-step",
      message:
        'a/../a/b.txt contains a ".." segment. Repair: pass the path as written, without "..".',
    });
    expect(
      readRootedFile(join(base, "no-such-root"), "a/../a/b.txt", limitBytes),
    ).toEqual({
      kind: "refused",
      path: "a/../a/b.txt",
      reason: "parent-step",
      message:
        'a/../a/b.txt contains a ".." segment. Repair: pass the path as written, without "..".',
    });
  });

  test("declines ../outside.txt with parent-step rather than outside-root", () => {
    const base = folder("rooted-file-escape-parent-step-");
    const root = join(base, "root");
    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a", "b.txt"), "body");
    writeFileSync(join(base, "outside.txt"), "outside");

    expect(readRootedFile(root, "../outside.txt", limitBytes)).toEqual({
      kind: "refused",
      path: "../outside.txt",
      reason: "parent-step",
      message:
        '../outside.txt contains a ".." segment. Repair: pass the path as written, without "..".',
    });
  });

  test("declines absolute path <root>/a/../a/b.txt with parent-step", () => {
    const base = folder("rooted-file-abs-parent-step-");
    const root = join(base, "root");
    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a", "b.txt"), "body");
    const absolute = `${root}/a/../a/b.txt`;

    expect(readRootedFile(root, absolute, limitBytes)).toEqual({
      kind: "refused",
      path: absolute,
      reason: "parent-step",
      message: `${absolute} contains a ".." segment. Repair: pass the path as written, without "..".`,
    });
  });

  test("does not decline filenames containing .. such as a/..b.txt or a/b..txt", () => {
    const base = folder("rooted-file-dots-in-name-");
    const root = join(base, "root");
    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a", "..b.txt"), "dots");

    const present = readRootedFile(root, "a/..b.txt", limitBytes);
    expect(present.kind).toBe("read");
    if (present.kind === "read") {
      expect(text(present.bytes)).toBe("dots");
      expect(present.facts.size).toBe(4);
    }
    expect(readRootedFile(root, "a/b..txt", limitBytes)).toEqual({
      kind: "missing",
    });
  });

  test("reads ./a/b.txt", () => {
    const base = folder("rooted-file-dot-prefix-");
    const root = join(base, "root");
    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a", "b.txt"), "body");

    const result = readRootedFile(root, "./a/b.txt", limitBytes);
    expect(result.kind).toBe("read");
    if (result.kind === "read") {
      expect(text(result.bytes)).toBe("body");
      expect(result.facts.size).toBe(4);
    }
  });

  test("refuses a path through a symbolic-link folder with no .. as linked-folder", () => {
    const base = folder("rooted-file-symlink-dir-no-dotdot-");
    const root = join(base, "root");
    const realRoot = join(realpathSync.native(base), "root");
    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a", "b.txt"), "body");
    symlinkSync(join(root, "a"), join(root, "link"));

    expect(readRootedFile(root, "link/b.txt", limitBytes)).toEqual({
      kind: "refused",
      path: "link/b.txt",
      reason: "linked-folder",
      message: `link/b.txt crosses linked folder ${join(realRoot, "link")}. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
    });
  });

  test("refuses /etc/passwd with root elsewhere as outside-root", () => {
    const base = folder("rooted-file-etc-passwd-");
    const root = join(base, "root");
    const realRoot = join(realpathSync.native(base), "root");
    mkdirSync(join(root, "a"), { recursive: true });
    writeFileSync(join(root, "a", "b.txt"), "body");
    const etcPasswd = join(sep, "etc", "passwd");

    expect(readRootedFile(root, etcPasswd, limitBytes)).toEqual({
      kind: "refused",
      path: etcPasswd,
      reason: "outside-root",
      message: `${etcPasswd} is outside root ${realRoot}. Repair: pass a path inside ${realRoot}.`,
    });
  });

  test("refuses directories and FIFOs as not-regular with full Repair messages", async () => {
    const base = folder("rooted-file-not-regular-");
    const root = join(base, "root");
    const realRoot = join(realpathSync.native(base), "root");
    mkdirSync(join(root, "sub"), { recursive: true });
    const fifoPath = join(root, "pipe");
    const madeFifo = await spawnBounded(["mkfifo", fifoPath], {
      boundMilliseconds: 3_000,
    });
    expect(madeFifo.exit).toBe(0);

    expect(readRootedFile(root, "sub", limitBytes)).toEqual({
      kind: "refused",
      path: "sub",
      reason: "not-regular",
      message: `sub is not a regular file. Repair: replace it with a regular file inside ${realRoot}.`,
    });

    expect(readRootedFile(root, "pipe", limitBytes)).toEqual({
      kind: "refused",
      path: "pipe",
      reason: "not-regular",
      message: `pipe is not a regular file. Repair: replace it with a regular file inside ${realRoot}.`,
    });
  }, 10_000);

  test("refuses a file over the byte limit before reading with its full Repair message", () => {
    const base = folder("rooted-file-size-limit-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "exact.txt"), "x".repeat(limitBytes));
    writeFileSync(join(root, "big.txt"), "x".repeat(limitBytes + 1));

    const exact = readRootedFile(root, "exact.txt", limitBytes);
    expect(exact.kind).toBe("read");
    if (exact.kind === "read") {
      expect(exact.bytes.byteLength).toBe(limitBytes);
      expect(exact.facts.size).toBe(limitBytes);
    }

    expect(readRootedFile(root, "big.txt", limitBytes)).toEqual({
      kind: "refused",
      path: "big.txt",
      reason: "over-limit",
      message: `big.txt is ${String(limitBytes + 1)} bytes, above the ${String(limitBytes)} byte limit. Repair: reduce the file size to at most ${String(limitBytes)} bytes.`,
    });
  });

  test("refuses a file that grows past the byte limit after open with its full Repair message", () => {
    const base = folder("rooted-file-growth-limit-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const growing = join(root, "growing.txt");
    writeFileSync(growing, "x".repeat(limitBytes));

    expect(
      readRootedFile(root, "growing.txt", limitBytes, {
        afterOpen: () => {
          appendFileSync(growing, "y");
        },
      }),
    ).toEqual({
      kind: "refused",
      path: "growing.txt",
      reason: "over-limit",
      message: `growing.txt exceeded the ${String(limitBytes)} byte limit while reading. Repair: reduce the file size to at most ${String(limitBytes)} bytes.`,
    });
  });

  test("sizes the read buffer to the opened file and returns bytes that own their ArrayBuffer", () => {
    const base = folder("rooted-file-owned-buffer-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "five.txt"), "hello");

    const sixtyFourMiB = 64 * 1024 * 1024;
    const underSixtyFourMiB = readRootedFile(root, "five.txt", sixtyFourMiB);
    expect(underSixtyFourMiB.kind).toBe("read");
    if (underSixtyFourMiB.kind === "read") {
      expect(text(underSixtyFourMiB.bytes)).toBe("hello");
      expect(underSixtyFourMiB.bytes.byteLength).toBe(5);
      expect(underSixtyFourMiB.bytes.byteOffset).toBe(0);
      expect(underSixtyFourMiB.bytes.buffer.byteLength).toBe(5);
      expect(underSixtyFourMiB.facts.size).toBe(5);
    }

    const oneTiB = 2 ** 40;
    const underHugeLimit = readRootedFile(root, "five.txt", oneTiB);
    expect(underHugeLimit.kind).toBe("read");
    if (underHugeLimit.kind === "read") {
      expect(text(underHugeLimit.bytes)).toBe("hello");
      expect(underHugeLimit.bytes.byteLength).toBe(5);
      expect(underHugeLimit.bytes.byteOffset).toBe(0);
      expect(underHugeLimit.bytes.buffer.byteLength).toBe(5);
      expect(underHugeLimit.facts.size).toBe(5);
    }
  });

  test("reads a file that grows after open within the byte limit in full with an owned ArrayBuffer", () => {
    const base = folder("rooted-file-grow-within-limit-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const growing = join(root, "growing.txt");
    writeFileSync(growing, "start");
    const appended =
      "-grown-past-initial-buffer-multiple-times-to-verify-full-read";
    const expected = `start${appended}`;

    const result = readRootedFile(root, "growing.txt", limitBytes, {
      afterOpen: () => {
        appendFileSync(growing, appended);
      },
    });
    expect(result.kind).toBe("read");
    if (result.kind === "read") {
      expect(text(result.bytes)).toBe(expected);
      expect(result.bytes.byteLength).toBe(expected.length);
      expect(result.bytes.byteOffset).toBe(0);
      expect(result.bytes.buffer.byteLength).toBe(expected.length);
    }
  });

  test("returns owned bytes across initial sizes, post-open growth within limit, truncation, and growth past limit", () => {
    const base = folder("rooted-file-buffer-class-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const cases = [
      { initialSize: 0, finalSize: 0, limit: 0 },
      { initialSize: 0, finalSize: 1, limit: 0 },
      { initialSize: 0, finalSize: 1, limit: 16 },
      { initialSize: 0, finalSize: 16, limit: 16 },
      { initialSize: 1, finalSize: 2, limit: 16 },
      { initialSize: 5, finalSize: 5, limit: 64 * 1024 * 1024 },
      { initialSize: 5, finalSize: 6, limit: 32 },
      { initialSize: 5, finalSize: 32, limit: 32 },
      { initialSize: 5, finalSize: 33, limit: 32 },
      { initialSize: 7, finalSize: 40, limit: 64 },
      { initialSize: 32, finalSize: 5, limit: 64 },
      { initialSize: 32, finalSize: 32, limit: 32 },
      { initialSize: 32, finalSize: 33, limit: 32 },
    ] as const;

    for (const [index, row] of cases.entries()) {
      const name = `case-${String(index)}.txt`;
      const filePath = join(root, name);
      const initialContent = "a".repeat(row.initialSize);
      const finalContent =
        row.finalSize >= row.initialSize
          ? `${initialContent}${"b".repeat(row.finalSize - row.initialSize)}`
          : initialContent.slice(0, row.finalSize);
      writeFileSync(filePath, initialContent);

      const result = readRootedFile(root, name, row.limit, {
        afterOpen: () => {
          if (row.finalSize > row.initialSize)
            appendFileSync(
              filePath,
              "b".repeat(row.finalSize - row.initialSize),
            );
          else if (row.finalSize < row.initialSize)
            truncateSync(filePath, row.finalSize);
        },
      });

      if (row.finalSize > row.limit) {
        expect(result).toEqual({
          kind: "refused",
          path: name,
          reason: "over-limit",
          message: `${name} exceeded the ${String(row.limit)} byte limit while reading. Repair: reduce the file size to at most ${String(row.limit)} bytes.`,
        });
      } else {
        expect(result.kind).toBe("read");
        if (result.kind === "read") {
          expect(text(result.bytes)).toBe(finalContent);
          expect(result.bytes.byteLength).toBe(row.finalSize);
          expect(result.bytes.byteOffset).toBe(0);
          expect(result.bytes.buffer.byteLength).toBe(row.finalSize);
        }
      }
    }
  });

  test("refuses a file replaced between open and verification with its full Repair message", () => {
    const base = folder("rooted-file-swap-file-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const target = join(root, "target.txt");
    const replacement = join(root, "replacement.txt");
    writeFileSync(target, "original");
    writeFileSync(replacement, "swapped");

    expect(
      readRootedFile(root, "target.txt", limitBytes, {
        afterOpen: () => {
          renameSync(replacement, target);
        },
      }),
    ).toEqual({
      kind: "refused",
      path: "target.txt",
      reason: "outside-root",
      message:
        "target.txt changed between open and verification. Repair: retry once nothing is replacing the path.",
    });
  });

  test("refuses a parent folder replaced with a symbolic link between open and verification with its full Repair message", () => {
    const base = folder("rooted-file-swap-parent-");
    const root = join(base, "root");
    const realBase = realpathSync.native(base);
    const realRoot = join(realBase, "root");
    const sub = join(realRoot, "sub");
    const movedSub = join(realBase, "moved-sub");
    mkdirSync(sub, { recursive: true });
    writeFileSync(join(sub, "target.txt"), "original");

    expect(
      readRootedFile(root, "sub/target.txt", limitBytes, {
        afterOpen: () => {
          renameSync(sub, movedSub);
          symlinkSync(movedSub, sub);
        },
      }),
    ).toEqual({
      kind: "refused",
      path: "sub/target.txt",
      reason: "linked-folder",
      message: `sub/target.txt parent folder ${sub} changed to a symbolic link. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
    });

    const emptyOutside = join(realBase, "empty-outside");
    mkdirSync(emptyOutside, { recursive: true });
    rmSync(sub);
    renameSync(movedSub, sub);
    expect(
      readRootedFile(root, "sub/target.txt", limitBytes, {
        afterOpen: () => {
          renameSync(sub, movedSub);
          symlinkSync(emptyOutside, sub);
        },
      }),
    ).toEqual({
      kind: "refused",
      path: "sub/target.txt",
      reason: "linked-folder",
      message: `sub/target.txt parent folder ${sub} changed to a symbolic link. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
    });
  });

  test("returns missing for absent files and folders, and rethrows non-ENOENT errors", () => {
    const base = folder("rooted-file-errors-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    expect(readRootedFile(root, "absent.txt", limitBytes)).toEqual({
      kind: "missing",
    });
    expect(readRootedFile(root, "no-dir/absent.txt", limitBytes)).toEqual({
      kind: "missing",
    });
    expect(
      readRootedFile(join(base, "no-root"), "absent.txt", limitBytes),
    ).toEqual({
      kind: "missing",
    });

    if (process.getuid?.() !== 0) {
      const locked = join(root, "locked.txt");
      writeFileSync(locked, "nope");
      chmodSync(locked, 0o000);
      try {
        expect(() => readRootedFile(root, "locked.txt", limitBytes)).toThrow(
          /EACCES|Permission denied/,
        );
      } finally {
        chmodSync(locked, 0o600);
      }
    }
  });
});

describe("writeRootedFile", () => {
  test("writes new bytes and replaces old bytes, returning facts matching a following readRootedFile", () => {
    const base = folder("rooted-write-basic-");
    const root = join(base, "root");
    mkdirSync(join(root, "nested"), { recursive: true });

    const created = writeRootedFile(root, "nested/note.txt", encode("first"));
    expect(created.kind).toBe("written");
    const readFirst = readRootedFile(root, "nested/note.txt", limitBytes);
    expect(readFirst.kind).toBe("read");
    if (created.kind === "written" && readFirst.kind === "read") {
      expect(text(readFirst.bytes)).toBe("first");
      expect(created.facts).toEqual(readFirst.facts);
    }

    const replaced = writeRootedFile(
      root,
      "nested/note.txt",
      encode("second-version"),
    );
    expect(replaced.kind).toBe("written");
    const readSecond = readRootedFile(root, "nested/note.txt", limitBytes);
    expect(readSecond.kind).toBe("read");
    if (replaced.kind === "written" && readSecond.kind === "read") {
      expect(text(readSecond.bytes)).toBe("second-version");
      expect(replaced.facts).toEqual(readSecond.facts);
    }

    const empty = writeRootedFile(root, "empty.txt", new Uint8Array(0));
    expect(empty.kind).toBe("written");
    const readEmpty = readRootedFile(root, "empty.txt", limitBytes);
    expect(readEmpty.kind).toBe("read");
    if (empty.kind === "written" && readEmpty.kind === "read") {
      expect(readEmpty.bytes.byteLength).toBe(0);
      expect(empty.facts).toEqual(readEmpty.facts);
    }

    const linkedRoot = join(base, "linked-root");
    symlinkSync(root, linkedRoot);
    const viaLinkedRoot = writeRootedFile(
      linkedRoot,
      "via-link.txt",
      encode("through-linked-root"),
    );
    expect(viaLinkedRoot.kind).toBe("written");
    const readLinked = readRootedFile(root, "via-link.txt", limitBytes);
    expect(readLinked.kind).toBe("read");
    if (viaLinkedRoot.kind === "written" && readLinked.kind === "read") {
      expect(text(readLinked.bytes)).toBe("through-linked-root");
      expect(viaLinkedRoot.facts).toEqual(readLinked.facts);
    }
  });

  test("returns missing for a missing root or missing parent folder and creates nothing", () => {
    const base = folder("rooted-write-missing-");
    const missingRoot = join(base, "no-root");
    expect(writeRootedFile(missingRoot, "note.txt", encode("data"))).toEqual({
      kind: "missing",
    });
    expect(existsSync(missingRoot)).toBe(false);

    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    expect(writeRootedFile(root, "no-parent/note.txt", encode("data"))).toEqual(
      {
        kind: "missing",
      },
    );
    expect(existsSync(join(root, "no-parent"))).toBe(false);
    expect(readdirSync(root)).toEqual([]);
  });

  test("refuses every link and escape class member with its full Repair message and leaves targets unchanged", () => {
    const base = folder("rooted-write-refusals-");
    const root = join(base, "root");
    const realBase = realpathSync.native(base);
    const realRoot = join(realBase, "root");
    const outsideDir = join(base, "outside");
    const outsideFile = join(outsideDir, "secret.txt");
    mkdirSync(root, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outsideFile, "secret");

    symlinkSync(outsideFile, join(root, "file-link.txt"));
    symlinkSync(join(outsideDir, "missing.txt"), join(root, "dangling.txt"));
    linkSync(outsideFile, join(root, "hard-link.txt"));
    symlinkSync(outsideDir, join(root, "linked"));

    const cases = [
      {
        path: "file-link.txt",
        reason: "symbolic-link",
        message: `file-link.txt is a symbolic link. Repair: replace the link with a regular file inside ${realRoot}.`,
      },
      {
        path: "dangling.txt",
        reason: "symbolic-link",
        message: `dangling.txt is a symbolic link. Repair: replace the link with a regular file inside ${realRoot}.`,
      },
      {
        path: "hard-link.txt",
        reason: "hard-link",
        message:
          "hard-link.txt is a hard link (link count 2). Repair: replace it with a copy, or remove the other link.",
      },
      {
        path: "linked/secret.txt",
        reason: "linked-folder",
        message: `linked/secret.txt crosses linked folder ${join(realRoot, "linked")}. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
      },
      {
        path: "linked/new-file.txt",
        reason: "linked-folder",
        message: `linked/new-file.txt crosses linked folder ${join(realRoot, "linked")}. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
      },
      {
        path: "../outside/secret.txt",
        reason: "parent-step",
        message:
          '../outside/secret.txt contains a ".." segment. Repair: pass the path as written, without "..".',
      },
      {
        path: outsideFile,
        reason: "outside-root",
        message: `${outsideFile} is outside root ${realRoot}. Repair: pass a path inside ${realRoot}.`,
      },
    ] as const;

    for (const row of cases) {
      expect(writeRootedFile(root, row.path, encode("overwrite"))).toEqual({
        kind: "refused",
        path: row.path,
        reason: row.reason,
        message: row.message,
      });
    }

    expect(readFileSync(outsideFile, "utf8")).toBe("secret");
    expect(existsSync(join(outsideDir, "missing.txt"))).toBe(false);
    expect(existsSync(join(outsideDir, "new-file.txt"))).toBe(false);
  });

  test("refuses directories and FIFOs as not-regular without blocking", async () => {
    const base = folder("rooted-write-not-regular-");
    const root = join(base, "root");
    const realRoot = join(realpathSync.native(base), "root");
    mkdirSync(join(root, "sub"), { recursive: true });
    const fifoPath = join(root, "pipe");
    const madeFifo = await spawnBounded(["mkfifo", fifoPath], {
      boundMilliseconds: 3_000,
    });
    expect(madeFifo.exit).toBe(0);

    expect(writeRootedFile(root, "sub", encode("data"))).toEqual({
      kind: "refused",
      path: "sub",
      reason: "not-regular",
      message: `sub is not a regular file. Repair: replace it with a regular file inside ${realRoot}.`,
    });

    expect(writeRootedFile(root, "pipe", encode("data"))).toEqual({
      kind: "refused",
      path: "pipe",
      reason: "not-regular",
      message: `pipe is not a regular file. Repair: replace it with a regular file inside ${realRoot}.`,
    });
  }, 10_000);

  test("creates the sibling temporary file exclusively and leaves an existing collision untouched", () => {
    const base = folder("rooted-write-excl-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    writeFileSync(join(root, "target.txt"), "original");
    let collidedPath = "";

    const collided = writeRootedFile(
      root,
      "target.txt",
      encode("replacement"),
      undefined,
      {
        beforeCreate: (tempPath) => {
          collidedPath = tempPath;
          writeFileSync(tempPath, "pre-existing");
        },
      },
    );
    expect(collided).toEqual({
      kind: "failed",
      path: "target.txt",
      step: "open",
      code: "EEXIST",
      message: "target.txt could not open temporary file (EEXIST).",
    });

    expect(readFileSync(collidedPath, "utf8")).toBe("pre-existing");
    expect(readFileSync(join(root, "target.txt"), "utf8")).toBe("original");
  });

  test("syncs the sibling temporary file before renaming it over the target", () => {
    const base = folder("rooted-write-sync-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const events: string[] = [];

    const result = writeRootedFile(
      root,
      "target.txt",
      encode("synced"),
      undefined,
      {
        sync: (fd) => {
          events.push("sync");
          fsyncSync(fd);
        },
        beforeRename: () => {
          events.push("beforeRename");
        },
      },
    );

    expect(result.kind).toBe("written");
    expect(events).toEqual(["sync", "beforeRename"]);
  });

  test("returns failed on a read-only parent folder and cleans up the temporary file when interrupted before rename", () => {
    const base = folder("rooted-write-cleanup-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const target = join(root, "target.txt");
    writeFileSync(target, "original");

    let createdTemp = "";
    expect(() =>
      writeRootedFile(root, "target.txt", encode("partial"), undefined, {
        beforeRename: (tempPath) => {
          createdTemp = tempPath;
          expect(existsSync(tempPath)).toBe(true);
          throw new Error("interrupted before rename");
        },
      }),
    ).toThrow("interrupted before rename");

    expect(createdTemp).not.toBe("");
    expect(existsSync(createdTemp)).toBe(false);
    expect(readdirSync(root)).toEqual(["target.txt"]);
    expect(readFileSync(target, "utf8")).toBe("original");

    if (process.getuid?.() !== 0) {
      chmodSync(root, 0o555);
      try {
        expect(writeRootedFile(root, "target.txt", encode("blocked"))).toEqual({
          kind: "failed",
          path: "target.txt",
          step: "open",
          code: "EACCES",
          message: "target.txt could not open temporary file (EACCES).",
        });
        expect(readFileSync(target, "utf8")).toBe("original");
      } finally {
        chmodSync(root, 0o755);
      }
    }
  });

  test("returns unconfirmed when read-back bytes differ, are missing, or are refused", () => {
    const base = folder("rooted-write-unconfirmed-");
    const root = join(base, "root");
    const outsideFile = join(base, "outside.txt");
    mkdirSync(root, { recursive: true });
    writeFileSync(outsideFile, "elsewhere");

    const different = writeRootedFile(
      root,
      "changed.txt",
      encode("abcd"),
      undefined,
      {
        afterRename: () => {
          writeFileSync(join(root, "changed.txt"), "wxyz");
        },
      },
    );
    expect(different).toEqual({
      kind: "unconfirmed",
      path: "changed.txt",
      step: "read-back",
      message:
        "changed.txt was renamed, but read-back did not match the written bytes.",
    });

    const vanished = writeRootedFile(
      root,
      "vanished.txt",
      encode("abcd"),
      undefined,
      {
        afterRename: () => {
          unlinkSync(join(root, "vanished.txt"));
        },
      },
    );
    expect(vanished).toEqual({
      kind: "unconfirmed",
      path: "vanished.txt",
      step: "read-back",
      message:
        "vanished.txt was renamed, but read-back did not match the written bytes.",
    });

    const swappedToLink = writeRootedFile(
      root,
      "swapped.txt",
      encode("abcd"),
      undefined,
      {
        afterRename: () => {
          unlinkSync(join(root, "swapped.txt"));
          symlinkSync(outsideFile, join(root, "swapped.txt"));
        },
      },
    );
    expect(swappedToLink).toEqual({
      kind: "unconfirmed",
      path: "swapped.txt",
      step: "read-back",
      message:
        "swapped.txt was renamed, but read-back did not match the written bytes.",
    });
  });

  test("public entry exports writeRootedFile with arity 4 and hides the test seam", () => {
    const base = folder("rooted-write-entry-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    let seamCalled = false;

    Reflect.apply(publicWriteRootedFile, undefined, [
      root,
      "public.txt",
      encode("via-entry"),
      undefined,
      {
        afterRename: () => {
          seamCalled = true;
        },
      },
    ]);

    expect(publicWriteRootedFile.length).toBe(4);
    expect(seamCalled).toBe(false);
    const readBack = readRootedFile(root, "public.txt", limitBytes);
    expect(readBack.kind).toBe("read");
    if (readBack.kind === "read")
      expect(text(readBack.bytes)).toBe("via-entry");
  });

  test("rejects forged Uint8Array inputs and ignores a shadowed byteLength property", () => {
    const base = folder("rooted-write-brand-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const forged: unknown = Object.create(Uint8Array.prototype);
    expect(() => {
      Reflect.apply(writeRootedFile, undefined, [root, "bad.txt", forged]);
    }).toThrow("Rooted write bytes must be a Uint8Array.");

    const { proxy, revoke } = Proxy.revocable(encode("x"), {});
    revoke();
    expect(() => {
      Reflect.apply(writeRootedFile, undefined, [root, "revoked.txt", proxy]);
    }).toThrow("Rooted write bytes must be a Uint8Array.");

    const forgedInt8: unknown = Object.setPrototypeOf(
      new Int8Array([65, 66, 67]),
      Uint8Array.prototype,
    );
    expect(() => {
      Reflect.apply(writeRootedFile, undefined, [
        root,
        "forged-int8.txt",
        forgedInt8,
      ]);
    }).toThrow("Rooted write bytes must be a Uint8Array.");
    expect(existsSync(join(root, "forged-int8.txt"))).toBe(false);

    const forgedInt32: unknown = Object.setPrototypeOf(
      new Int32Array([0x04030201]),
      Uint8Array.prototype,
    );
    expect(() => {
      Reflect.apply(writeRootedFile, undefined, [
        root,
        "forged-int32.txt",
        forgedInt32,
      ]);
    }).toThrow("Rooted write bytes must be a Uint8Array.");
    expect(existsSync(join(root, "forged-int32.txt"))).toBe(false);

    const forgedClamped: unknown = Object.setPrototypeOf(
      new Uint8ClampedArray([65, 66, 67]),
      Uint8Array.prototype,
    );
    expect(() => {
      Reflect.apply(writeRootedFile, undefined, [
        root,
        "forged-clamped.txt",
        forgedClamped,
      ]);
    }).toThrow("Rooted write bytes must be a Uint8Array.");
    expect(existsSync(join(root, "forged-clamped.txt"))).toBe(false);

    const shadowed = encode("real");
    Object.defineProperty(shadowed, "byteLength", { value: 0 });
    const result = writeRootedFile(root, "shadowed.txt", shadowed);
    expect(result.kind).toBe("written");
    if (result.kind === "written") expect(result.facts.size).toBe(4);
  });

  test("refuses a parent folder swapped before create and writes nothing outside the root", () => {
    const base = folder("rooted-write-swap-before-create-");
    const root = join(base, "root");
    const realRoot = join(realpathSync.native(base), "root");
    const sub = join(root, "sub");
    const outsideDir = join(base, "outside");
    const outsideFile = join(outsideDir, "secret.txt");
    mkdirSync(sub, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outsideFile, "secret");

    let wroteOutside = false;
    const linkedResult = writeRootedFile(
      root,
      "sub/secret.txt",
      encode("PWNED"),
      undefined,
      {
        beforeCreate: () => {
          rmSync(sub, { recursive: true });
          symlinkSync(outsideDir, sub);
        },
        write: (fd, bytes, offset, length) => {
          wroteOutside = true;
          return writeSync(fd, bytes, offset, length);
        },
      },
    );
    expect(linkedResult).toEqual({
      kind: "refused",
      path: "sub/secret.txt",
      reason: "linked-folder",
      message: `sub/secret.txt parent folder ${join(realRoot, "sub")} changed to a symbolic link. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
    });
    expect(wroteOutside).toBe(false);
    expect(readFileSync(outsideFile, "utf8")).toBe("secret");
    const outsideTemps = readdirSync(outsideDir).filter(
      (name) => name !== "secret.txt",
    );
    expect(outsideTemps.length).toBe(1);
    expect(readFileSync(join(outsideDir, outsideTemps[0] ?? ""), "utf8")).toBe(
      "",
    );

    const other = join(root, "other");
    mkdirSync(other, { recursive: true });
    const swappedDirResult = writeRootedFile(
      root,
      "other/note.txt",
      encode("REPLACED-DIR"),
      undefined,
      {
        beforeCreate: () => {
          renameSync(other, join(root, "other-old"));
          mkdirSync(other, { recursive: true });
        },
      },
    );
    expect(swappedDirResult).toEqual({
      kind: "refused",
      path: "other/note.txt",
      reason: "outside-root",
      message:
        "other/note.txt changed between open and verification. Repair: retry once nothing is replacing the path.",
    });
    expect(existsSync(join(other, "note.txt"))).toBe(false);

    const intact = join(root, "intact");
    mkdirSync(intact, { recursive: true });
    let intactTemp = "";
    const targetSwappedBeforeCreate = writeRootedFile(
      root,
      "intact/link.txt",
      encode("data"),
      undefined,
      {
        beforeCreate: (tempPath) => {
          intactTemp = tempPath;
          symlinkSync(outsideFile, join(intact, "link.txt"));
        },
      },
    );
    expect(targetSwappedBeforeCreate).toEqual({
      kind: "refused",
      path: "intact/link.txt",
      reason: "symbolic-link",
      message: `intact/link.txt is a symbolic link. Repair: replace the link with a regular file inside ${realRoot}.`,
    });
    expect(existsSync(intactTemp)).toBe(false);
    expect(readdirSync(intact)).toEqual(["link.txt"]);
  });

  test("refuses a parent folder swapped before rename and writes nothing outside the root", () => {
    const base = folder("rooted-write-swap-before-rename-");
    const root = join(base, "root");
    const realRoot = join(realpathSync.native(base), "root");
    const sub = join(root, "sub");
    const outsideDir = join(base, "outside");
    const moved = join(outsideDir, "moved");
    mkdirSync(sub, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    const result = writeRootedFile(
      root,
      "sub/target.txt",
      encode("ESCAPED"),
      undefined,
      {
        beforeRename: () => {
          renameSync(sub, moved);
          symlinkSync(moved, sub);
        },
      },
    );
    expect(result).toEqual({
      kind: "refused",
      path: "sub/target.txt",
      reason: "linked-folder",
      message: `sub/target.txt parent folder ${join(realRoot, "sub")} changed to a symbolic link. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
    });
    expect(existsSync(join(moved, "target.txt"))).toBe(false);
    expect(readdirSync(moved).length).toBe(1);
  });

  test("refuses a target or temporary file swapped before rename and removes the temporary file", async () => {
    const base = folder("rooted-write-target-swap-");
    const root = join(base, "root");
    const realRoot = join(realpathSync.native(base), "root");
    const outsideDir = join(base, "outside");
    const outsideFile = join(outsideDir, "secret.txt");
    mkdirSync(root, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });
    writeFileSync(outsideFile, "secret");

    let linkTemp = "";
    const linkSwap = writeRootedFile(
      root,
      "target-link.txt",
      encode("data"),
      undefined,
      {
        beforeRename: (tempPath) => {
          linkTemp = tempPath;
          symlinkSync(outsideFile, join(root, "target-link.txt"));
        },
      },
    );
    expect(linkSwap).toEqual({
      kind: "refused",
      path: "target-link.txt",
      reason: "symbolic-link",
      message: `target-link.txt is a symbolic link. Repair: replace the link with a regular file inside ${realRoot}.`,
    });
    expect(existsSync(linkTemp)).toBe(false);
    expect(readFileSync(outsideFile, "utf8")).toBe("secret");

    let hardTemp = "";
    const hardSwap = writeRootedFile(
      root,
      "target-hard.txt",
      encode("data"),
      undefined,
      {
        beforeRename: (tempPath) => {
          hardTemp = tempPath;
          linkSync(outsideFile, join(root, "target-hard.txt"));
        },
      },
    );
    expect(hardSwap).toEqual({
      kind: "refused",
      path: "target-hard.txt",
      reason: "hard-link",
      message:
        "target-hard.txt is a hard link (link count 2). Repair: replace it with a copy, or remove the other link.",
    });
    expect(existsSync(hardTemp)).toBe(false);
    expect(readFileSync(outsideFile, "utf8")).toBe("secret");

    const stagedFifo = join(base, "staged-pipe");
    const madeFifo = await spawnBounded(["mkfifo", stagedFifo], {
      boundMilliseconds: 3_000,
    });
    expect(madeFifo.exit).toBe(0);
    let fifoTemp = "";
    const fifoSwap = writeRootedFile(
      root,
      "target-fifo.txt",
      encode("data"),
      undefined,
      {
        beforeRename: (tempPath) => {
          fifoTemp = tempPath;
          renameSync(stagedFifo, join(root, "target-fifo.txt"));
        },
      },
    );
    expect(fifoSwap).toEqual({
      kind: "refused",
      path: "target-fifo.txt",
      reason: "not-regular",
      message: `target-fifo.txt is not a regular file. Repair: replace it with a regular file inside ${realRoot}.`,
    });
    expect(existsSync(fifoTemp)).toBe(false);

    let tempHardPath = "";
    const tempHardSwap = writeRootedFile(
      root,
      "temp-hard.txt",
      encode("data"),
      undefined,
      {
        beforeRename: (tempPath) => {
          tempHardPath = tempPath;
          linkSync(tempPath, join(root, "extra-link.txt"));
        },
      },
    );
    expect(tempHardSwap).toEqual({
      kind: "refused",
      path: "temp-hard.txt",
      reason: "hard-link",
      message:
        "temp-hard.txt is a hard link (link count 2). Repair: replace it with a copy, or remove the other link.",
    });
    expect(existsSync(tempHardPath)).toBe(false);
    expect(existsSync(join(root, "temp-hard.txt"))).toBe(false);

    let tempReplacedPath = "";
    const tempReplaced = writeRootedFile(
      root,
      "temp-replaced.txt",
      encode("data"),
      undefined,
      {
        beforeRename: (tempPath) => {
          tempReplacedPath = tempPath;
          renameSync(tempPath, join(root, "temp-old"));
          writeFileSync(tempPath, "forged");
        },
      },
    );
    expect(tempReplaced).toEqual({
      kind: "refused",
      path: "temp-replaced.txt",
      reason: "outside-root",
      message:
        "temp-replaced.txt changed between open and verification. Repair: retry once nothing is replacing the path.",
    });
    expect(readFileSync(tempReplacedPath, "utf8")).toBe("forged");
    expect(existsSync(join(root, "temp-replaced.txt"))).toBe(false);
  }, 10_000);

  test("leaves files outside the root untouched when the parent is swapped before rename", () => {
    const base = folder("rooted-write-outside-victim-");
    const root = join(base, "root");
    const realRoot = join(realpathSync.native(base), "root");
    const sub = join(root, "sub");
    const moved = join(base, "moved");
    const outsideDir = join(base, "outside");
    mkdirSync(sub, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    let victimPath = "";
    const result = writeRootedFile(
      root,
      "sub/target.txt",
      encode("ESCAPED"),
      undefined,
      {
        beforeRename: (tempPath) => {
          victimPath = join(outsideDir, tempPath.slice(sub.length + 1));
          writeFileSync(victimPath, "PRECIOUS_OUTSIDE_DATA");
          renameSync(sub, moved);
          symlinkSync(outsideDir, sub);
        },
      },
    );
    expect(result).toEqual({
      kind: "refused",
      path: "sub/target.txt",
      reason: "linked-folder",
      message: `sub/target.txt parent folder ${join(realRoot, "sub")} changed to a symbolic link. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
    });
    expect(readFileSync(victimPath, "utf8")).toBe("PRECIOUS_OUTSIDE_DATA");
    expect(existsSync(join(outsideDir, "target.txt"))).toBe(false);
  });

  test("returns the refusal when the temporary file is replaced with a folder before rename", () => {
    const base = folder("rooted-write-temp-dir-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    let dirTemp = "";
    const result = writeRootedFile(
      root,
      "target.txt",
      encode("data"),
      undefined,
      {
        beforeRename: (tempPath) => {
          dirTemp = tempPath;
          renameSync(tempPath, join(root, "temp-old"));
          mkdirSync(tempPath);
        },
      },
    );
    expect(result).toEqual({
      kind: "refused",
      path: "target.txt",
      reason: "outside-root",
      message:
        "target.txt changed between open and verification. Repair: retry once nothing is replacing the path.",
    });
    expect(existsSync(dirTemp)).toBe(true);
    expect(existsSync(join(root, "target.txt"))).toBe(false);
  });

  test("refuses a parent swapped to a new folder or a symlink without the temp file, and a vanished temp file", () => {
    const base = folder("rooted-write-parent-before-missing-");
    const root = join(base, "root");
    const realRoot = join(realpathSync.native(base), "root");
    const subLink = join(root, "sub-link");
    const subNew = join(root, "sub-new");
    const outsideEmpty = join(base, "outside-empty");
    mkdirSync(subLink, { recursive: true });
    mkdirSync(subNew, { recursive: true });
    mkdirSync(outsideEmpty, { recursive: true });

    const linked = writeRootedFile(
      root,
      "sub-link/a.txt",
      encode("data"),
      undefined,
      {
        beforeRename: () => {
          renameSync(subLink, join(base, "sub-link-old"));
          symlinkSync(outsideEmpty, subLink);
        },
      },
    );
    expect(linked).toEqual({
      kind: "refused",
      path: "sub-link/a.txt",
      reason: "linked-folder",
      message: `sub-link/a.txt parent folder ${join(realRoot, "sub-link")} changed to a symbolic link. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
    });

    const replacedDir = writeRootedFile(
      root,
      "sub-new/b.txt",
      encode("data"),
      undefined,
      {
        beforeRename: () => {
          renameSync(subNew, join(base, "sub-new-old"));
          mkdirSync(subNew);
        },
      },
    );
    expect(replacedDir).toEqual({
      kind: "refused",
      path: "sub-new/b.txt",
      reason: "outside-root",
      message:
        "sub-new/b.txt changed between open and verification. Repair: retry once nothing is replacing the path.",
    });

    const vanishedTemp = writeRootedFile(
      root,
      "vanished.txt",
      encode("data"),
      undefined,
      {
        beforeRename: (tempPath) => {
          unlinkSync(tempPath);
        },
      },
    );
    expect(vanishedTemp).toEqual({
      kind: "refused",
      path: "vanished.txt",
      reason: "outside-root",
      message:
        "vanished.txt changed between open and verification. Repair: retry once nothing is replacing the path.",
    });
  });

  test("keeps the temporary descriptor open across pre-rename recheck and rename", () => {
    const base = folder("rooted-write-pin-inode-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const events: string[] = [];

    const result = writeRootedFile(
      root,
      "pinned.txt",
      encode("pinned"),
      undefined,
      {
        sync: (fd) => {
          events.push("sync");
          fsyncSync(fd);
        },
        beforeRename: () => {
          events.push("beforeRename");
        },
        close: (fd) => {
          events.push("close");
          closeSync(fd);
        },
      },
    );

    expect(result.kind).toBe("written");
    expect(events).toEqual(["sync", "beforeRename", "close"]);
  });

  test("closes the temporary descriptor once and returns the refusal when close fails on a post-open refusal", () => {
    const base = folder("rooted-write-no-double-close-");
    const root = join(base, "root");
    const realRoot = join(realpathSync.native(base), "root");
    const sub = join(root, "sub");
    const outsideDir = join(base, "outside");
    mkdirSync(sub, { recursive: true });
    mkdirSync(outsideDir, { recursive: true });

    let closeCalls = 0;
    const result = writeRootedFile(
      root,
      "sub/secret.txt",
      encode("data"),
      undefined,
      {
        beforeCreate: () => {
          rmSync(sub, { recursive: true });
          symlinkSync(outsideDir, sub);
        },
        close: (fd) => {
          closeCalls += 1;
          closeSync(fd);
          throw new Error("close boom on refused");
        },
      },
    );

    expect(result).toEqual({
      kind: "refused",
      path: "sub/secret.txt",
      reason: "linked-folder",
      message: `sub/secret.txt parent folder ${join(realRoot, "sub")} changed to a symbolic link. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
    });
    expect(closeCalls).toBe(1);
  });

  test("removes the temporary file when writeAll fails", () => {
    const base = folder("rooted-write-writeall-fail-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const target = join(root, "target.txt");
    writeFileSync(target, "original");

    expect(() =>
      writeRootedFile(root, "target.txt", encode("partial"), undefined, {
        write: () => 0,
      }),
    ).toThrow("Short write to temporary file for target.txt.");

    expect(readdirSync(root)).toEqual(["target.txt"]);
    expect(readFileSync(target, "utf8")).toBe("original");
  });

  test("removes the temporary file when sync fails", () => {
    const base = folder("rooted-write-sync-fail-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const target = join(root, "target.txt");
    writeFileSync(target, "original");

    expect(() =>
      writeRootedFile(root, "target.txt", encode("partial"), undefined, {
        sync: () => {
          throw new Error("sync failed");
        },
      }),
    ).toThrow("sync failed");

    expect(readdirSync(root)).toEqual(["target.txt"]);
    expect(readFileSync(target, "utf8")).toBe("original");
  });

  test("propagates closeSync failure after rename without leaving a temporary file", () => {
    const base = folder("rooted-write-close-fail-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const target = join(root, "target.txt");
    writeFileSync(target, "original");

    let closeCalls = 0;
    expect(() =>
      writeRootedFile(root, "target.txt", encode("renamed"), undefined, {
        close: (fd) => {
          closeCalls += 1;
          closeSync(fd);
          throw new Error("close failed");
        },
      }),
    ).toThrow("close failed");

    expect(closeCalls).toBe(1);
    expect(readdirSync(root)).toEqual(["target.txt"]);
    expect(readFileSync(target, "utf8")).toBe("renamed");
  });

  test("refuses a root swapped for a symlink after open on read, before rename on write, and during cleanup", () => {
    const base = folder("rooted-root-swap-");
    const root = join(base, "root");
    const realBase = realpathSync.native(base);
    const realRoot = join(realBase, "root");
    mkdirSync(join(root, "sub"), { recursive: true });
    writeFileSync(join(root, "target.txt"), "root-original");
    writeFileSync(join(root, "sub", "target.txt"), "sub-original");

    const swapTo = (name: string): string => {
      const outside = join(realBase, name);
      renameSync(realRoot, outside);
      symlinkSync(outside, realRoot);
      return outside;
    };
    const restoreFrom = (outside: string): void => {
      rmSync(realRoot);
      renameSync(outside, realRoot);
    };

    let readOutside = "";
    const readDirect = readRootedFile(root, "target.txt", limitBytes, {
      afterOpen: () => {
        readOutside = swapTo("outside-read-direct");
      },
    });
    expect(readDirect).toEqual({
      kind: "refused",
      path: "target.txt",
      reason: "linked-folder",
      message: `target.txt parent folder ${realRoot} changed to a symbolic link. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
    });
    expect(readFileSync(join(readOutside, "target.txt"), "utf8")).toBe(
      "root-original",
    );
    restoreFrom(readOutside);

    let readNestedOutside = "";
    const readNested = readRootedFile(root, "sub/target.txt", limitBytes, {
      afterOpen: () => {
        readNestedOutside = swapTo("outside-read-nested");
      },
    });
    expect(readNested).toEqual({
      kind: "refused",
      path: "sub/target.txt",
      reason: "linked-folder",
      message: `sub/target.txt parent folder ${join(realRoot, "sub")} changed to a symbolic link. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
    });
    restoreFrom(readNestedOutside);

    let writeDirectOutside = "";
    const writeDirect = writeRootedFile(
      root,
      "target.txt",
      encode("escaped"),
      undefined,
      {
        beforeRename: () => {
          writeDirectOutside = swapTo("outside-write-direct");
        },
      },
    );
    expect(writeDirect).toEqual({
      kind: "refused",
      path: "target.txt",
      reason: "linked-folder",
      message: `target.txt parent folder ${realRoot} changed to a symbolic link. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
    });
    expect(readFileSync(join(writeDirectOutside, "target.txt"), "utf8")).toBe(
      "root-original",
    );
    expect(
      readdirSync(writeDirectOutside).some((name) =>
        name.startsWith(".target.txt.tmp-"),
      ),
    ).toBe(true);
    restoreFrom(writeDirectOutside);

    let writeNestedOutside = "";
    const writeNested = writeRootedFile(
      root,
      "sub/new-file.txt",
      encode("escaped-write"),
      undefined,
      {
        beforeRename: () => {
          writeNestedOutside = swapTo("outside-write-nested");
        },
      },
    );
    expect(writeNested).toEqual({
      kind: "refused",
      path: "sub/new-file.txt",
      reason: "linked-folder",
      message: `sub/new-file.txt parent folder ${join(realRoot, "sub")} changed to a symbolic link. Repair: replace the symbolic link with a real folder inside ${realRoot}.`,
    });
    expect(existsSync(join(writeNestedOutside, "sub", "new-file.txt"))).toBe(
      false,
    );
    expect(
      readdirSync(join(writeNestedOutside, "sub")).some((name) =>
        name.startsWith(".new-file.txt.tmp-"),
      ),
    ).toBe(true);
    restoreFrom(writeNestedOutside);

    let cleanupOutside = "";
    let createdTemp = "";
    expect(() =>
      writeRootedFile(
        root,
        "sub/cleanup.txt",
        encode("cleanup-escape"),
        undefined,
        {
          beforeRename: (tempPath) => {
            createdTemp = basename(tempPath);
            cleanupOutside = swapTo("outside-write-cleanup");
            throw new Error("swap before cleanup");
          },
        },
      ),
    ).toThrow("swap before cleanup");
    expect(existsSync(join(cleanupOutside, "sub", "cleanup.txt"))).toBe(false);
    expect(existsSync(join(cleanupOutside, "sub", createdTemp))).toBe(true);
    restoreFrom(cleanupOutside);
  });

  test("syncs the parent folder after renaming the temporary file", () => {
    const base = folder("rooted-write-folder-sync-order-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const events: string[] = [];

    const result = writeRootedFile(
      root,
      "target.txt",
      encode("durable"),
      undefined,
      {
        sync: (fd) => {
          events.push("file-sync");
          fsyncSync(fd);
        },
        rename: (from, to) => {
          events.push("rename");
          renameSync(from, to);
        },
        syncFolder: (fd) => {
          events.push("folder-sync");
          fsyncSync(fd);
        },
      },
    );

    expect(result.kind).toBe("written");
    expect(events).toEqual(["file-sync", "rename", "folder-sync"]);
    expect(readdirSync(root)).toEqual(["target.txt"]);
    expect(readFileSync(join(root, "target.txt"), "utf8")).toBe("durable");
  });

  test("returns failed with step and code across pre-rename and rename error classes, leaving the target unchanged and no temporary file", () => {
    const base = folder("rooted-write-step-failures-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const target = join(root, "target.txt");

    const cases = [
      { step: "open", code: "EACCES", action: "open" },
      { step: "open", code: "EEXIST", action: "open" },
      { step: "open", code: "ENOSPC", action: "open" },
      { step: "write", code: "ENOSPC", action: "write" },
      { step: "write", code: "EIO", action: "write" },
      { step: "write", code: "EDQUOT", action: "write" },
      { step: "file-sync", code: "EIO", action: "sync" },
      { step: "file-sync", code: "ENOSPC", action: "sync" },
      { step: "file-sync", code: "EROFS", action: "sync" },
      { step: "rename", code: "EXDEV", action: "rename" },
      { step: "rename", code: "EACCES", action: "rename" },
      { step: "rename", code: "EIO", action: "rename" },
    ] as const;

    for (const row of cases) {
      writeFileSync(target, "original");
      const err = codedError(row.code, `${row.step} failed with ${row.code}`);
      const seam =
        row.step === "open"
          ? {
              open: () => {
                throw err;
              },
            }
          : row.step === "write"
            ? {
                write: () => {
                  throw err;
                },
              }
            : row.step === "file-sync"
              ? {
                  sync: () => {
                    throw err;
                  },
                }
              : {
                  rename: () => {
                    throw err;
                  },
                };

      const result = writeRootedFile(
        root,
        "target.txt",
        encode("new"),
        undefined,
        seam,
      );
      expect(result).toEqual({
        kind: "failed",
        path: "target.txt",
        step: row.step,
        code: row.code,
        message: `target.txt could not ${row.action} temporary file (${row.code}).`,
      });
      expect(readdirSync(root)).toEqual(["target.txt"]);
      expect(readFileSync(target, "utf8")).toBe("original");
    }

    writeFileSync(target, "original");
    expect(() =>
      writeRootedFile(root, "target.txt", encode("new"), undefined, {
        open: () => {
          throw new Error("uncoded open bug");
        },
      }),
    ).toThrow("uncoded open bug");
    expect(readdirSync(root)).toEqual(["target.txt"]);
    expect(readFileSync(target, "utf8")).toBe("original");

    expect(() =>
      writeRootedFile(root, "target.txt", encode("new"), undefined, {
        rename: () => {
          throw new Error("uncoded rename bug");
        },
      }),
    ).toThrow("uncoded rename bug");
    expect(readdirSync(root)).toEqual(["target.txt"]);
    expect(readFileSync(target, "utf8")).toBe("original");
  });

  test("returns unconfirmed with step folder-sync when folder sync fails or the parent folder is swapped after rename", () => {
    const base = folder("rooted-write-folder-sync-fail-");
    const root = join(base, "root");
    const sub = join(root, "sub");
    mkdirSync(sub, { recursive: true });

    for (const code of ["EIO", "EROFS"] as const) {
      const syncFail = writeRootedFile(
        root,
        "target.txt",
        encode("written"),
        undefined,
        {
          syncFolder: () => {
            throw codedError(code, `folder sync ${code}`);
          },
        },
      );
      expect(syncFail).toEqual({
        kind: "unconfirmed",
        path: "target.txt",
        step: "folder-sync",
        code,
        message: `target.txt was renamed, but syncing its parent folder failed (${code}).`,
      });
      expect(readFileSync(join(root, "target.txt"), "utf8")).toBe("written");
      expect(readdirSync(root).sort()).toEqual(["sub", "target.txt"]);
    }

    let syncedSwappedDir = false;
    const movedDir = join(base, "moved-dir");
    const swappedDir = writeRootedFile(
      root,
      "sub/note.txt",
      encode("body"),
      undefined,
      {
        afterRename: () => {
          renameSync(sub, movedDir);
          mkdirSync(sub, { recursive: true });
          writeFileSync(join(sub, "note.txt"), "body");
        },
        syncFolder: (fd) => {
          syncedSwappedDir = true;
          fsyncSync(fd);
        },
      },
    );
    expect(swappedDir).toEqual({
      kind: "unconfirmed",
      path: "sub/note.txt",
      step: "folder-sync",
      message:
        "sub/note.txt was renamed, but its parent folder changed before folder sync.",
    });
    expect(syncedSwappedDir).toBe(false);

    const subLink = join(root, "sub-link");
    const movedLink = join(base, "moved-link");
    mkdirSync(subLink, { recursive: true });
    let syncedSwappedLink = false;
    const swappedLink = writeRootedFile(
      root,
      "sub-link/note.txt",
      encode("body"),
      undefined,
      {
        afterRename: () => {
          renameSync(subLink, movedLink);
          symlinkSync(movedLink, subLink);
        },
        syncFolder: (fd) => {
          syncedSwappedLink = true;
          fsyncSync(fd);
        },
      },
    );
    expect(swappedLink.kind).toBe("unconfirmed");
    if (
      swappedLink.kind === "unconfirmed" &&
      swappedLink.step === "folder-sync"
    ) {
      expect(swappedLink.path).toBe("sub-link/note.txt");
      expect(swappedLink.code).toMatch(/^(ELOOP|EMLINK|ENOTDIR)$/);
      expect(swappedLink.message).toBe(
        `sub-link/note.txt was renamed, but syncing its parent folder failed (${String(swappedLink.code)}).`,
      );
    } else {
      throw new Error("Expected folder-sync unconfirmed result.");
    }
    expect(syncedSwappedLink).toBe(false);

    const subRemoved = join(root, "sub-removed");
    mkdirSync(subRemoved, { recursive: true });
    let syncedRemoved = false;
    const removedDir = writeRootedFile(
      root,
      "sub-removed/note.txt",
      encode("body"),
      undefined,
      {
        afterRename: () => {
          rmSync(subRemoved, { recursive: true });
        },
        syncFolder: (fd) => {
          syncedRemoved = true;
          fsyncSync(fd);
        },
      },
    );
    expect(removedDir).toEqual({
      kind: "unconfirmed",
      path: "sub-removed/note.txt",
      step: "folder-sync",
      code: "ENOENT",
      message:
        "sub-removed/note.txt was renamed, but syncing its parent folder failed (ENOENT).",
    });
    expect(syncedRemoved).toBe(false);

    expect(() =>
      writeRootedFile(root, "uncoded.txt", encode("body"), undefined, {
        syncFolder: () => {
          throw new Error("uncoded folder sync bug");
        },
      }),
    ).toThrow("uncoded folder sync bug");
  });

  test("writes durably on the real filesystem with no seam, leaves no temporary file, and reads back", () => {
    const base = folder("rooted-write-real-fs-");
    const root = join(base, "root");
    const nested = join(root, "nested");
    mkdirSync(nested, { recursive: true });

    const first = publicWriteRootedFile(
      root,
      "nested/durable.txt",
      encode("first-durable"),
    );
    expect(first.kind).toBe("written");
    expect(readdirSync(nested)).toEqual(["durable.txt"]);
    const readFirst = readRootedFile(root, "nested/durable.txt", limitBytes);
    expect(readFirst.kind).toBe("read");
    if (first.kind === "written" && readFirst.kind === "read") {
      expect(text(readFirst.bytes)).toBe("first-durable");
      expect(first.facts).toEqual(readFirst.facts);
    }

    const second = publicWriteRootedFile(
      root,
      "nested/durable.txt",
      encode("second-durable"),
    );
    expect(second.kind).toBe("written");
    expect(readdirSync(nested)).toEqual(["durable.txt"]);
    const readSecond = readRootedFile(root, "nested/durable.txt", limitBytes);
    expect(readSecond.kind).toBe("read");
    if (second.kind === "written" && readSecond.kind === "read") {
      expect(text(readSecond.bytes)).toBe("second-durable");
      expect(second.facts).toEqual(readSecond.facts);
    }
  });
});

describe("writeRootedFile options", () => {
  test("applies explicit mode via fchmod before writing bytes, independent of umask, and before publication", async () => {
    const base = folder("rooted-write-mode-umask-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const entryPath = join(
      import.meta.dir,
      "..",
      "..",
      "kernel",
      "src",
      "shared",
      "rooted-file-entry.ts",
    );

    const runWithUmask = async (
      mask: number,
      name: string,
      mode: number,
    ): Promise<void> => {
      const script = [
        `import { writeRootedFile } from ${JSON.stringify(entryPath)};`,
        `process.umask(${String(mask)});`,
        `const result = writeRootedFile(${JSON.stringify(root)}, ${JSON.stringify(name)}, new TextEncoder().encode("secret"), { mode: ${String(mode)} });`,
        "process.stdout.write(JSON.stringify(result));",
      ].join("\n");
      const ran = await spawnBounded([process.execPath, "-e", script], {
        boundMilliseconds: 5_000,
      });
      expect({ exit: ran.exit, stderr: ran.stderr }).toEqual({
        exit: 0,
        stderr: "",
      });
      const parsed: unknown = JSON.parse(ran.stdout);
      expect(parsed).toMatchObject({ kind: "written" });
      expect(statSync(join(root, name)).mode & 0o7777).toBe(mode);
    };

    await runWithUmask(0o000, "private-0600.txt", 0o600);
    await runWithUmask(0o077, "shared-0644.txt", 0o644);

    const events: string[] = [];
    let observedTempMode: number | undefined;
    const result = writeRootedFile(
      root,
      "ordered.txt",
      encode("ordered-bytes"),
      { mode: 0o600 },
      {
        fchmod: (fd, mode) => {
          events.push(`fchmod:${mode.toString(8)}`);
          fchmodSync(fd, mode);
        },
        write: (fd, bytes, offset, length) => {
          events.push("write");
          return writeSync(fd, bytes, offset, length);
        },
        sync: (fd) => {
          events.push("file-sync");
          fsyncSync(fd);
        },
        beforeRename: (tempPath) => {
          events.push("beforeRename");
          observedTempMode = lstatSync(tempPath).mode & 0o7777;
        },
      },
    );

    expect(result.kind).toBe("written");
    expect(events).toEqual([
      "fchmod:600",
      "write",
      "file-sync",
      "fchmod:600",
      "file-sync",
      "beforeRename",
    ]);
    expect(observedTempMode).toBe(0o600);
    expect(statSync(join(root, "ordered.txt")).mode & 0o7777).toBe(0o600);

    writeFileSync(join(root, "chmod-fail.txt"), "untouched");
    const chmodFail = writeRootedFile(
      root,
      "chmod-fail.txt",
      encode("new"),
      { mode: 0o600 },
      {
        fchmod: () => {
          throw codedError("EPERM", "fchmod EPERM");
        },
      },
    );
    expect(chmodFail).toEqual({
      kind: "failed",
      path: "chmod-fail.txt",
      step: "chmod",
      code: "EPERM",
      message: "chmod-fail.txt could not chmod temporary file (EPERM).",
    });
    expect(readFileSync(join(root, "chmod-fail.txt"), "utf8")).toBe(
      "untouched",
    );
    expect(readdirSync(root).filter((name) => name.includes(".tmp-"))).toEqual(
      [],
    );
  }, 15_000);

  test("accepts valid permission bit modes and rejects invalid modes or options before writing", () => {
    const base = folder("rooted-write-mode-class-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const validModes = [
      0o400, 0o600, 0o640, 0o644, 0o664, 0o700, 0o755,
    ] as const;

    for (const mode of validModes) {
      const name = `mode-${mode.toString(8)}.txt`;
      const result = publicWriteRootedFile(
        root,
        name,
        encode(`m-${mode.toString(8)}`),
        {
          mode,
        },
      );
      expect(result.kind).toBe("written");
      if (result.kind === "written") {
        expect(result.facts.mode & 0o7777).toBe(mode);
      }
      expect(statSync(join(root, name)).mode & 0o7777).toBe(mode);
    }

    const invalidModes: readonly unknown[] = [
      -1,
      0o10000,
      0o100644,
      0.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      "0644",
      null,
    ];
    for (const badMode of invalidModes) {
      expect(() => {
        Reflect.apply(publicWriteRootedFile, undefined, [
          root,
          "should-not-exist.txt",
          encode("bad"),
          { mode: badMode },
        ]);
      }).toThrow(
        /Rooted write mode must be "keep" or an integer between 0o0000 and 0o7777/,
      );
    }
    expect(() => {
      Reflect.apply(publicWriteRootedFile, undefined, [
        root,
        "should-not-exist.txt",
        encode("bad"),
        null,
      ]);
    }).toThrow("Rooted write options must be an object.");
    expect(() => {
      Reflect.apply(publicWriteRootedFile, undefined, [
        root,
        "should-not-exist.txt",
        encode("bad"),
        { createOnly: "yes" },
      ]);
    }).toThrow("Rooted write createOnly option must be a boolean.");
    expect(existsSync(join(root, "should-not-exist.txt"))).toBe(false);
    expect(readdirSync(root).filter((name) => name.includes(".tmp-"))).toEqual(
      [],
    );
  });

  test("preserves an existing target's mode with mode keep and falls back to the default mode when no target exists", () => {
    const base = folder("rooted-write-mode-keep-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const existing = join(root, "existing.txt");
    writeFileSync(existing, "before");
    chmodSync(existing, 0o640);

    const kept = publicWriteRootedFile(root, "existing.txt", encode("after"), {
      mode: "keep",
    });
    expect(kept.kind).toBe("written");
    if (kept.kind === "written") {
      expect(kept.facts.mode & 0o7777).toBe(0o640);
    }
    expect(statSync(existing).mode & 0o7777).toBe(0o640);
    expect(readFileSync(existing, "utf8")).toBe("after");

    const control = publicWriteRootedFile(
      root,
      "control-default.txt",
      encode("default"),
    );
    const fresh = publicWriteRootedFile(
      root,
      "fresh-keep.txt",
      encode("fresh"),
      { mode: "keep" },
    );
    expect(control.kind).toBe("written");
    expect(fresh.kind).toBe("written");
    if (control.kind === "written" && fresh.kind === "written") {
      expect(fresh.facts.mode & 0o7777).toBe(control.facts.mode & 0o7777);
    }
    expect(statSync(join(root, "fresh-keep.txt")).mode & 0o7777).toBe(
      statSync(join(root, "control-default.txt")).mode & 0o7777,
    );
  });

  test("returns unconfirmed with step read-back when the published file's mode does not match the expected mode", () => {
    const base = folder("rooted-write-readback-mode-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const explicit = writeRootedFile(
      root,
      "explicit.txt",
      encode("body"),
      { mode: 0o600 },
      {
        afterRename: () => {
          chmodSync(join(root, "explicit.txt"), 0o644);
        },
      },
    );
    expect(explicit).toEqual({
      kind: "unconfirmed",
      path: "explicit.txt",
      step: "read-back",
      message:
        "explicit.txt was published, but read-back mode 0644 did not match expected mode 0600.",
    });

    const keptTarget = join(root, "kept.txt");
    writeFileSync(keptTarget, "before");
    chmodSync(keptTarget, 0o640);
    const kept = writeRootedFile(
      root,
      "kept.txt",
      encode("after"),
      { mode: "keep" },
      {
        afterRename: () => {
          chmodSync(keptTarget, 0o600);
        },
      },
    );
    expect(kept).toEqual({
      kind: "unconfirmed",
      path: "kept.txt",
      step: "read-back",
      message:
        "kept.txt was published, but read-back mode 0600 did not match expected mode 0640.",
    });

    if (process.getuid?.() !== 0) {
      const writeOnly = publicWriteRootedFile(
        root,
        "write-only.txt",
        encode("hidden"),
        { mode: 0o200 },
      );
      expect(writeOnly).toEqual({
        kind: "unconfirmed",
        path: "write-only.txt",
        step: "read-back",
        message: "write-only.txt was published, but read-back failed (EACCES).",
      });
      expect(statSync(join(root, "write-only.txt")).mode & 0o7777).toBe(0o200);
      chmodSync(join(root, "write-only.txt"), 0o600);
    }
  });

  test("refuses createOnly over an existing file and leaves its bytes, mode, and folder untouched", () => {
    const base = folder("rooted-write-create-only-exists-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const target = join(root, "existing.txt");
    writeFileSync(target, "keep-me");
    chmodSync(target, 0o640);

    const refused = publicWriteRootedFile(
      root,
      "existing.txt",
      encode("clobber"),
      { createOnly: true },
    );
    expect(refused).toEqual({
      kind: "failed",
      path: "existing.txt",
      step: "already-exists",
      code: "EEXIST",
      message: "existing.txt already exists (EEXIST).",
    });
    expect(readFileSync(target, "utf8")).toBe("keep-me");
    expect(statSync(target).mode & 0o7777).toBe(0o640);
    expect(readdirSync(root)).toEqual(["existing.txt"]);
  });

  test("never replaces a racing creator's file when createOnly races between write and link", () => {
    const base = folder("rooted-write-create-only-race-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const target = join(root, "race.txt");
    let renameCalled = false;
    const raced = writeRootedFile(
      root,
      "race.txt",
      encode("loser"),
      { createOnly: true },
      {
        beforeRename: () => {
          writeFileSync(target, "winner");
          chmodSync(target, 0o640);
        },
        rename: () => {
          renameCalled = true;
          throw new Error("rename must not be called for createOnly");
        },
      },
    );
    expect(raced).toEqual({
      kind: "failed",
      path: "race.txt",
      step: "already-exists",
      code: "EEXIST",
      message: "race.txt already exists (EEXIST).",
    });
    expect(renameCalled).toBe(false);
    expect(readFileSync(target, "utf8")).toBe("winner");
    expect(statSync(target).mode & 0o7777).toBe(0o640);
    expect(readdirSync(root)).toEqual(["race.txt"]);
  });

  test("returns failed with step link on EPERM and ENOTSUP without falling back to rename, and unconfirmed with step unlink-temp when unlink fails after link", () => {
    const base = folder("rooted-write-create-only-errors-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    for (const code of ["EPERM", "ENOTSUP"] as const) {
      let renameCalled = false;
      const failed = writeRootedFile(
        root,
        `unsupported-${code}.txt`,
        encode("data"),
        { createOnly: true },
        {
          link: () => {
            throw codedError(code, `link ${code}`);
          },
          rename: () => {
            renameCalled = true;
            throw new Error("rename must not be called on link failure");
          },
        },
      );
      expect(failed).toEqual({
        kind: "failed",
        path: `unsupported-${code}.txt`,
        step: "link",
        code,
        message: `unsupported-${code}.txt could not link temporary file (${code}).`,
      });
      expect(renameCalled).toBe(false);
      expect(existsSync(join(root, `unsupported-${code}.txt`))).toBe(false);
      expect(
        readdirSync(root).filter((name) => name.includes(".tmp-")),
      ).toEqual([]);
    }

    let linkedTempPath = "";
    const unlinkFail = writeRootedFile(
      root,
      "unlink-fail.txt",
      encode("published-body"),
      { createOnly: true },
      {
        beforeRename: (tempPath) => {
          linkedTempPath = tempPath;
        },
        unlink: () => {
          throw codedError("EIO", "unlink EIO");
        },
      },
    );
    expect(unlinkFail).toEqual({
      kind: "unconfirmed",
      path: "unlink-fail.txt",
      step: "unlink-temp",
      code: "EIO",
      message:
        "unlink-fail.txt was linked, but removing its temporary file failed (EIO).",
    });
    expect(readFileSync(join(root, "unlink-fail.txt"), "utf8")).toBe(
      "published-body",
    );
    if (linkedTempPath !== "" && existsSync(linkedTempPath))
      unlinkSync(linkedTempPath);

    const events: string[] = [];
    const ordered = writeRootedFile(
      root,
      "create-order.txt",
      encode("ordered"),
      { createOnly: true },
      {
        sync: (fd) => {
          events.push("file-sync");
          fsyncSync(fd);
        },
        link: (from, to) => {
          events.push("link");
          linkSync(from, to);
        },
        unlink: (path) => {
          events.push("unlink");
          unlinkSync(path);
        },
        syncFolder: (fd) => {
          events.push("folder-sync");
          fsyncSync(fd);
        },
      },
    );
    expect(ordered.kind).toBe("written");
    expect(events).toEqual(["file-sync", "link", "unlink", "folder-sync"]);
    expect(readdirSync(root).filter((name) => name.includes(".tmp-"))).toEqual(
      [],
    );
  });

  test("writes with explicit mode, mode keep, and createOnly on the real filesystem with no seam and leaves no temporary file", () => {
    const base = folder("rooted-write-options-real-fs-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const explicit = publicWriteRootedFile(
      root,
      "explicit.txt",
      encode("explicit-body"),
      { mode: 0o600 },
    );
    expect(explicit.kind).toBe("written");
    expect(statSync(join(root, "explicit.txt")).mode & 0o7777).toBe(0o600);
    expect(readdirSync(root)).toEqual(["explicit.txt"]);

    const kept = publicWriteRootedFile(
      root,
      "explicit.txt",
      encode("kept-body"),
      { mode: "keep" },
    );
    expect(kept.kind).toBe("written");
    expect(statSync(join(root, "explicit.txt")).mode & 0o7777).toBe(0o600);
    expect(readFileSync(join(root, "explicit.txt"), "utf8")).toBe("kept-body");
    expect(readdirSync(root)).toEqual(["explicit.txt"]);

    const created = publicWriteRootedFile(
      root,
      "created.txt",
      encode("created-body"),
      { createOnly: true, mode: 0o640 },
    );
    expect(created.kind).toBe("written");
    expect(statSync(join(root, "created.txt")).mode & 0o7777).toBe(0o640);
    expect(readFileSync(join(root, "created.txt"), "utf8")).toBe(
      "created-body",
    );
    expect(readdirSync(root).sort()).toEqual(["created.txt", "explicit.txt"]);

    const duplicate = publicWriteRootedFile(
      root,
      "created.txt",
      encode("second-body"),
      { createOnly: true, mode: 0o600 },
    );
    expect(duplicate).toEqual({
      kind: "failed",
      path: "created.txt",
      step: "already-exists",
      code: "EEXIST",
      message: "created.txt already exists (EEXIST).",
    });
    expect(statSync(join(root, "created.txt")).mode & 0o7777).toBe(0o640);
    expect(readFileSync(join(root, "created.txt"), "utf8")).toBe(
      "created-body",
    );
    expect(readdirSync(root).sort()).toEqual(["created.txt", "explicit.txt"]);
  });

  test("preserves setuid and setgid modes with explicit mode and mode keep on the real filesystem", () => {
    const base = folder("rooted-write-special-bits-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const suid = publicWriteRootedFile(root, "suid.txt", encode("suid-body"), {
      mode: 0o4755,
    });
    expect(suid.kind).toBe("written");
    if (suid.kind === "written") {
      expect(suid.facts.mode & 0o7777).toBe(0o4755);
    }
    expect(statSync(join(root, "suid.txt")).mode & 0o7777).toBe(0o4755);
    expect(readFileSync(join(root, "suid.txt"), "utf8")).toBe("suid-body");

    const keptSuid = publicWriteRootedFile(
      root,
      "suid.txt",
      encode("suid-kept"),
      { mode: "keep" },
    );
    expect(keptSuid.kind).toBe("written");
    if (keptSuid.kind === "written") {
      expect(keptSuid.facts.mode & 0o7777).toBe(0o4755);
    }
    expect(statSync(join(root, "suid.txt")).mode & 0o7777).toBe(0o4755);
    expect(readFileSync(join(root, "suid.txt"), "utf8")).toBe("suid-kept");

    const rootGid = statSync(root).gid;
    const ownerGroups = new Set<number>();
    const gid = process.getgid?.();
    if (gid !== undefined) ownerGroups.add(gid);
    const egid = process.getegid?.();
    if (egid !== undefined) ownerGroups.add(egid);
    for (const group of process.getgroups?.() ?? []) ownerGroups.add(group);
    if (ownerGroups.has(rootGid)) {
      const sgid = publicWriteRootedFile(
        root,
        "sgid.txt",
        encode("sgid-body"),
        { mode: 0o2755 },
      );
      expect(sgid.kind).toBe("written");
      if (sgid.kind === "written") {
        expect(sgid.facts.mode & 0o7777).toBe(0o2755);
      }
      expect(statSync(join(root, "sgid.txt")).mode & 0o7777).toBe(0o2755);
      expect(readFileSync(join(root, "sgid.txt"), "utf8")).toBe("sgid-body");
    } else {
      const skipReason = `owner is not in root directory group ${String(rootGid)}`;
      expect(skipReason.length).toBeGreaterThan(0);
    }
  });

  test("returns failed with step chmod and leaves target untouched when descriptor mode does not match after re-fchmod", () => {
    const base = folder("rooted-write-mode-mismatch-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const target = join(root, "target.txt");
    writeFileSync(target, "untouched");
    chmodSync(target, 0o644);

    let fchmodCalls = 0;
    const result = writeRootedFile(
      root,
      "target.txt",
      encode("replacement"),
      { mode: 0o600 },
      {
        fchmod: (fd, mode) => {
          fchmodCalls += 1;
          fchmodSync(fd, fchmodCalls === 1 ? mode : 0o644);
        },
      },
    );
    expect(fchmodCalls).toBe(2);
    expect(result).toEqual({
      kind: "failed",
      path: "target.txt",
      step: "chmod",
      code: "MODE_MISMATCH",
      message:
        "target.txt temporary file mode 0644 did not match expected mode 0600.",
    });
    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(statSync(target).mode & 0o7777).toBe(0o644);
    expect(readdirSync(root)).toEqual(["target.txt"]);
  });

  test("returns unconfirmed with step unlink-temp when the parent folder changes between link and temporary file removal", () => {
    const base = folder("rooted-write-unlink-parent-swap-");
    const root = join(base, "root");
    const sub = join(root, "sub");
    const moved = join(base, "moved");
    mkdirSync(sub, { recursive: true });

    let unlinkCalled = false;
    const result = writeRootedFile(
      root,
      "sub/note.txt",
      encode("linked-body"),
      { createOnly: true },
      {
        link: (from, to) => {
          linkSync(from, to);
          renameSync(sub, moved);
          symlinkSync(moved, sub);
        },
        unlink: (path) => {
          unlinkCalled = true;
          unlinkSync(path);
        },
      },
    );
    expect(unlinkCalled).toBe(false);
    expect(result).toEqual({
      kind: "unconfirmed",
      path: "sub/note.txt",
      step: "unlink-temp",
      message:
        "sub/note.txt was linked, but its parent folder changed before removing the temporary file.",
    });
    expect(readFileSync(join(moved, "note.txt"), "utf8")).toBe("linked-body");
  });

  test("returns unconfirmed with step unlink-temp when the temporary file changes between link and removal", () => {
    const base = folder("rooted-write-unlink-temp-swap-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    let unlinkCalled = false;
    let swappedTemp = "";
    const result = writeRootedFile(
      root,
      "note.txt",
      encode("linked-body"),
      { createOnly: true },
      {
        link: (from, to) => {
          linkSync(from, to);
          swappedTemp = from;
          renameSync(from, join(base, "original-temp"));
          writeFileSync(from, "forged");
        },
        unlink: (path) => {
          unlinkCalled = true;
          unlinkSync(path);
        },
      },
    );
    expect(unlinkCalled).toBe(false);
    expect(result).toEqual({
      kind: "unconfirmed",
      path: "note.txt",
      step: "unlink-temp",
      message:
        "note.txt was linked, but its temporary file changed before removal.",
    });
    expect(readFileSync(join(root, "note.txt"), "utf8")).toBe("linked-body");
    expect(readFileSync(swappedTemp, "utf8")).toBe("forged");
  });

  test("returns unconfirmed with step read-back when read-back throws a coded OS error", () => {
    const base = folder("rooted-write-readback-coded-error-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    if (process.getuid?.() !== 0) {
      const writeOnly = publicWriteRootedFile(
        root,
        "write-only.txt",
        encode("hidden"),
        { mode: 0o200 },
      );
      expect(writeOnly).toEqual({
        kind: "unconfirmed",
        path: "write-only.txt",
        step: "read-back",
        message: "write-only.txt was published, but read-back failed (EACCES).",
      });
      expect(statSync(join(root, "write-only.txt")).mode & 0o7777).toBe(0o200);
      chmodSync(join(root, "write-only.txt"), 0o600);
    }
  });

  test("syncs the temporary file descriptor after re-applying fchmod and before publication on both rename and createOnly paths", () => {
    const base = folder("rooted-write-mode-sync-order-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const renameEvents: string[] = [];
    const renamed = writeRootedFile(
      root,
      "rename-mode.txt",
      encode("rename-body"),
      { mode: 0o4755 },
      {
        fchmod: (fd, mode) => {
          renameEvents.push(`fchmod:${mode.toString(8)}`);
          fchmodSync(fd, mode);
        },
        write: (fd, bytes, offset, length) => {
          renameEvents.push("write");
          return writeSync(fd, bytes, offset, length);
        },
        sync: (fd) => {
          renameEvents.push("file-sync");
          fsyncSync(fd);
        },
        beforeRename: () => {
          renameEvents.push("beforeRename");
        },
        rename: (from, to) => {
          renameEvents.push("rename");
          renameSync(from, to);
        },
      },
    );
    expect(renamed.kind).toBe("written");
    expect(renameEvents).toEqual([
      "fchmod:4755",
      "write",
      "file-sync",
      "fchmod:4755",
      "file-sync",
      "beforeRename",
      "rename",
    ]);
    expect(readFileSync(join(root, "rename-mode.txt"), "utf8")).toBe(
      "rename-body",
    );
    expect(statSync(join(root, "rename-mode.txt")).mode & 0o7777).toBe(0o4755);

    const createEvents: string[] = [];
    const created = writeRootedFile(
      root,
      "create-mode.txt",
      encode("create-body"),
      { mode: 0o4755, createOnly: true },
      {
        fchmod: (fd, mode) => {
          createEvents.push(`fchmod:${mode.toString(8)}`);
          fchmodSync(fd, mode);
        },
        write: (fd, bytes, offset, length) => {
          createEvents.push("write");
          return writeSync(fd, bytes, offset, length);
        },
        sync: (fd) => {
          createEvents.push("file-sync");
          fsyncSync(fd);
        },
        beforeRename: () => {
          createEvents.push("beforeRename");
        },
        link: (from, to) => {
          createEvents.push("link");
          linkSync(from, to);
        },
      },
    );
    expect(created.kind).toBe("written");
    expect(createEvents).toEqual([
      "fchmod:4755",
      "write",
      "file-sync",
      "fchmod:4755",
      "file-sync",
      "beforeRename",
      "link",
    ]);
    expect(readFileSync(join(root, "create-mode.txt"), "utf8")).toBe(
      "create-body",
    );
    expect(statSync(join(root, "create-mode.txt")).mode & 0o7777).toBe(0o4755);
    expect(readdirSync(root).filter((name) => name.includes(".tmp-"))).toEqual(
      [],
    );
  });

  test("returns failed with step file-sync, closes the descriptor once, removes the temporary file, and leaves target untouched when the second sync fails", () => {
    const base = folder("rooted-write-second-sync-fail-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });
    const target = join(root, "target.txt");
    writeFileSync(target, "untouched");
    chmodSync(target, 0o644);

    let renameSyncCalls = 0;
    let renameCloseCalls = 0;
    let renameCalled = false;
    const renameFailed = writeRootedFile(
      root,
      "target.txt",
      encode("replacement"),
      { mode: 0o600 },
      {
        sync: (fd) => {
          renameSyncCalls += 1;
          if (renameSyncCalls === 2) throw codedError("EIO", "second sync EIO");
          fsyncSync(fd);
        },
        close: (fd) => {
          renameCloseCalls += 1;
          closeSync(fd);
        },
        rename: (from, to) => {
          renameCalled = true;
          renameSync(from, to);
        },
      },
    );
    expect(renameSyncCalls).toBe(2);
    expect(renameCloseCalls).toBe(1);
    expect(renameCalled).toBe(false);
    expect(renameFailed).toEqual({
      kind: "failed",
      path: "target.txt",
      step: "file-sync",
      code: "EIO",
      message: "target.txt could not sync temporary file (EIO).",
    });
    expect(readFileSync(target, "utf8")).toBe("untouched");
    expect(statSync(target).mode & 0o7777).toBe(0o644);
    expect(readdirSync(root)).toEqual(["target.txt"]);

    let createSyncCalls = 0;
    let createCloseCalls = 0;
    let linkCalled = false;
    const createFailed = writeRootedFile(
      root,
      "created.txt",
      encode("new-body"),
      { mode: 0o600, createOnly: true },
      {
        sync: (fd) => {
          createSyncCalls += 1;
          if (createSyncCalls === 2) throw codedError("EIO", "second sync EIO");
          fsyncSync(fd);
        },
        close: (fd) => {
          createCloseCalls += 1;
          closeSync(fd);
        },
        link: (from, to) => {
          linkCalled = true;
          linkSync(from, to);
        },
      },
    );
    expect(createSyncCalls).toBe(2);
    expect(createCloseCalls).toBe(1);
    expect(linkCalled).toBe(false);
    expect(createFailed).toEqual({
      kind: "failed",
      path: "created.txt",
      step: "file-sync",
      code: "EIO",
      message: "created.txt could not sync temporary file (EIO).",
    });
    expect(existsSync(join(root, "created.txt"))).toBe(false);
    expect(readdirSync(root)).toEqual(["target.txt"]);
  });

  test("does not run the extra sync on a three-argument call", () => {
    const base = folder("rooted-write-three-arg-no-extra-sync-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const threeArg = publicWriteRootedFile(
      root,
      "public-plain.txt",
      encode("plain"),
    );
    expect(threeArg.kind).toBe("written");

    const events: string[] = [];
    const result = writeRootedFile(
      root,
      "plain.txt",
      encode("plain-body"),
      undefined,
      {
        fchmod: (fd, mode) => {
          events.push("fchmod");
          fchmodSync(fd, mode);
        },
        write: (fd, bytes, offset, length) => {
          events.push("write");
          return writeSync(fd, bytes, offset, length);
        },
        sync: (fd) => {
          events.push("file-sync");
          fsyncSync(fd);
        },
        beforeRename: () => {
          events.push("beforeRename");
        },
        rename: (from, to) => {
          events.push("rename");
          renameSync(from, to);
        },
      },
    );
    expect(result.kind).toBe("written");
    expect(events).toEqual(["write", "file-sync", "beforeRename", "rename"]);
  });

  test("runs the second sync for every mode and publication combination in the mode-sync class", () => {
    const base = folder("rooted-write-mode-sync-class-");
    const root = join(base, "root");
    mkdirSync(root, { recursive: true });

    const modeCases: readonly {
      readonly label: string;
      readonly mode: number | "keep" | undefined;
      readonly existingMode?: number;
      readonly expectsModeSync: boolean;
    }[] = [
      { label: "default", mode: undefined, expectsModeSync: false },
      { label: "keep-absent", mode: "keep", expectsModeSync: false },
      {
        label: "keep-existing",
        mode: "keep",
        existingMode: 0o640,
        expectsModeSync: true,
      },
      { label: "0600", mode: 0o600, expectsModeSync: true },
      { label: "0644", mode: 0o644, expectsModeSync: true },
      { label: "0755", mode: 0o755, expectsModeSync: true },
      { label: "4755", mode: 0o4755, expectsModeSync: true },
    ];

    const buildOptions = (
      mode: number | "keep" | undefined,
      createOnly: boolean,
    ) => {
      if (mode === undefined)
        return createOnly ? { createOnly: true } : undefined;
      return createOnly ? { mode, createOnly: true } : { mode };
    };

    const runCase = (
      row: (typeof modeCases)[number],
      createOnly: boolean,
    ): void => {
      const name = `${row.label}-${createOnly ? "create" : "rename"}.txt`;
      const existingMode = row.existingMode;
      if (existingMode !== undefined) {
        const target = join(root, name);
        writeFileSync(target, "before");
        chmodSync(target, existingMode);
      }
      const events: string[] = [];
      const result = writeRootedFile(
        root,
        name,
        encode("body"),
        buildOptions(row.mode, createOnly),
        {
          fchmod: (fd, mode) => {
            events.push("fchmod");
            fchmodSync(fd, mode);
          },
          write: (fd, bytes, offset, length) => {
            events.push("write");
            return writeSync(fd, bytes, offset, length);
          },
          sync: (fd) => {
            events.push("file-sync");
            fsyncSync(fd);
          },
          beforeRename: () => {
            events.push("beforeRename");
          },
          rename: (from, to) => {
            events.push("rename");
            renameSync(from, to);
          },
          link: (from, to) => {
            events.push("link");
            linkSync(from, to);
          },
        },
      );
      const publishStep = createOnly ? "link" : "rename";
      expect(events).toEqual(
        row.expectsModeSync
          ? [
              "fchmod",
              "write",
              "file-sync",
              "fchmod",
              "file-sync",
              "beforeRename",
              publishStep,
            ]
          : ["write", "file-sync", "beforeRename", publishStep],
      );
      if (createOnly && existingMode !== undefined) {
        expect(result).toEqual({
          kind: "failed",
          path: name,
          step: "already-exists",
          code: "EEXIST",
          message: `${name} already exists (EEXIST).`,
        });
        return;
      }
      expect(result.kind).toBe("written");
    };

    for (const row of modeCases) {
      runCase(row, false);
      runCase(row, true);
    }
  });
});
