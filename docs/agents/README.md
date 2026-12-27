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
to list the choices. It refuses a run that stopped before its end. It runs an
area of more than three test files in three workers, and a smaller one in one
process. Your own `--parallel=<count>` replaces that count. With `--bail` it
keeps one worker, so the run still stops at the failing test. With workers, a
test file that ends its own process fails the run with exit code 1, whatever
code it gave.

With workers it also passes `--no-isolate`, so an error thrown after its own
test has ended still fails the run while its worker has another file to run.
The preloaded late failure guard waits 1 s after every file under workers, and
once at the end of a single-process run, so a late error in any file (including
the last file a worker runs) fails the run if it lands within that second; an
error landing more than 1 s after a file's last hook stays uncovered. Your own
`--isolate` or `--no-isolate` replaces the flag. Your own `--parallel` drops
it, and Bun then isolates each file. `--bail` drops it too, but its one worker
doesn't isolate files.

Run the full suite and timing-sensitive cases on a hosted check or on the
test host named in the brief.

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
