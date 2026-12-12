# What the kernel's lint refuses

The package exports its lint as `kernelLint` from `agent-cli-kernel/lint`.
Where your repository uses it, it checks every file in `src/`, including
`src/kernel/` and `src/addons/`, and the test folders you name, and it
ignores inline `eslint-disable` comments. In `src/` it refuses:

- A file that is not TypeScript: `.js`, `.mjs`, `.cjs`, `.jsx` or `.tsx`.
  Write source as `.ts`, `.mts` or `.cts`.
- `console`, `process.stdout` and `process.stderr`. Return `data` and let
  the kernel write it.
- `Bun.spawn`, `Bun.spawnSync`, `Bun.$` and `node:child_process`. Starting a
  program belongs to the programs add-on.
- The same streams and program starts by another route. From `Bun` and
  `process`, read or import only allowlisted members such as `Bun.file(path)`,
  `Bun.which`, `Bun.YAML`, `Bun.markdown`, `process.env`, `process.argv` and
  `process.exit`, and call chainable `process` listener methods such as
  `process.on` only when discarding the result; the lint refuses streams such
  as `Bun.stdout` with the stream message, program starts with the
  program-start message, and unlisted `Bun` or `process` members such as
  `Bun.gc` or `process.emitWarning` as not on the kernel's runtime allowlist.
  It also refuses a default, namespace or
  side-effect import of `"bun"`, `node:process` or `node:console`, any
  non-type import or re-export of `node:module`, `globalThis.process`,
  `stdout` destructured from `process`, a dynamic `import()`, `require()`
  or `import.meta.require()` of those modules or of `node:child_process`,
  aliasing `require` or `import.meta.require`, computed keys on
  `import.meta`, and `Bun`, `process` or `console` passed on as a value.
  Type-only imports from `"bun"`, `node:process` and `node:module` pass.
- The `in` operator on a key the type does not declare, such as
  `"code" in error` in a `catch`. Read the value with `Object.hasOwn` and
  `Reflect.get`.
- A kernel cause code written as a free string, such as
  `causeCode: "SUCCESS_UNCHANGED"`. Write
  `"SUCCESS_UNCHANGED" satisfies keyof typeof commonCauses`, so a renamed
  or removed code fails the type check. Your own codes, such as
  `DOMAIN_MOONS_UNKNOWN_PLANET`, need no change.

In `src/` and in tests it refuses:

- A type assertion with `as`, except `as const`.
- `any`, a non-null `!`, and a type predicate (`value is T`).

## Exact-file options

Two `kernelLint` options open one refusal in the files you name, and in no
other file. Each takes a non-empty list of exact `.ts` paths under `src/`,
with no glob, and inline `eslint-disable` comments stay ignored there.

- `allowBunSecrets` lets the named files read `Bun.secrets`.
- `allowLogTape` lets the named files import `@logtape/logtape` and
  `@logtape/redaction`, for a process that runs beside your CLI, such as a
  server that logs each tool call:
  `kernelLint({ rootDir, srcDir: "src", testDirs: ["tests"], addons: "all", allowLogTape: ["src/tool-call-log.ts"] })`.
  Every other logging library and every other refusal still applies in those
  files. It refuses a path inside `src/kernel/` or `src/addons/`. Logging for
  a CLI run still goes through `diagnosticsAddon`; see
  [diagnostics](diagnostics.md).
