# Every scenario in one call

A repository's hosted check drives every committed scenario with one
command, each in its own verification run with its own target and
environment, and fails when any scenario is unmet.

## Sub-features

- `all-met` drives every scenario: exit 0, one summary.
- `one-unmet` names each unmet scenario, its first unmet step and that
  step's evidence file: exit 3.
- `settings-refused` refuses a scenario with no settings, or settings that
  name a scenario with no file: exit 3, nothing runs.
- `stations-union` gives each station of the target the best state any
  scenario gave it, and counts driven, swept and owed per command.

## How to get to it (user POV)

- `verify.ts drive-scenarios verify/scenario-settings.json <runs folder>`
  in the repository root, locally or in a hosted check job.

## Driving it with verify-cli

Preconditions: scenarios in `verify/scenarios/`, and the scenario settings
beside that folder, at `verify/scenario-settings.json`. The settings name
every scenario file once, by its name without `.json`, with the target
entry file and the environment its steps need. Here the read-only
scenario is the one [A read-only command](read-only-command.md) shows,
and `changing-command` visits mars with `MOONS_OPENER` set to a program
that exits 0:

```json
{
  "schema": "verify-scenario-settings/1",
  "scenarios": {
    "read-only-command": { "target": "src/cli.ts" },
    "changing-command": {
      "target": "src/cli.ts",
      "environment": { "MOONS_OPENER": "/usr/bin/true" }
    }
  }
}
```

Each scenario gets the run folder `<runs folder>/<scenario>`. `launch`
runs with the scenario's environment; `drive`, `report` and `cleanup` run
with it plus `XDG_STATE_HOME` set to the run's `scratch/state`. The
example's state therefore lands in the run, and its visit page is the
expected file `{scratch}/state/my-agent-dojo/moons/visits/mars.txt`.
Scenarios run at the same time.

```text
$ RUNS="$(mktemp -d)/runs"
$ verify.ts drive-scenarios verify/scenario-settings.json "$RUNS"
met changing-command: 2 steps met.
met read-only-command: 2 steps met.
2 of 2 scenarios met. Stations: 1 swept, 3 driven, 9 owed. Summary: $RUNS/summary.json.
```

With the expected page changed to `mars has 3 moons.`, the unmet scenario
is named on stderr and the call exits 3:

```text
unmet changing-command: first unmet step first-run at files.0. Evidence: $RUNS/changing-command/evidence/changing-command/first-run.json
met read-only-command: 2 steps met.
1 of 2 scenarios met. Stations: 1 swept, 2 driven, 10 owed. Summary: $RUNS/summary.json.
```

`summary.json` in the runs folder holds, for each scenario, what `launch`,
`drive`, `report` and `cleanup` said (exit code, cause code, message), its
first unmet step, and its stations; then the union of stations and the
count of driven, swept and owed stations per command. With `--json` the
same summary is the `data` of one `verify-scenarios/1` line on stdout.
Upload the whole runs folder as the job's evidence: every run keeps its
`evidence/` and `state/`.

## Gotchas

- The runs folder must be new or empty, and outside every git work tree,
  like each run in it. Use `"$(mktemp -d)/runs"` or the hosted runner's
  temporary folder.
- Settings may not set `XDG_STATE_HOME`: `drive-scenarios` sets it for
  `drive`, `report` and `cleanup`, and keeps it off `launch`: with
  `XDG_STATE_HOME` inside the run folder, `launch` refuses that folder as
  not empty.
- `report` sees the target's stations through the scenario's environment.
  A target whose commands depend on a variable declares fewer stations
  without it, so give every scenario the variables its target mounts.
- Each helper call still goes through the kernel-free check. A run it cannot
  trust prints its `RAW FAIL` line naming the scenario and the command, and
  the whole call exits 70, whatever the other scenarios did.
- A scenario has one environment for all its steps: it cannot move a clock
  or crash a step between two steps of the same scenario.
