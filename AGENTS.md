# Agent CLI kernel

## Before work

- Run the doctor with `bun run doctor` and apply any repair it names.
- For CLI kernel work in `kernel/` or `tests/kernel/`, use
  [kernel-work](.agents/skills/kernel-work/SKILL.md).
- For the author skill that ships in the package, `skills/agent-cli-kernel/`,
  or a red `author-guide` test, use the
  [author skill upkeep](docs/agents/author-guide.md).
- Use the [repo gardener](.agents/skills/repo-gardener/SKILL.md) skill for
  an operator correction, review finding, rule row that needs a gate,
  unused guidance, or a name the names check refuses.

## Authority

- For CLI kernel behaviour, read the [CLI kernel authority](docs/agents/cli-kernel.md).
- Before naming a file, folder, test, or commit, read the
  [glossary map](GLOSSARY-MAP.md).

## Coordination context

- When CLI kernel work needs a private record, find its
  [planning record owner](docs/agents/cli-kernel.md#coordination-context).

## Checks

- Run the names check area with `bun run test:area names-check`.
- For a test area, the full suite, timing-sensitive tests, or a failed
  hosted check, use the [test and hosted check guidance](docs/agents/README.md#checks).
- Review a diff using the [review routine](CODING_STANDARDS.md#review-routine).
- To inspect a stuck state journal, diagnostics folder, approval folder, or
  verification run without starting the kernel, run
  `bun skills/verify-cli/verify.ts forensics <run|state|diagnostics|approval> <path>`
  ([forensics](skills/verify-cli/features/forensics.md)).

## Pull requests

- For opening, reviewing, or merging a pull request, follow the
  [pull request workflow](docs/agents/pull-requests.md).

## Agent skills

### Issue tracker

Issues and specs for this repo are tracked in GitHub Issues on
`nathanvale/agent-cli-kernel` via the `gh` CLI. See
[docs/agents/issue-tracker.md](docs/agents/issue-tracker.md).

### Triage labels

Uses the five canonical triage labels (`needs-triage`, `needs-info`,
`ready-for-agent`, `ready-for-human`, `wontfix`). See
[docs/agents/triage-labels.md](docs/agents/triage-labels.md).

### Domain docs

Multi-context glossary map (`GLOSSARY-MAP.md` linking `GLOSSARY.md` plus
`kernel/src/{kernel,shared}/GLOSSARY.md`,
`kernel/src/addons/{approval,diagnostics,menu,programs,state}/GLOSSARY.md`,
and `skills/verify-cli/GLOSSARY.md`, with numbered ADRs in `docs/adr/`). See
[docs/agents/domain.md](docs/agents/domain.md).
