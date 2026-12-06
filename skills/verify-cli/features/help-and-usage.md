# Help and usage errors

A user asks for help, or types a word or an option the CLI does not know.
Help prints usage on stdout and exits 0. A wrong word or option prints one
line on stderr naming the cause, prints nothing on stdout, and exits 2.

## Sub-features

- `help` prints `Usage: ` first, exits 0, with an empty stderr.
- `command-help` prints `<commandIdentity> (<effectClass>)` first and exits 0
  (the sweep checks exit 0 only).
- `unknown-command` refuses a word the CLI does not know, with or without
  `--help` after it.
- `undeclared-option` refuses an option a command does not declare, as one
  stderr line, or as one envelope with `--json`.
- `kernel-built-ins`: `-h`, `<command> -h`, `--version` and
  `--discover-all --json` each exit 0 with an empty stderr.

## How to get to it (user POV)

- `bun src/cli.ts --help`, `bun src/cli.ts -h`, and
  `bun src/cli.ts <command> --help`.
- `bun src/cli.ts --version`: `moons version not declared (kernel contract
3.0.0)` when the CLI declares no version.
- `bun src/cli.ts nope`: `moons: No declared command matches this
invocation. [USAGE_UNKNOWN_COMMAND]`, exit 2. When a declared route is
  close to the word, the line adds `Did you mean "<route>"?` before the
  cause.

## Driving it with verify-cli

Preconditions: `verify.ts ready src/cli.ts` exits 0.

The sweep drives `help` and `unknown-command` once per CLI, then
`undeclared-option` and the exit code of `command-help` for every command
your discovery lists. Without `--json`, each successful command prints its
summary line followed by indented JSON data, left out here:

```text
$ verify.ts sweep src/cli.ts
62 checks passed. Stations owed: 11.
```

On exit 3, run `findings` to list every failed check (or `0 findings` when
the sweep is clean):

```text
$ verify.ts findings src/cli.ts
0 findings from 62 checks.
```

The sweep runs none of the `kernel-built-ins`, `nope --help`, or the first
line of `command-help`. Drive them in a scenario: target steps with
`argv` `["-h"]`, `["show", "-h"]`, `["--version"]`,
`["--discover-all", "--json"]`, `["show", "--help"]` and
`["nope", "--help"]`, expecting exit code and exact `stdout` and `stderr`
on the human steps, and `exitCode: 0`, empty `stderr`, and `result` fields
(such as `commandIdentity` and `causeCode`) on `--discover-all --json`.

## Gotchas

- A CLI whose own command has an empty route takes any word as that
  command's argument, so the sweep skips the unknown-command checks there.
- The sweep reads your declarations and trusts them. A refusal your command
  declares as a required non-kernel station stays owed until a met `--json`
  step drives it; a refusal your command should give but does not declare is
  invisible to the sweep. Drive both in scenarios.
- A target step compares `stdout` whole; `stdoutIncludes` is for
  `"runner": "bun"` steps only. To check only the first line of command
  help, expect the whole help text you have judged.
