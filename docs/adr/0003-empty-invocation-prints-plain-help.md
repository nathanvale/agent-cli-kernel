# Print plain help on empty invocation

Status: accepted

An **Empty invocation** (running `<cli>` with no command words, no switches, no `--json`, and no `--deadline-ms`) now prints plain help and exits 0 whenever no interactive **Default command** runs. This records the maintainer decision (Nathan, 8 December 2026) superseding MAG-138 decisions 21 and 22 for non-`--json` runs, bending frozen Command Contract 3 clauses A10, DISC-1, DISC-2, DISC-4, LIFE-2, and LIFE-2a for both interactive and non-interactive non-`--json` runs.

## Considered Options

1. **Keep refusing non-interactive empty invocations (MAG-138 decisions 21 and 22):** Running `<cli>` with no arguments outside an interactive default command prints a usage refusal on stderr and exits 2, which surprises human callers who expect `<cli>` to behave like `<cli> --help`.
2. **Route non-`--json` empty invocations to `<cli>.help` (exit 0) when no interactive default command runs:** Interactive runs with a declared `defaultCommand` keep running that command; every other empty invocation without `--json` or `--deadline-ms` routes to `<cli>.help` and exits 0. Empty `--json` and empty `--deadline-ms` runs continue to refuse with `USAGE_INVALID_INVOCATION` (exit 2).

## Consequences

- `resolveInvocation` models empty-invocation resolution as a 3-way tagged decision (`default-command`, `empty-help`, `refuse`), so `contract.resolve([])`, non-interactive process runs, and interactive runs without a default command all route to `<cli>.help` (exit 0).
- Automated callers passing `--json` (or `--deadline-ms` with no command) still receive the `USAGE_INVALID_INVOCATION` refusal with exit code 2, preserving machine-mode contract discipline.
