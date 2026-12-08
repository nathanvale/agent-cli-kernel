# Writing a command

Paths are from the root of your repository. The code is from the
[example](example.md), a CLI named `moons`.

## The parts

One import brings everything a command needs:

```ts
import {
  boundary,
  changing,
  command,
  commonCauses,
  contractFor,
  emptyInput,
  station,
  stationDefaults,
  unchangedEffects,
} from "agent-cli-kernel";
import type { CauseTable, ParsedPath } from "agent-cli-kernel";
```

- `command({...})` declares a read-only command, and `changing({...})` a
  command that changes something. See [changing](changing.md).
- Work that only looks (a check, a plan, a dry run) is its own read-only
  command, never a `--check` or `--dry-run` flag on a changing command. A
  read-only command gets no transaction, so the kernel keeps it from changing
  the state it journals. The decision is the kernel's ADR 0002
  (`docs/adr/0002-look-only-work-is-an-inspect-route.md` in the kernel
  repository).
- `station(causes, {...})` declares one result a command can produce. See
  [stations](stations.md).
- `contractFor({ cli, version?, help?, commands, causes })` checks declarations
  at start-up and throws on the first fault; `version` is an optional non-empty
  string for `--version`, and `help` takes optional `summary` (1 to 240 chars)
  and **Agent start block** (`agentStart`,
  `{ note?, commands: [{ command, summary }] }`: `note` 1 to 240, 1 to 8
  `commands` with `command` 1 to 120 and `summary` 1 to 160; all trimmed, no
  control or format characters), shown after `Usage:` and `summary` in `--help`
  and in `--help --json`.
- `contractFor().boundary` is the contract boundary. Its `authority`, `resource`
  and `path` constructors validate authority identities, resource identities
  and absolute paths.
- `readRootedFile(root, path, limitBytes)` from `agent-cli-kernel/rooted-file`
  reads a regular file inside a folder root when the path came from outside
  (derived or user-given); see [Rooted files](#rooted-files).
- `xdgBaseFolder(environment, kind, options?)` from `agent-cli-kernel/xdg-base`
  resolves a CLI's XDG base folder for config, data, state, cache or runtime.
- `runProcess(contract, setup)(argv)` is the entry. It parses, routes, runs
  the handler, writes the result and exits the process. `setup` is optional;
  it gives a run its add-ons.
- `runInProcess(contract, setup)(argv)` returns the result instead of
  writing it. See [testing](testing.md).

## Declare a command

```ts
const list = command({
  identity: "moons.list",
  route: ["list"],
  summary: "List the planets this CLI knows.",
  input: {
    ...emptyInput,
    options: [
      {
        name: "--at-least",
        aliases: [],
        summary: "Only planets with at least this many moons.",
        required: false,
        repeatable: false,
        value: { kind: "integer", minimum: 0, maximum: 1000 },
      },
    ],
  },
  capabilities: {},
  run: (input, context) => {
    const atLeast = input["--at-least"] ?? 0;
    const planets = [...moons]
      .filter(([, count]) => count >= atLeast)
      .map(([planet]) => planet);
    return context.result(
      {
        commandIdentity: "moons.list",
        causeCode: "SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses,
      },
      {
        message: `${String(planets.length)} planets.`,
        data: { planets },
        effects: unchangedEffects,
      },
    );
  },
  plain: (envelope) => {
    const data = envelope.result.data;
    const planets =
      typeof data === "object" && data !== null
        ? Object.entries(data).find(([key]) => key === "planets")?.[1]
        : undefined;
    return Array.isArray(planets)
      ? planets.map((planet) => `  ${typeof planet === "string" ? planet : ""}`)
      : [];
  },
});
```

- `identity` is unique in the CLI and at most 128 bytes. The built-in
  commands are named `<cli>.<name>`, as in `moons.help`. Name yours the same
  way.
- `route` holds the words typed after the CLI's name. Each route is unique,
  and no word starts with `-`. Name a route with the thing, then the action
  (`family check`, `note-name plan`, `record find`), using the glossary's
  singular word for the thing (as in `family`). When the CLI's own name is the
  thing, the route may be the action alone (`doorway start`).
- `summary` is the line that help prints for the command.
- `group` is an optional **Help group** (trimmed, 1 to 64 characters, no
  control or format characters) that groups the command under a named heading
  in plain `--help` and exposes `group` in `--help --json`.
- `capabilities` is `{}` unless an add-on's guidance says otherwise.
- `stations` is optional. Without it the command has one result, the success
  `SUCCESS_UNCHANGED`.
- `run` returns `context.result(selected, facts)`. It may be `async`.

## Input

`input` always has all six keys. Import `emptyInput` from `agent-cli-kernel`
and pass it directly, or spread it with the command's arguments, options,
constraints or `deadlineSupported: true`. `emptyInput` sets each key to:

- `arguments`: `[]`
- `options`: `[]`
- `constraints`: `[]`
- `deadlineSupported`: `false`
- `additionalArguments`: `false`
- `additionalOptions`: `false`

`additionalArguments` and `additionalOptions` accept only `false`: the kernel
refuses any undeclared positional argument or undeclared option.

- An argument is positional, in declared order. It has four keys: `name`,
  `summary`, `required` and `value`.
- An option has six keys: `name` as typed (`--at-least`), `aliases`,
  `summary`, `required`, `repeatable` and `value`.
- A `value` is a string rule with five keys (`kind: "string"`, `minLength`,
  `maxLength`, `choices`, `pattern`), an integer rule with three
  (`kind: "integer"`, `minimum`, `maximum`), or `null` on an option that is a
  flag. Set `choices` and `pattern` to `null` when unused. A `pattern` is a
  regular expression that the whole value must match.
- `run` receives the parsed input keyed by declared name: `input.planet`,
  `input["--at-least"]`. A slot with `required: false` may be `undefined`. A
  flag is `true` when given. A repeatable option is an array.
- A long option takes its value as the next word (`--at-least 2`) or after `=`
  (`--at-least=2`). A boolean flag refuses a value, and a one-dash alias takes
  its value as the next word only.
- The kernel reads its own switches (`--json`, `--help`, `-h`, `--version`,
  `--discover`, `--discover-all`, `--discover-command` and `--deadline-ms`)
  before a command's options, in either spelling. Pass a value starting with
  one as `--name=value` or after `--`: `--name=--help=x` gives `--name` the
  value `--help=x`, while `--name --help=x` is read as `--help` with a value
  and refused.
- `constraints` relate slots by name:
  `{ kind: "requires", ifPresent, thenPresent }` or
  `{ kind: "exclusive", members }`.
- `deadlineSupported: true` makes the command accept `--deadline-ms <n>`.
  Its handler then stops starting work once `context.signal` aborts.
- A stop request aborts `context.signal` even when the command sets no
  deadline; start no new work after it aborts.

The handler only ever sees input that fits the declaration. For anything
else the kernel refuses with `USAGE_INVALID_INVOCATION` and exit code 2
before the handler runs.

## The result

`selected` names one of the command's stations by `commandIdentity` and
`causeCode`. The facts of a read-only command are:

- `message`: one line for a person.
- `data`: a JSON value on a success, or on a refusal whose cause row has
  `carriesData: true`; `null` otherwise. Build it from a literal or a `type`
  alias. An `interface` compiles there only when it declares a string index
  signature of `JsonValue`.
- `effects`: `unchangedEffects`, imported from `agent-cli-kernel`, because a
  read-only command changes nothing. An `effects` value has four fields, and
  `unchangedEffects` sets them to:
  - `completed`: sorted effect identifiers whose change was confirmed (`[]`).
  - `remaining`: sorted declared effect identifiers that never started (`[]`).
  - `uncertain`: sorted effect identifiers that started and were not confirmed
    (`[]`).
  - `inventoryComplete`: whether the three lists account for every effect the
    command could have made (`true`; `false` only on an `unknown` transaction
    state when the inventory is incomplete).

The kernel redacts the secrets your run setup declares from message and data.
It cannot find a secret you did not declare, and it does not redact transaction
facts or scope keys. Configured through `publicRedaction`, redaction replaces
each declared secret value with `[REDACTED]` before validation and plain
rendering across `message`, `data` (strings and object keys), `bindings`,
`idempotencyKey`, rendered guidance (`repairAction`, `next` and `handoff`) and
usage refusals. Built-in navigation envelopes (`--help`, `--version`,
`--discover*`) are not redacted. See [diagnostics](diagnostics.md) for
configuring `publicRedaction` and passing one `SecretSources` to both public
output and diagnostics.

## Plain output

Without `--json`, a person reads plain output. A success prints its
`message`, then its `data` as indented JSON unless `data` is `null`. To
print readable lines instead, give the command a plain renderer: a `plain`
function that receives the validated envelope, less its `diagnostics`
field, and returns an array of strings. The example's `list` prints one
planet per line:

```ts
plain: (envelope) => {
  const data = envelope.result.data;
  const planets =
    typeof data === "object" && data !== null
      ? Object.entries(data).find(([key]) => key === "planets")?.[1]
      : undefined;
  return Array.isArray(planets)
    ? planets.map((planet) => `  ${typeof planet === "string" ? planet : ""}`)
    : [];
},
```

- The kernel calls `plain` only for a success your handler returned,
  including the implicit `SUCCESS_UNCHANGED` of a command that declares no
  stations. A refusal or failure still prints its one stderr line and never
  calls `plain`. A result the kernel builds itself (a usage or deadline
  refusal, an internal failure, a declared station the kernel emits, the
  fallback result) never reaches it.
- The kernel prints the message line, then your lines, on stdout, in place
  of the JSON. An empty array prints only the message line.
- Every line passes one filter. Each control, format, line separator and
  paragraph separator character (Unicode Cc, Cf, Zl and Zp: line feed,
  carriage return, tab, NUL, ESC, bidirectional overrides, zero-width
  characters) becomes a space. Trailing space is trimmed, leading spaces
  stay, and the line is cut at 2,000 characters. Only the kernel joins
  lines, with a plain line feed.
- The kernel prints at most 1,000 lines and 100,000 characters across them.
  Past either bound it prints the lines that fit, then
  `(<n> more lines not shown; the --json result carries every fact.)`.
- Return the array synchronously. A renderer that throws, returns a
  promise, something other than an array, or an entry that is not a string
  gets the default output. The exit code never changes.
- `plain` is a function or left out. Any other value, or a getter, throws
  when the CLI starts.
- `--json`, discovery and the envelope are the same with or without
  `plain`. The renderer sees only what the result holds, so a value the
  handler kept out of the result never reaches plain output.
- The kernel's lint refuses a stream write or `console` in a renderer, as
  anywhere in `src/`. Return the lines.

## Register and run

Declare each command in its own `const`, then list them. A command with no
`stations` that is written inline in the `commands` array does not compile.
`src/commands.ts` builds the contract in a function, `moonsCli(home, opener)`,
because `visit` needs a folder and a program from outside the process. The
function builds the contract:

```ts
const contract = contractFor({
  cli: "moons",
  commands: [list, show, visit, pending],
  causes,
  state: state.descriptor,
  installedAddons: ["state", "programs"],
});
```

`src/cli.ts` is the whole entry file. It reads the folder and the program
from the environment:

```ts
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";
import { runProcess } from "agent-cli-kernel";
import { moonsCli } from "./commands.ts";

const xdg = process.env.XDG_STATE_HOME;
const base = xdg && isAbsolute(xdg) ? xdg : join(homedir(), ".local", "state");

const { contract, setup } = moonsCli(
  process.env.MOONS_HOME ?? join(base, "my-agent-dojo", "moons"),
  process.env.MOONS_OPENER ?? "/usr/bin/open",
);

await runProcess(contract, setup)(process.argv.slice(2));
```

A CLI of read-only commands needs neither: it exports
`contractFor({ cli, commands, causes })` and runs `runProcess(contract)`.

- Build declarations without reading settings or opening providers. Check a
  setting, a path or a provider inside the handler that needs it, so a bad
  setting never breaks `--help` or another command.
- An error thrown while the module loads, before `runProcess` runs, prints a
  native error and no envelope. Keep module load free of checks that can fail.
- `defaultCommand` on `contractFor` names a command that runs when the CLI's
  name is typed alone in an interactive terminal; its summary must include
  `defaultCommandDisclosure`. Any other empty invocation without `--json` or
  `--deadline-ms` prints plain help and exits 0, while `--json` alone still
  refuses with `USAGE_INVALID_INVOCATION`.
- `help` on `contractFor` accepts optional `summary` (replacing the default
  `Commands for <cli>.` line) and optional `agentStart` (`{ note?, commands }`,
  printed under `Start here (for AI agents):` right after `Usage:` and
  `summary`, before command groups, with `commands` aligned in two columns).
  Both are validated at start-up, carried in `--help --json`, and omitted from
  `--discover`, `--discover-all`, and `--discover-command`.

## Choose add-ons

`installedAddons` on `contractFor` is the one place a CLI chooses add-ons.
Its names are `"state"`, `"programs"`, `"approval"`, `"diagnostics"` and
`"menu"`. Leave
it out and the CLI uses none.

- Name an add-on in `installedAddons` to select it. Importing it, or naming
  it in a command's `capabilities`, selects nothing.
- State is a required add-on of approval. List `"state"` with `"approval"`;
  without it the CLI throws at start-up. See
  [stations](stations.md#start-up-throws).

## Programs

To run an external program from a command, list `"programs"` in
`installedAddons`, set `capabilities: { programs: true }` on the command, and
pass `addons: { programs: programsAddon() }` (from
`agent-cli-kernel/addons/programs`) in `setup`.

- Use `context.programs.inspect(request)` for a read-only tool.
- Use `context.programs.supplied(request)` for a program the caller names. The
  command's `summary` must include `callerProgramDisclosure` (from
  `agent-cli-kernel/addons/programs`), or `supplied` rejects before starting the
  program.
- A read-only `command()` with `capabilities: { programs: true }` and
  `deadlineSupported: true` must declare `programStopCause` pointing to a
  `failed`, `unchanged` station with `guidance: { handoff }` (or start-up
  throws; see [stations](stations.md#start-up-throws)). `changing()` takes no
  `programStopCause`.
- Check `exitCode`, `terminationConfirmed` and `outputTruncated` on the
  returned `ProgramResult` before trusting a program's output.

## What the kernel adds

- Every CLI accepts `--json`, `--help` (`-h`), `--version`, `--discover`,
  `--discover-all` and `--discover-command <identity>`. With `--json` the
  result is one JSON envelope on stdout.
- Without `--json`, a success of one of your commands prints its message
  to stdout, then its data unless the data is `null`, or the lines of its
  [plain renderer](#plain-output). Any other result prints one line to
  stderr.
- With the diagnostics add-on, plain output ends with a `Diagnostics:` line
  on stdout that names the log file or what went wrong. A success with no
  log file, no sink failure and no dropped, unflushed, truncated or
  uncounted record prints no `Diagnostics:` line; `--json` still carries the
  status.
- `--help` (or `-h`) lists commands grouped and aligned in two columns without
  repeating internal command identities (`--help --json`, `--discover`,
  `--discover-all`, and `--discover-command` keep every identity). `<command> --help`
  answers with exit code 0 and that command's discovery: its arguments,
  options and possible results, the same as
  `--discover-command <identity>`.
- An unknown command is refused with `USAGE_UNKNOWN_COMMAND` and exit code
  2, with or without `--help`. The message never repeats what was typed; it
  suggests the closest declared route when one is near:
  `No declared command matches this invocation. Did you mean "read"?`
- `--version` reports `{ cli, version }` (or `<cli> <version> (kernel contract 3.0.0)`
  in plain output, with `version not declared` when `version` is omitted).
- `--discover-all` returns every command's input and results in one call,
  without the prose fields `trigger`, `guidance` and `repairAction`, which
  `--discover-command <identity>` gives.
- A usage refusal's message names what was wrong, such as a missing
  argument or an option the command does not declare.
- The exit code comes from the result's cause: 0 success, 1 internal,
  2 usage, 3 domain, 4 schema, 75 transient.

## Rooted files

Use `readRootedFile(root, path, limitBytes)` from
`agent-cli-kernel/rooted-file` instead of `node:fs` whenever a command reads a
single file inside a folder root from an externally derived or user-given
path. `kernelLint` does not enforce this in consumer repositories; review
checks it.

- `readRootedFile` returns a `RootedFileResult`:
  - `{ kind: "read", bytes, facts }`: `bytes` is a `Uint8Array` and `facts`
    holds `dev`, `ino`, `uid`, `gid`, `mode`, `size` and `mtimeMs`. Decode
    text with `new TextDecoder("utf-8", { fatal: true }).decode(result.bytes)`
    when invalid UTF-8 must be refused.
  - `{ kind: "missing" }`: the root, a parent folder or the file does not
    exist.
  - `{ kind: "refused", path, reason, message }`: `reason` is one of
    `"parent-step"`, `"outside-root"`, `"symbolic-link"`, `"linked-folder"`,
    `"hard-link"`, `"not-regular"` or `"over-limit"`, and `message` ends
    with a `Repair:` line.
- `readRootedFile` opens with `O_RDONLY | O_NOFOLLOW | O_NONBLOCK`, so FIFOs
  do not block, and checks for post-open swaps. It throws `RangeError` when
  `limitBytes` is not a non-negative safe integer.
- Walking a folder: `readRootedFile` reads one named file, and the kernel has
  no folder-walking helper. Resolve the root with `realpath`, list entries
  with `readdir`, and check every entry with `lstat` before recursing or
  opening. Recurse only into real folders (`isDirectory()` and not
  `isSymbolicLink()`), refuse symbolic links, FIFOs, sockets and devices
  without opening them, and read each regular file with `readRootedFile`.
- Rooted writes and deletes: `writeRootedFile(root, path, bytes)` writes one
  file inside a root, refusing what `readRootedFile` refuses; the kernel has
  no rooted delete.

## What the kernel's lint refuses

See [lint](lint.md).
