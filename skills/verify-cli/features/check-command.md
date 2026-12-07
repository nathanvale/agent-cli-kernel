# The check command

A developer runs `bun run check` in the repository, and every gate passes.

## Sub-features

- `check-passes` runs the check command: exit 0, and the test runner
  reports no failure.

## How to get to it (user POV)

- `bun run check` in the repository root.

## Driving it with verify-cli

Preconditions: a run folder from `launch`.

```json
{
  "schema": "verify-scenario/1",
  "feature": "check-command",
  "steps": [
    {
      "name": "check-passes",
      "runner": "bun",
      "timeoutMilliseconds": 600000,
      "argv": ["run", "check"],
      "expect": { "exitCode": 0, "stderrIncludes": ["\n 0 fail\n"] }
    }
  ]
}
```

Without `--json`, `drive` prints its summary line followed by indented JSON
data, left out here:

```text
$ verify.ts drive <run folder> verify/scenarios/check-command.json
1 steps met.
```

## Gotchas

- The step runs in the repository root, where `bun run check` finds its
  script. Never write `["--cwd", "{repository}", "run", "check"]`: Bun
  reads a working folder given as two words as `bun run` with no script,
  prints its usage, and exits 0, having run nothing. The `stderrIncludes`
  expectation is what makes that step unmet.
- A check command takes minutes; its time limit is the most a step may ask
  for. A check that can print more than 1 MiB on a stream also needs
  `"outputLimitBytes"`, up to `8388608`: a cut output is always unmet.
- Take the include from what your own check prints when it passes. The
  example's `"\n 0 fail\n"` is the stderr summary of `bun test` run
  directly. A check that runs its tests through Turbo with
  `--output-logs=errors-only` hides that summary, so the step is unmet
  although the check passed; matching Turbo's `"stdoutIncludes": ["Tasks:"]`
  only confirms that Turbo ran and produced output (`exitCode: 0` is what
  detects a failed check), and does not show that tests ran (it also passes
  for a Turbo run that ran no test task). A scenario that must prove the
  tests ran should expect the test runner's own summary (such as
  `"\n 0 fail\n"` on stderr from `bun test`), either by not hiding test
  output or by running the test command in its own step.
