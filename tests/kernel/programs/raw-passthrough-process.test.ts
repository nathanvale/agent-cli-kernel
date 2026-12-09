import { existsSync, readdirSync, readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, beforeAll, describe, expect, test } from "bun:test";
import { record } from "../../../kernel/src/kernel/validation/primitives.ts";
import { testFolder } from "../../support/test-folder.ts";
import {
  cleanup,
  envelopeOf,
  exitWithin,
  firstPid,
  goneWithin,
  launch,
  processGroup,
  readLedger,
  release,
  requireTools,
  resultOf,
  text,
} from "../lifecycle/harness.ts";
import type { Launched, Observed } from "../lifecycle/harness.ts";

const timeout = 60_000;
const bound = 20_000;
const cli = join(import.meta.dir, "fixtures/raw-passthrough-cli.ts");

const inheritInputRefusal =
  "A program with inherited stdio takes no input; drop the input or use buffered stdio.";
const inheritRunRefusal =
  'Only a raw passthrough command run as a process starts a program with inherited stdio; declare stdio: "raw-passthrough" on the command or use buffered stdio.';
const inheritOnceRefusal =
  "A raw passthrough run starts one program with inherited stdio; start any other program with buffered stdio.";

const folders: string[] = [];
const launchedNow: Launched[] = [];
const observedNow: Observed[] = [];

beforeAll(() => {
  requireTools();
});

afterEach(async () => {
  for (const launched of launchedNow.splice(0)) await release(launched);
  for (const observed of observedNow.splice(0)) await cleanup(observed);
  for (const folder of folders.splice(0))
    await rm(folder, { recursive: true, force: true });
});

function makeTempFolder(): string {
  const folder = testFolder("kernel-raw-passthrough-");
  folders.push(folder);
  return folder;
}

type Options = {
  readonly stdin?: Uint8Array;
  readonly env?: Readonly<Record<string, string>>;
};

async function start(argv: readonly string[], options: Options = {}) {
  const launched = await launch({
    argv,
    script: cli,
    ...(options.stdin === undefined ? {} : { stdin: options.stdin }),
    env: { RP_STATE_ROOT: makeTempFolder(), ...options.env },
  });
  launchedNow.push(launched);
  return launched;
}

async function finish(launched: Launched, within = bound): Promise<Observed> {
  const observed = await exitWithin(launched, within);
  launchedNow.splice(launchedNow.indexOf(launched), 1);
  observedNow.push(observed);
  return observed;
}

async function run(argv: readonly string[], options: Options = {}) {
  return finish(await start(argv, options));
}

const generatedSeed = 0x0295_2026;
function arbitraryBytes(length: number, seed = generatedSeed): Uint8Array {
  const bytes = new Uint8Array(length);
  let state = seed >>> 0;
  for (let index = 0; index < length; index += 1) {
    state ^= state << 13;
    state ^= state >>> 17;
    state ^= state << 5;
    bytes[index] = state & 0xff;
  }
  for (let value = 0; value < 256; value += 1) bytes[value] = value;
  bytes.set([0, 0, 0xff, 0xfe, 0xc0, 0x80, 0xed, 0xa0, 0x80, 0], 256);
  return bytes;
}

function same(left: Uint8Array, right: Uint8Array): boolean {
  return Buffer.from(left).equals(Buffer.from(right));
}

function ledgered(observed: Observed, word: string): readonly string[] {
  return observed.ledger
    .filter((line) => line.startsWith(`${word} `))
    .map((line) => line.slice(word.length + 1));
}

function programResults(observed: Observed): readonly unknown[] {
  return ledgered(observed, "program-result").map((line): unknown =>
    JSON.parse(line),
  );
}

function leftAfter(observed: Observed): readonly number[] {
  return ledgered(observed, "left").map(Number);
}

function expectSilent(observed: Observed, code: number) {
  expect(observed.signal).toBeNull();
  expect(observed.code).toBe(code);
  expect(observed.stdout.byteLength).toBe(0);
  expect(observed.stderr.byteLength).toBe(0);
}

describe("a raw passthrough command relays arbitrary bytes", () => {
  const payload = arbitraryBytes(300_000);

  test(
    "more than 64 KiB with NUL and non-UTF-8 bytes passes stdin to stdout byte for byte with nothing added",
    async () => {
      expect(payload.byteLength).toBeGreaterThan(65_536);
      expect(new TextDecoder().decode(payload)).toContain("�");
      const observed = await run(["relay"], { stdin: payload });
      expect(observed.stdout.byteLength).toBe(payload.byteLength);
      expect(same(observed.stdout, payload)).toBe(true);
      expect(observed.stderr.byteLength).toBe(0);
      expect(observed.code).toBe(0);
      expect(programResults(observed)).toEqual([
        {
          exitCode: 0,
          stdout: "",
          stderr: "",
          outputTruncated: false,
          terminationConfirmed: true,
          signal: null,
          timedOut: false,
          attempts: [],
        },
      ]);
    },
    timeout,
  );

  test(
    "--json adds no envelope to stdout",
    async () => {
      const observed = await run(["relay", "--json"], { stdin: payload });
      expect(same(observed.stdout, payload)).toBe(true);
      expect(observed.stderr.byteLength).toBe(0);
      expect(observed.code).toBe(0);
    },
    timeout,
  );

  test(
    "the program's stderr bytes arrive on the CLI's stderr unchanged",
    async () => {
      const observed = await run(["relay", "--script", "exec /bin/cat >&2"], {
        stdin: payload,
      });
      expect(same(observed.stderr, payload)).toBe(true);
      expect(observed.stdout.byteLength).toBe(0);
      expect(observed.code).toBe(0);
    },
    timeout,
  );
});

describe("a raw passthrough command exits with its program's status", () => {
  test(
    "exit 7 exits 7 with no bytes of the CLI's own",
    async () => {
      const observed = await run(["relay", "--script", "exit 7"]);
      expectSilent(observed, 7);
      expect(programResults(observed)).toMatchObject([{ exitCode: 7 }]);
    },
    timeout,
  );

  for (const [signal, status] of [
    ["TERM", 143],
    ["KILL", 137],
  ] as const)
    test(
      `a program killed by SIG${signal} exits ${String(status)}`,
      async () => {
        const observed = await run(["relay", "--script", `kill -${signal} $$`]);
        expectSilent(observed, status);
        expect(programResults(observed)).toMatchObject([
          { exitCode: null, signal: `SIG${signal}` },
        ]);
      },
      timeout,
    );

  test(
    "a handler that leaves a timer running still exits with the program's status",
    async () => {
      const launched = await start([
        "relay",
        "--mode",
        "linger",
        "--script",
        "exit 6",
      ]);
      expectSilent(await finish(launched, 5_000), 6);
    },
    timeout,
  );

  test(
    "a handler that leaves a timer running is ended between 450 ms and 1500 ms after the kernel returned",
    async () => {
      const observed = await run([
        "relay",
        "--mode",
        "linger",
        "--script",
        "exit 6",
      ]);
      expectSilent(observed, 6);
      expect(ledgered(observed, "drained")).toEqual([]);
      const [left, ...others] = leftAfter(observed);
      expect(others).toEqual([]);
      expect(left).toBeGreaterThanOrEqual(450);
      expect(left).toBeLessThan(1_500);
    },
    timeout,
  );

  test(
    "a run that leaves nothing running drains on its own and leaves within 350 ms of the kernel returning",
    async () => {
      const observed = await run(["relay", "--script", "exit 3"]);
      expectSilent(observed, 3);
      expect(observed.ledger.filter((line) => line === "returned")).toEqual([
        "returned",
      ]);
      expect(observed.ledger.filter((line) => line === "drained")).toEqual([
        "drained",
      ]);
      const [left, ...others] = leftAfter(observed);
      expect(others).toEqual([]);
      expect(left).toBeGreaterThanOrEqual(0);
      expect(left).toBeLessThan(350);
    },
    timeout,
  );

  test(
    "work a handler left pending finishes before the process leaves with the program's status",
    async () => {
      const observed = await run([
        "relay",
        "--mode",
        "late",
        "--script",
        "exit 4",
      ]);
      expectSilent(observed, 4);
      expect(
        observed.ledger.filter((line) =>
          ["returned", "late-work", "drained"].includes(line),
        ),
      ).toEqual(["returned", "late-work", "drained"]);
      const [left] = leftAfter(observed);
      expect(left).toBeGreaterThanOrEqual(150);
      expect(left).toBeLessThan(450);
    },
    timeout,
  );

  test(
    "a refusal after the program exited 0 goes to stderr and the CLI still exits 0",
    async () => {
      const observed = await run([
        "relay",
        "--mode",
        "then-decline",
        "--script",
        "exit 0",
      ]);
      expect(programResults(observed)).toMatchObject([{ exitCode: 0 }]);
      expect(observed.code).toBe(0);
      expect(observed.stdout.byteLength).toBe(0);
      expect(text(observed.stderr)).toContain("Declined after the program.");
    },
    timeout,
  );

  test(
    "a refusal after the program ran goes to stderr and keeps the program's status",
    async () => {
      const observed = await run([
        "relay",
        "--mode",
        "then-decline",
        "--script",
        "exit 5",
      ]);
      expect(observed.code).toBe(5);
      expect(observed.stdout.byteLength).toBe(0);
      expect(text(observed.stderr)).toContain("Declined after the program.");
    },
    timeout,
  );
});

describe("a raw passthrough command's refusals before any program", () => {
  test(
    "a usage refusal writes zero bytes to stdout and its envelope to stderr",
    async () => {
      const observed = await run(["relay", "--bogus", "--json"]);
      expect(observed.stdout.byteLength).toBe(0);
      expect(observed.code).toBe(2);
      expect(resultOf(envelopeOf(observed.stderr))).toMatchObject({
        commandIdentity: "rp.relay",
        causeCode: "USAGE_INVALID_INVOCATION",
      });
      expect(programResults(observed)).toEqual([]);
    },
    timeout,
  );

  test(
    "a usage refusal without --json writes its plain lines to stderr only",
    async () => {
      const observed = await run(["relay", "--bogus"]);
      expect(observed.stdout.byteLength).toBe(0);
      expect(observed.code).toBe(2);
      expect(observed.stderr.byteLength).toBeGreaterThan(0);
    },
    timeout,
  );

  const usageRefusals: readonly (readonly [string, readonly string[]])[] = [
    ["an unknown option", ["relay", "--bogus"]],
    [
      "a deadline that is not a positive integer",
      ["relay", "--deadline-ms", "0"],
    ],
    [
      "a deadline the command does not support",
      ["relay", "--deadline-ms", "5"],
    ],
    ["a value on a boolean switch", ["relay", "--help=1"]],
    ["two navigation switches", ["relay", "--help", "--version"]],
    ["a navigation switch that takes no route", ["relay", "--discover"]],
    ["a valued boolean switch before the route", ["--help=1", "relay"]],
  ];
  for (const [name, argv] of usageRefusals) {
    test(
      `${name} writes zero bytes to stdout and its plain lines to stderr`,
      async () => {
        const observed = await run(argv);
        expect(observed.signal).toBeNull();
        expect(observed.code).toBe(2);
        expect(observed.stdout.byteLength).toBe(0);
        expect(observed.stderr.byteLength).toBeGreaterThan(0);
        expect(programResults(observed)).toEqual([]);
      },
      timeout,
    );

    test(
      `${name} with --json writes zero bytes to stdout and its envelope to stderr`,
      async () => {
        const [route = "", ...rest] = argv;
        const observed = await run([route, "--json", ...rest]);
        expect(observed.signal).toBeNull();
        expect(observed.code).toBe(2);
        expect(observed.stdout.byteLength).toBe(0);
        expect(resultOf(envelopeOf(observed.stderr))).toMatchObject({
          causeCode: "USAGE_INVALID_INVOCATION",
          outcome: "refused",
        });
        expect(programResults(observed)).toEqual([]);
      },
      timeout,
    );
  }

  test(
    "the same usage refusal of a command that is not raw passthrough keeps its envelope on stdout",
    async () => {
      const observed = await run(["envelope", "--json", "--help=1"]);
      expect(observed.code).toBe(2);
      expect(observed.stderr.byteLength).toBe(0);
      expect(resultOf(envelopeOf(observed.stdout))).toMatchObject({
        causeCode: "USAGE_INVALID_INVOCATION",
      });
    },
    timeout,
  );

  test(
    "a domain refusal writes zero bytes to stdout and its envelope to stderr",
    async () => {
      const observed = await run(["relay", "--mode", "decline", "--json"]);
      expect(observed.stdout.byteLength).toBe(0);
      expect(observed.code).toBe(3);
      expect(resultOf(envelopeOf(observed.stderr))).toMatchObject({
        commandIdentity: "rp.relay",
        causeCode: "DOMAIN_RP_DECLINED",
      });
      expect(programResults(observed)).toEqual([]);
    },
    timeout,
  );

  test(
    "a domain refusal without --json writes its message to stderr only",
    async () => {
      const observed = await run(["relay", "--mode", "decline"]);
      expect(observed.stdout.byteLength).toBe(0);
      expect(observed.code).toBe(3);
      expect(text(observed.stderr)).toContain("Declined before any program.");
    },
    timeout,
  );

  test(
    "inherited stdio with an input is refused, so nothing starts and the refusal stays on stderr",
    async () => {
      const observed = await run(["relay", "--mode", "input"], {
        stdin: new TextEncoder().encode("never read"),
      });
      expect(ledgered(observed, "program-refused")).toEqual([
        inheritInputRefusal,
      ]);
      expect(programResults(observed)).toEqual([]);
      expect(observed.stdout.byteLength).toBe(0);
      expect(observed.code).toBe(3);
      expect(text(observed.stderr)).toContain("Declined after the program.");
    },
    timeout,
  );

  test(
    "a second program with inherited stdio is refused and the first one's status stands",
    async () => {
      const observed = await run([
        "relay",
        "--mode",
        "twice",
        "--script",
        "exit 4",
      ]);
      expect(programResults(observed)).toMatchObject([{ exitCode: 4 }]);
      expect(ledgered(observed, "program-refused")).toEqual([
        inheritOnceRefusal,
      ]);
      expectSilent(observed, 4);
    },
    timeout,
  );
});

describe("a command that is not raw passthrough keeps CMD-14", () => {
  test(
    "inherited stdio is refused, its program never sees the CLI's stdin and the envelope stays on stdout",
    async () => {
      const observed = await run(
        ["envelope", "--json", "--script", "/bin/cat; echo done"],
        { stdin: new TextEncoder().encode("CLI-STDIN") },
      );
      expect(ledgered(observed, "program-refused")).toEqual([
        inheritRunRefusal,
      ]);
      expect(observed.code).toBe(0);
      expect(observed.stderr.byteLength).toBe(0);
      const result = resultOf(envelopeOf(observed.stdout));
      expect(result.commandIdentity).toBe("rp.envelope");
      expect(result.data).toEqual({ stdout: "done\n" });
    },
    timeout,
  );
});

const ignoringGroup =
  'trap "" TERM; (trap "" TERM; exec /bin/sleep 60) & echo "child-started $$" >> "$FX_LEDGER"; echo "child-pgid $$" >> "$FX_LEDGER"; echo "grandchild $!" >> "$FX_LEDGER"; wait';

async function ownedGroup(launched: Launched) {
  await launched.barrier("grandchild");
  const ledger = readLedger(launched.ledgerPath);
  const leader = firstPid(ledger, "child-started");
  const member = firstPid(ledger, "grandchild");
  if (leader === undefined || member === undefined)
    throw new Error("UNPROVED: the program ledgered no pids.");
  return { leader, member };
}

describe("a raw passthrough command's SIGTERM-ignoring program group", () => {
  test(
    "leads its own group and is stopped by SIGTERM then SIGKILL at the program timeout",
    async () => {
      const launched = await start([
        "relay",
        "--timeout-ms",
        "1500",
        "--script",
        ignoringGroup,
      ]);
      const { leader, member } = await ownedGroup(launched);
      expect(processGroup(leader)).toBe(leader);
      expect(processGroup(member)).toBe(leader);
      expect(processGroup(launched.pid)).not.toBe(leader);
      const observed = await finish(launched);
      expectSilent(observed, 137);
      expect(programResults(observed)).toEqual([
        {
          exitCode: null,
          stdout: "",
          stderr: "",
          outputTruncated: false,
          terminationConfirmed: true,
          signal: "SIGKILL",
          timedOut: true,
          attempts: ["SIGTERM", "SIGKILL"],
        },
      ]);
      expect(await goneWithin(leader, 2_000)).toBe(true);
      expect(await goneWithin(member, 2_000)).toBe(true);
    },
    timeout,
  );

  test(
    "is stopped when the CLI is told to stop, and the CLI exits 143 with no bytes of its own",
    async () => {
      const launched = await start(["relay", "--script", ignoringGroup]);
      const { leader, member } = await ownedGroup(launched);
      expect(processGroup(leader)).toBe(leader);
      launched.signal("SIGTERM");
      const observed = await finish(launched);
      expectSilent(observed, 143);
      expect(await goneWithin(leader, 2_000)).toBe(true);
      expect(await goneWithin(member, 2_000)).toBe(true);
    },
    timeout,
  );
});

const held =
  'echo "child-started $$" >> "$FX_LEDGER"; while [ ! -e "$RP_RELEASE" ]; do /bin/sleep 0.05; done; exec /bin/cat';

function journaledKinds(stateRoot: string): readonly (readonly string[])[] {
  const operations = join(stateRoot, "operations");
  if (!existsSync(operations)) return [];
  return readdirSync(operations).map((operation) =>
    readFileSync(join(operations, operation, "events"), "utf8")
      .split("\n")
      .filter((line) => line.startsWith("{"))
      .map((line) => {
        const event: unknown = JSON.parse(line);
        if (!record(event) || event.effect !== "ssh.run")
          return String(record(event) ? event.kind : "unreadable");
        return `ssh.run ${String(event.kind)}`;
      }),
  );
}

describe("a journaled raw passthrough command", () => {
  test(
    "two concurrent runs with a key each both relay their own bytes inside their own transaction",
    async () => {
      const stateRoot = makeTempFolder();
      const releaseFile = join(makeTempFolder(), "release");
      const env = { RP_STATE_ROOT: stateRoot, RP_RELEASE: releaseFile };
      const payloads = [
        arbitraryBytes(200_000, 1),
        arbitraryBytes(200_000, 2),
      ] as const;
      const first = await start(["journal", "--script", held], {
        stdin: payloads[0],
        env,
      });
      const second = await start(["journal", "--script", held], {
        stdin: payloads[1],
        env,
      });
      await first.barrier("child-started");
      await second.barrier("child-started");
      expect(first.running()).toBe(true);
      expect(second.running()).toBe(true);
      const admitted = ["ssh.run effect-started", "ssh.run delegate-admitted"];
      expect(journaledKinds(stateRoot)).toEqual([admitted, admitted]);
      await writeFile(releaseFile, "release");
      const observed = [await finish(first), await finish(second)] as const;
      for (const [index, each] of observed.entries()) {
        expect(each.code).toBe(0);
        expect(each.stderr.byteLength).toBe(0);
        expect(same(each.stdout, payloads[index] ?? new Uint8Array())).toBe(
          true,
        );
        expect(ledgered(each, "transaction")).toEqual(["ran"]);
        expect(programResults(each)).toMatchObject([
          { exitCode: 0, stdout: "", terminationConfirmed: true },
        ]);
      }
      const confirmed = [...admitted, "ssh.run effect-confirmed", "completion"];
      expect(journaledKinds(stateRoot)).toEqual([confirmed, confirmed]);
    },
    timeout,
  );

  test(
    "a run that shares another live run's key is refused on stderr only, and the holder still relays",
    async () => {
      const stateRoot = makeTempFolder();
      const releaseFile = join(makeTempFolder(), "release");
      const env = { RP_STATE_ROOT: stateRoot, RP_RELEASE: releaseFile };
      const payload = arbitraryBytes(70_000, 3);
      const argv = ["journal", "--key", "shared", "--script", held];
      const holder = await start(argv, { stdin: payload, env });
      await holder.barrier("child-started");
      const refused = await run([...argv, "--json"], {
        stdin: new TextEncoder().encode("refused"),
        env,
      });
      expect(refused.stdout.byteLength).toBe(0);
      expect(refused.code).toBe(3);
      const result = resultOf(envelopeOf(refused.stderr));
      expect(result.causeCode).toBe("DOMAIN_RP_HELD");
      expect(record(result.effects)).toBe(true);
      expect(programResults(refused)).toEqual([]);
      expect(ledgered(refused, "child-started")).toEqual([]);
      await writeFile(releaseFile, "release");
      const observed = await finish(holder);
      expect(observed.code).toBe(0);
      expect(same(observed.stdout, payload)).toBe(true);
    },
    timeout,
  );
});
