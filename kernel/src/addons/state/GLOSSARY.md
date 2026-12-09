# State add-on glossary

This file holds the words of the state add-on; `GLOSSARY-MAP.md` lists every glossary.

### Installation and add-ons

**State add-on**:
The add-on that owns the journal and the state a changing command works in.

**Journal**:
The state add-on's record of each changing command's intent, events and close, kept in the state root.

**Case**:
One changing command's entry in the journal, from intent to close.

**Unresolved case**:
A case with no close; it blocks later changes to the same resources until it is closed or superseded.

**Rooted store**:
The single module in the state add-on (`kernel/src/addons/state/rooted-store.ts`) that owns every filesystem operation under a command's verified state root.

**supersedeUnresolved**:
A changing command's promise that it is safe to run again, even alongside a
leftover copy of a program an earlier run started; with it, the next run of
the same kernel command whose declared resources cover the dead case's
declared resources closes that unresolved case as outcome unknown and names
it in its result as superseded.
_Avoid_: retry, force, reclaim (for supersedeUnresolved)

**State transaction**:
The one step in which a changing command makes its change, opened by
`state.transaction` and settled when its work and the journal record of it end.

**Coordination lock**:
What a state transaction holds on its declared resources from when it opens
until it settles, so no other changing command can change the same resources
meanwhile.
_Avoid_: lock (alone), mutex

**Filesystem root**:
A declared resource its author promises is the folder holding every effect of
a changing command, marked with `filesystemRoot: true` so an unresolved case
whose marked paths have all disappeared can close as outcome unknown. See also
**Working folder** in the programs add-on glossary.
_Avoid_: root (alone), state root (for a filesystem root)
