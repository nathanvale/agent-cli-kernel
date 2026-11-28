# Repository Gate Notes

What the gates of the repository rows refuse and where, what stays with the reviewer, and which witnesses taught each note. The [rule table](../../CODING_STANDARDS.md#rule-table) links each note.

## Linux and macOS

- Hosted check (`.github/workflows/ci.yml`) runs on every pull request.
- `R1.platform-outcomes-pinned` pins unproved diagnostics rows only.
- State `caseTest` and `supportingTest` cases can go unproved off their
  platform; only the in-process ones are pinned, as Platform Parity says
  (fault `a0d17cc-in-process-control`).
- `tests/kernel/approval/approval-addon.test.ts` still reports unproved cases
  through `test.skip`.
- `.github/workflows/macos-nightly.yml` runs on schedule once it reaches
  `main`.
- Lint `repository/no-host-path-literal` refuses a string, or the head of a
  template literal, that starts at `/private`, `/usr`, `/var`, `/tmp`,
  `/etc`, `/opt`, `/Users`, `/home`, `/Library` or `/System`, in every file
  `eslint.config.mjs` lints outside the kernel. `/dev/null`, `/bin/sh` and a
  shebang pass: both hosts have them.
- Fault `b79a4ac-platform-rules` drops `/private` from that list; the lint
  case for the [ff5fffe] shape kills it.
- Review only: a path built at run time, such as `"/" + "tmp"` or
  `join("/", "usr")`; a host path after a template expression; other roots,
  such as `/proc` or `/run`; and `kernel/` and `tests/kernel/`, which this
  lint skips.
- Witnessed: [8e4ec47], [ff5fffe].

## Glossary

- `tests/template/glossary/glossary.test.ts`, with its shrinking `recorded-hits.json`,
  checks the `scope` listed in `tests/template/glossary/term-table.json`.
- That scope is kernel source, kernel tests, and the kernel's lint config.
  `src/` and docs are review only.
- The symbol gate (`scripts/public-declarations.ts`) applies the GLOSSARY.md
  Avoid and Qualify rules to the public declarations reached from the kernel's
  seven `package.json` entry points, listed in
  `tests/template/names-check/public-surface.json`, following re-exports:
  exports, and one level of members, parameter keys and return properties
  deep. Locals and comments stay review only.
- Witnessed: [2784de0], [356cce9].

## Envelopes read from other programs

- Five planted faults cover protocol checks on envelopes read by
  `skills/verify-cli/`:
  - `3306233-ready-envelope-exit-must-be-zero` (`skills/verify-cli/helper/ready.ts`):
    compares discovery envelope `result.exitCode` against `0` instead of the
    process exit code; `sweep.test.ts` kills it.
  - `3306233-sweep-credits-any-usage-cause` (`skills/verify-cli/helper/sweep.ts`):
    accepts any declared refusal cause on a usage probe instead of
    `invalidInvocation`; `sweep.test.ts` kills it.
  - `3ad9232-envelope-needs-only-result` (`skills/verify-cli/helper/target.ts`):
    drops the `result.commandIdentity` and `result.causeCode` checks in
    `envelopeOf`; `in-process.test.ts` kills it.
  - `b7fb111-check-skips-exit-mismatch` and `b7fb111-check-skips-usage-exit`
    (`skills/verify-cli/verify.ts`): skip checking envelope vs process exit
    code and the helper probe exit code `2`; `trust.test.ts` kills each.
- Review only: protocol checks on envelopes read outside `skills/verify-cli/`,
  and other envelope-reading call sites or protocol fields inside
  `skills/verify-cli/` not covered by these five faults.
- Witnessed: [0ab74b8], [3306233], [3ad9232].

## Paths and outputs

- Lint `repository/paths-use-rooted-file` refuses direct filesystem opens and
  `Bun` file access across `kernel/src/` outside the qualified source and the
  pinned rooted-file owners, routing derived-path reads through
  `readRootedFile` in `kernel/src/shared/rooted-file.ts`.
- Four planted faults cover physical path resolution and output hashing in
  `skills/verify-cli/`:
  - `480dec5-work-tree-walk-lexical` and `02311f4-run-walk-from-alias-parent`
    (`skills/verify-cli/helper/launch.ts`): skip resolving symbolic links with
    `physical(folder)` before walking parent directories (`nearestAbove`) or
    taking the parent (`runAbove`); `launch.test.ts` kills each.
  - `b2dcc8f-stdout-compared-by-length-only` (`skills/verify-cli/verify.ts`):
    drops the `stdoutSha256` comparison in `compared`; `trust.test.ts` kills it.
  - `1c5a65d-every-run-id-blanked` (`skills/verify-cli/helper/place.ts`):
    blanks every `runId` UUID in stdout instead of only `result.runId`;
    `trust.test.ts` kills it.
- Review only: symbolic-link resolution and program output comparisons outside
  `skills/verify-cli/`, and other path-resolution or output-comparison sites
  inside `skills/verify-cli/` not covered by these four faults.
- Witnessed: [480dec5], [02311f4], [b2dcc8f], [1c5a65d].

## Untrusted values

- Review scopes and exceptions in [Untrusted-value lints](gate-coverage.md#untrusted-value-lints).
- Fault `b9e392f-payload-rules` lets an index signature declare every key;
  the lint case for the [r4580070979] shape kills it.
- Witnessed: [b456208], [5cbff3a], [r4580070968], [r4580070979],
  [r4580077776], [r4606943328].

## Failed reads

- Shared script read predicates live in `scripts/read-file.ts`
  (`errorCode`, `isAbsentError`, `isMissingDirectoryError`,
  `readOptionalUtf8`, `readOptionalDirectory`), used by
  `scripts/check-file-size.ts`, `scripts/planted-fault-folders.ts`, and
  `scripts/planted-fault-patch.ts`.
- Fault `a84ba6f-read-file-absent` treats every file-read error as absent;
  fault `a84ba6f-read-file-missing-dir` treats every directory-read error as
  absent; fault `a84ba6f-read-file-own-code` reads inherited prototype `code`
  values; fault `a84ba6f-planted-fault-folders-read` reverts `folderFiles`
  to `existsSync`; fault `a84ba6f-planted-fault-patch-read` reverts
  `patchText` to `existsSync`. `tests/template/read-file/read-file.test.ts`
  kills all five.
- Review only: readers outside those faulted paths (including
  `scripts/planted-fault-folders.ts`'s legacy-list check, other scripts,
  `kernel/`, and `skills/`), git command exit-code checks, and
  required-input reads.
- Witnessed: [a84ba6f], [ff852e8], [5048d5e], [0ab74b8].

## One owner

- Lint `repository/tests-use-test-folder` refuses `tmpdir()`, `mkdtemp()`
  and `mkdtempSync()` in `tests/`, outside `tests/support/test-folder.ts`.
  That shared `tests/support/` module owns test folders through
  `testFolder()`, which honours `STATE_TEST_DIR`.
- The lint traces a callee to the name it was imported or read as: a named,
  renamed, default or namespace import, `require()`, `import()`,
  destructuring, an alias, or a member with a string key. A key built at
  runtime, a function passed in as a parameter, and a helper module that
  re-exports one under another name stay review.
- Witnessed: [e7c771c], [c0b4bf5].

## Commits

- `bun run check:commits <base>` installs, type-checks and lints each commit
  in `<base>..HEAD` at its own head, in a temporary worktree. Four
  `commits-shard` jobs split a pull request's range; `commits` needs all.
- A test-first commit may leave its new test red until the next commit.
  - `scripts/check-commits.ts` (`steps`) runs three commands per commit:
    `bun install --frozen-lockfile`, `bun run typecheck`, and `bun run lint`.
  - That lets test-first commits keep their new test red until the fix commit,
    matching
    [`.agents/skills/kernel-work/SKILL.md`](../../.agents/skills/kernel-work/SKILL.md#build)
    (Build) and
    [`docs/standards/planted-faults.md`](planted-faults.md#planted-faults)
    ("RED-then-GREEN").
- It never checks `f20777f` or an older commit. Some of those are red.
- Formatting at each commit stays review.
- Witnessed: [2d0c390], [258365e], [59d45c1], [de45f44], [d3df03e],
  [4737c48], [e07d962].

## Comments

- The lint checks comment markers (requiring a named platform, tool or
  mechanism after `Platform:` and an id, ruling date or question number after
  `accepted decision`), exact directives (alone on their line with a reason in
  words, every line of a comment block checked, and `allowBiomeLint` set per
  repository configuration), and cast placement. Review the truth of
  `Platform:` and `Interface:` claims. See [the gate's coverage](gate-coverage.md#comments).
- Witnessed: [08284b7], [887b514].

## Recorded hits

Use the [recorded hits guide](gate-coverage.md#recorded-hits)
when adding, fixing, or pruning a lint hit.

[c0b4bf5]: https://github.com/nathanvale/bun-typescript-template/commit/c0b4bf5e77558cc08922d5b303f5d9ba0af87066
[b456208]: https://github.com/nathanvale/bun-typescript-template/commit/b456208a45baa1f912a27a60eb70353c1e64d251
[5cbff3a]: https://github.com/nathanvale/bun-typescript-template/commit/5cbff3a87746defffd2672320038c48fbd1ddbc6
[e7c771c]: https://github.com/nathanvale/bun-typescript-template/commit/e7c771c89f63ffeeb609b03e4f670e9d43ea53fb
[2784de0]: https://github.com/nathanvale/bun-typescript-template/commit/2784de083f90d5f72f1b10037bfc64a8eeccff3f
[356cce9]: https://github.com/nathanvale/bun-typescript-template/commit/356cce90dd2c4a75c7462f5d8f789b52bdaefaed
[2d0c390]: https://github.com/nathanvale/bun-typescript-template/commit/2d0c3902e6ca538b1e9dfd64c97458bd4b4f88ae
[258365e]: https://github.com/nathanvale/bun-typescript-template/commit/258365ed51313b4b190361d79609bc93bfc13d6a
[59d45c1]: https://github.com/nathanvale/bun-typescript-template/commit/59d45c1b84d347e3a8b2d617ac73e36096790dc9
[de45f44]: https://github.com/nathanvale/bun-typescript-template/commit/de45f443c1c71221a29ae03c203bd00ef1a4bffb
[d3df03e]: https://github.com/nathanvale/bun-typescript-template/commit/d3df03eccd47e3054de9e442971f778d1f13e803
[4737c48]: https://github.com/nathanvale/bun-typescript-template/commit/4737c4869802bb53893387df9919171855e83b11
[e07d962]: https://github.com/nathanvale/bun-typescript-template/commit/e07d962f016dc07ca442724621fd0406084521cc
[08284b7]: https://github.com/nathanvale/bun-typescript-template/commit/08284b762cf58a08777c846637a427e84caf0fe9
[887b514]: https://github.com/nathanvale/bun-typescript-template/commit/887b5140efe57411a674f872c1269d40b7bf019b
[8e4ec47]: https://github.com/nathanvale/bun-typescript-template/commit/8e4ec47c9603f50548edb7d71087bd7f8d840819
[ff5fffe]: https://github.com/nathanvale/bun-typescript-template/commit/ff5fffe0718d64921d899aba35fca14b58d6f69a
[r4580070968]: https://github.com/nathanvale/bun-typescript-template/pull/6#discussion_r4580070968
[r4580070979]: https://github.com/nathanvale/bun-typescript-template/pull/6#discussion_r4580070979
[r4580077776]: https://github.com/nathanvale/bun-typescript-template/pull/6#discussion_r4580077776
[r4606943328]: https://github.com/nathanvale/bun-typescript-template/pull/80#discussion_r4606943328
[a84ba6f]: https://github.com/nathanvale/agent-cli-kernel/commit/a84ba6f3d4575ae99f51f79845f29403b9bb04a7
[ff852e8]: https://github.com/nathanvale/agent-cli-kernel/commit/ff852e8f0daed7dc23fc8b092043ab2ddff68c8d
[5048d5e]: https://github.com/nathanvale/agent-cli-kernel/commit/5048d5e01932fa8ab9c177e351f33423cb507c1e
[0ab74b8]: https://github.com/nathanvale/agent-cli-kernel/commit/0ab74b894857b6b741be277e2f2fd41764e96cd2
[3306233]: https://github.com/nathanvale/agent-cli-kernel/commit/3306233b2c96aaf5cbe754ac252df9f0da83a5b1
[3ad9232]: https://github.com/nathanvale/agent-cli-kernel/commit/3ad9232a4c3b3f14e3a8e0240ff215c68d8a6784
[480dec5]: https://github.com/nathanvale/agent-cli-kernel/commit/480dec562f5b95c329df84b3e3f69125e3b20131
[02311f4]: https://github.com/nathanvale/agent-cli-kernel/commit/02311f4b282fa2c1fd75b6cee9b1f03a045d2df0
[b2dcc8f]: https://github.com/nathanvale/agent-cli-kernel/commit/b2dcc8feba2b211d775f3cc22f1bb16a0ffc4a1c
[1c5a65d]: https://github.com/nathanvale/agent-cli-kernel/commit/1c5a65d1c58a0078562d00c583a687524ea59c39
