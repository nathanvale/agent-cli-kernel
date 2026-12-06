import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { ownedFolders } from "../../support/fixture-files.ts";
import { processWatchdog, spawnBounded } from "../../support/process.ts";

const cli = join(import.meta.dir, "..", "fixtures", "rooted-write-cli.ts");
const folder = ownedFolders();

type CliEnvelope = {
  readonly result: {
    readonly outcome: string;
    readonly causeCode: string;
    readonly transactionState: string;
    readonly data: unknown;
  };
};

function toHex(bytes: Uint8Array): string {
  return [...bytes].map((byte) => byte.toString(16).padStart(2, "0")).join("");
}

function parseEnvelope(
  stdout: string,
  stderr: string,
  exit: number,
): CliEnvelope {
  let parsed: unknown;
  try {
    parsed = JSON.parse(stdout);
  } catch (error) {
    throw new Error(
      `Fixture CLI exited ${String(exit)} without JSON stdout. stderr=${stderr} stdout=${stdout}`,
      { cause: error },
    );
  }
  if (typeof parsed !== "object" || parsed === null)
    throw new Error(`Expected JSON envelope object, got: ${stdout}`);
  const result: unknown = Reflect.get(parsed, "result");
  if (typeof result !== "object" || result === null)
    throw new Error(`Expected result field in envelope, got: ${stdout}`);
  return {
    result: {
      outcome: String(Reflect.get(result, "outcome")),
      causeCode: String(Reflect.get(result, "causeCode")),
      transactionState: String(Reflect.get(result, "transactionState")),
      data: Reflect.get(result, "data"),
    },
  };
}

async function runCli(
  args: readonly string[],
  roots: { readonly stateRoot: string; readonly filesRoot: string },
): Promise<{
  readonly exit: number;
  readonly stderr: string;
  readonly envelope: CliEnvelope;
}> {
  const ran = await spawnBounded([process.execPath, cli, "--json", ...args], {
    env: {
      ...process.env,
      ROOTED_WRITE_STATE_ROOT: roots.stateRoot,
      ROOTED_WRITE_FILES_ROOT: roots.filesRoot,
    },
  });
  return {
    exit: ran.exit,
    stderr: ran.stderr,
    envelope: parseEnvelope(ran.stdout, ran.stderr, ran.exit),
  };
}

describe("rooted-write fixture CLI", () => {
  test(
    "completes with SUCCESS_COMPLETED and writes exact bytes across a class of payloads and paths",
    async () => {
      const base = folder("rooted-write-cli-class-");
      const stateRoot = join(base, "state");
      const filesRoot = join(base, "files");
      mkdirSync(join(filesRoot, "nested"), { recursive: true });
      writeFileSync(
        join(filesRoot, "overwrite.txt"),
        "previous longer content",
      );

      const cases: readonly {
        readonly label: string;
        readonly path: string;
        readonly bytes: Uint8Array;
      }[] = [
        {
          label: "ascii",
          path: "note.txt",
          bytes: new TextEncoder().encode("hello rooted write\n"),
        },
        {
          label: "empty",
          path: "empty.bin",
          bytes: new Uint8Array(0),
        },
        {
          label: "utf8-multibyte",
          path: "nested/utf8.txt",
          bytes: new TextEncoder().encode("café naïve 日本語"),
        },
        {
          label: "binary-with-nul",
          path: "binary.bin",
          bytes: new Uint8Array([0x00, 0x01, 0x7f, 0x80, 0xfe, 0xff]),
        },
        {
          label: "overwrite-shorter",
          path: "overwrite.txt",
          bytes: new TextEncoder().encode("short"),
        },
        {
          label: "overwrite-longer",
          path: "overwrite.txt",
          bytes: new TextEncoder().encode(
            "replacement payload longer than before",
          ),
        },
      ];

      for (const item of cases) {
        const ran = await runCli(["write", item.path, toHex(item.bytes)], {
          stateRoot,
          filesRoot,
        });
        expect({
          label: item.label,
          exit: ran.exit,
          stderr: ran.stderr,
          outcome: ran.envelope.result.outcome,
          causeCode: ran.envelope.result.causeCode,
          transactionState: ran.envelope.result.transactionState,
        }).toEqual({
          label: item.label,
          exit: 0,
          stderr: "",
          outcome: "success",
          causeCode: "SUCCESS_COMPLETED",
          transactionState: "completed",
        });
        const observed = Uint8Array.from(
          readFileSync(join(filesRoot, item.path)),
        );
        expect(Array.from(observed)).toEqual(Array.from(item.bytes));
      }

      const pending = await runCli(["pending"], { stateRoot, filesRoot });
      expect(pending.exit).toBe(0);
      expect(pending.envelope.result.data).toEqual({ unfinished: [] });
    },
    processWatchdog(7),
  );

  test(
    "SOL-1 fake-readback reworked to readRootedFile ends with transactionState unknown when the operation writes nothing",
    async () => {
      const base = folder("rooted-write-cli-noop-");
      const stateRoot = join(base, "state");
      const filesRoot = join(base, "files");
      mkdirSync(filesRoot, { recursive: true });
      writeFileSync(join(filesRoot, "stale.txt"), "old bytes");

      const expected = new TextEncoder().encode("expected new bytes");

      const missingTarget = await runCli(
        ["write-noop", "never-written.txt", toHex(expected)],
        { stateRoot, filesRoot },
      );
      expect({
        exit: missingTarget.exit,
        stderr: missingTarget.stderr,
        outcome: missingTarget.envelope.result.outcome,
        causeCode: missingTarget.envelope.result.causeCode,
        transactionState: missingTarget.envelope.result.transactionState,
      }).toEqual({
        exit: 3,
        stderr: "",
        outcome: "failed",
        causeCode: "DOMAIN_NOTES_WRITE_UNCONFIRMED",
        transactionState: "unknown",
      });
      expect(existsSync(join(filesRoot, "never-written.txt"))).toBe(false);

      const staleTarget = await runCli(
        ["write-noop", "stale.txt", toHex(expected)],
        { stateRoot, filesRoot },
      );
      expect({
        exit: staleTarget.exit,
        stderr: staleTarget.stderr,
        outcome: staleTarget.envelope.result.outcome,
        causeCode: staleTarget.envelope.result.causeCode,
        transactionState: staleTarget.envelope.result.transactionState,
      }).toEqual({
        exit: 3,
        stderr: "",
        outcome: "failed",
        causeCode: "DOMAIN_NOTES_WRITE_UNCONFIRMED",
        transactionState: "unknown",
      });
      expect(readFileSync(join(filesRoot, "stale.txt"), "utf8")).toBe(
        "old bytes",
      );

      const blocked = await runCli(
        ["write", "never-written.txt", toHex(expected)],
        { stateRoot, filesRoot },
      );
      expect({
        exit: blocked.exit,
        outcome: blocked.envelope.result.outcome,
        causeCode: blocked.envelope.result.causeCode,
        transactionState: blocked.envelope.result.transactionState,
      }).toEqual({
        exit: 3,
        outcome: "refused",
        causeCode: "DOMAIN_NOTES_WRITE_UNRESOLVED",
        transactionState: "unchanged",
      });

      const otherScope = await runCli(["write", "other.txt", toHex(expected)], {
        stateRoot,
        filesRoot,
      });
      expect(otherScope.exit).toBe(0);
      expect(otherScope.envelope.result.causeCode).toBe("SUCCESS_COMPLETED");
      expect(Array.from(readFileSync(join(filesRoot, "other.txt")))).toEqual(
        Array.from(expected),
      );
    },
    processWatchdog(4),
  );

  test(
    "refuses a symbolic-link target inside transaction.record without touching the outside file",
    async () => {
      const base = folder("rooted-write-cli-symlink-");
      const stateRoot = join(base, "state");
      const filesRoot = join(base, "files");
      const outsideDir = join(base, "outside");
      mkdirSync(filesRoot, { recursive: true });
      mkdirSync(outsideDir, { recursive: true });
      const outsideFile = join(outsideDir, "secret.txt");
      writeFileSync(outsideFile, "untouched");
      symlinkSync(outsideFile, join(filesRoot, "escape.txt"));

      const payload = new TextEncoder().encode("overwritten");
      const ran = await runCli(["write", "escape.txt", toHex(payload)], {
        stateRoot,
        filesRoot,
      });
      expect({
        exit: ran.exit,
        stderr: ran.stderr,
        outcome: ran.envelope.result.outcome,
        causeCode: ran.envelope.result.causeCode,
        transactionState: ran.envelope.result.transactionState,
      }).toEqual({
        exit: 3,
        stderr: "",
        outcome: "failed",
        causeCode: "DOMAIN_NOTES_WRITE_UNCONFIRMED",
        transactionState: "unknown",
      });
      expect(readFileSync(outsideFile, "utf8")).toBe("untouched");
    },
    processWatchdog(1),
  );
});
