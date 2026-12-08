# Route prefix scoped help and bare-prefix handling

Status: accepted

A **Route prefix** (a non-empty leading sequence of route words shared by one or more discoverable commands when no declared command route, including a root operation's `[]`, is a leading part of those words) now scopes `<cli>.help` to the commands under that prefix. This records the maintainer decision (Nathan, 9 December 2026) extending ADR 0003 to bare **Route prefix** invocations and bending frozen Command Contract 3 clauses A10, DISC-1, DISC-2, DISC-4, LIFE-2, and LIFE-2a for non-`--json` runs without `--deadline-ms`.

## Considered Options

1. **Keep printing root help for `<prefix> --help` and refusing bare `<prefix>` without a suggestion:** Typing `family --help` prints every command in the CLI, and typing `family` alone refuses with `USAGE_UNKNOWN_COMMAND` and no suggestion, which makes grouped subcommands harder to discover for people and agents.
2. **Scope `<cli>.help` to the **Route prefix** and extend ADR 0003 to bare prefixes:**
   - `<prefix> --help`, `<prefix> -h`, `--help <prefix>`, and `-h <prefix>` (at any prefix depth) route to `<cli>.help` scoped to that **Route prefix** (exit 0), listing only commands under the prefix, omitting `agentStart`, and including `--deadline-ms` in `options` only when a command under the prefix supports deadlines.
   - A bare **Route prefix** with no `--json` and no `--deadline-ms` routes to the same scoped `<cli>.help` and exits 0.
   - A bare **Route prefix** with `--json` or `--deadline-ms` still refuses with exit code 2 (`USAGE_UNKNOWN_COMMAND`, `commandIdentity` `<cli>.dispatch`) and suggests the first matching command under that prefix in canonical command-identity order, without echoing user input.
   - `<cli>.help` keeps `emptyInput` in `--discover`, `--discover-all`, and `--discover-command`, while `validData` accepts both root `help()` and scoped `help(prefix)` for any declared **Route prefix**.

## Consequences

- `resolveRoutePrefix` and `commandsForRoutePrefix` in `kernel/src/kernel/validation/help.ts` construct branded `RoutePrefix` values once, enforcing longest-prefix command precedence so any exact command, shorter parent command, or root operation (`[]`) always wins over prefix scoping.
- `routing.ts` models bare-prefix dispatch with the tagged `BarePrefixDecision` union (`prefix-help` | `refuse`) and attaches optional `routePrefix` to `<cli>.help` resolutions only when scoped, leaving root help and all other `contract.resolve()` outputs unchanged.
- `navigation.help` accepts an optional `prefix: readonly string[]` overload returning `HelpData | undefined`, while `--discover`, `--discover-all`, and `--discover-command` stay byte-unchanged.
