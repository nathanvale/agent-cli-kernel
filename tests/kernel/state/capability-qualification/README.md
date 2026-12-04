# Capability qualification records

Each `<row id>.json` file here is the capability qualification record that one
capability qualification row cites. Only `bun run capability-qualification-run`
writes one; never edit a qualification record by hand. Each row also cites its
committed review record at `<row id>.review.json` (schema
`capability-qualification-review/1`), written by a separate reviewing session
that built, ran and merged nothing in the unit. The maintainer decided on 29
November 2026 to stop countersigning rows.

- Record schema and fields: `capability-qualification-record/1` and
  `capability-qualification-review/1`, owned by
  [`tests/kernel/state/capability-qualification-record.ts`](../capability-qualification-record.ts)
  and documented in
  [`kernel/src/addons/state/DESIGN-V2-CLOSURE.md`](../../../../kernel/src/addons/state/DESIGN-V2-CLOSURE.md)
  section 3.
- Closure-part map and case selection: owned by `closureReviewParts` and
  `capabilityQualificationCases` in
  [`tests/kernel/state/capability-qualification-record.ts`](../capability-qualification-record.ts).
  Every review record lists, for each entry in `closureReviewParts`, what was
  applied, what was not and why.
- A row needs two capability qualification runs in its record: the first
  through the test entry (`fixture.ts`) with the candidate row, the second
  through `index.ts` with the row in the production
  capability qualification table, on the row's own branch. Each run records the
  session that ran it from `SX_QUALIFICATION_SESSION`.
- Case Q03.a, in `capability-qualification-record.test.ts`, refuses a
  production row whose qualification record or review record is missing, made
  with an overridden fact, for another platform or for changed source, short of
  a run or a passed required case, omits any entry in `closureReviewParts`, or
  names a reviewing session that also ran either qualification entry.
- Each run's `sourceHash` hashes the files returned by `qualifiedSourceFiles`
  in [`tests/kernel/state/capability-qualification-record.ts`](../capability-qualification-record.ts)
  under each file's path relative to the kernel source root, so moving the
  kernel source root without changing those bytes keeps the same hash.
- A record from the hosted runner is not evidence (decision T, Nathan,
  19 November 2026). Two Darwin APFS rows are planned: `darwin-27-apfs`
  (laptop, macOS 27 / Darwin 27) and `darwin-25-apfs` (Mini, macOS 26.6 /
  Darwin 25), replacing decision I (Nathan, 4 December 2026: "the kernal need
  darwin support for this too").

Command line, from the repository root on the platform under test:

```sh
SX_QUALIFICATION_SESSION=<session-id> bun run capability-qualification-run <candidate row file> <state root parent> [--entry fixture.ts|index.ts]
```

The candidate row file is JSON with the row's `id`, `os`, `majorRelease`,
`observedRelease`, `filesystem`, `primitive` and `bootIdentitySource`, kept
outside the checkout. For a Linux row, `filesystem` carries `name` and numeric
`type` (for example `{ "name": "btrfs", "type": 2435016766 }`) and
`bootIdentitySource` is `"/proc/sys/kernel/random/boot_id"`. For a Darwin row,
`os` is `"darwin"`, `filesystem` carries `name` only (`{ "name": "apfs" }`,
matching `statfs.f_fstypename`, with no `type`), `primitive` is
`"darwin O_EXLOCK at open"`, and `bootIdentitySource` is
`"sysctl kern.bootsessionuuid"`. The state root parent is a folder on the
filesystem under test; each case makes its state root inside it. Give both as
absolute paths: `bun run` starts the command at the repository root.
