# Agent Guide

- For CLI kernel behaviour or missing planning records, use the
  [CLI kernel authority and record owners](cli-kernel.md).
- For opening, reviewing, or merging a pull request, use the
  [pull request workflow](pull-requests.md).
- For changing the author skill that ships in the package, or a red
  `author-guide` test, use the [author skill upkeep](author-guide.md).
- For issue tracking, triage labels, and domain docs (glossaries and ADRs),
  use [issue tracker](issue-tracker.md), [triage labels](triage-labels.md),
  and [domain docs](domain.md).
- For choosing a test area or reproducing a failed hosted check, use
  [Checks](#checks).

## Checks

Run focused tests with `bun run test:area <area>`. Run it without an area
to list the choices. It refuses a run that stopped before its end. Run the
full suite and timing-sensitive cases on a hosted check or on the test host
named in the brief.

The commit hook runs its checks side by side and prints every failing one. To
run one alone on the staged files, name it:
`sh .githooks/pre-commit <names|file-size|format|lint|types|fallow>`.

For a new or changed refusal or bound, use the
[test proof guide](../standards/test-proof.md#refusals-and-bounds).

For a red `commits` job, run `bun run check:commits <base>`. It checks each
commit at its own head. On a pull request, the `commits-carry` job may
skip commits an earlier run judged with the same checker tree; its log says
which and why (`scripts/carried-verdict.ts`). Any doubt judges every commit.
For a red `fault-replay` check, open the red
`fault-replay-shard` job and run `bun run fault-replay <id>` for the
fault it names.
Re-run only a pull request's newest Hosted check run: re-running an older one
cancels the newest.
