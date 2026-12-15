# Domain Docs

How the engineering skills should consume this repo's domain documentation when exploring the codebase.

## Before exploring, read these

- **`GLOSSARY-MAP.md`** at the repo root. It maps the root `GLOSSARY.md` and each context glossary (`kernel/src/kernel/GLOSSARY.md`, `kernel/src/shared/GLOSSARY.md`, `kernel/src/addons/{state,approval,diagnostics,programs,menu}/GLOSSARY.md`, and `skills/verify-cli/GLOSSARY.md`). Read the root glossary plus each context glossary relevant to your work.
- **`docs/adr/`**: sequentially numbered decision records such as `docs/adr/0005-raw-passthrough-commands.md` (ADR 0005). Read the ones that touch the area you are about to work in.

If any of these files do not exist, **proceed silently**. Do not flag their absence or suggest creating them upfront. The `/domain-modeling` skill creates them lazily when terms or decisions actually get resolved.

## File structure

Multi-context glossary map with repo-wide ADRs:

```text
/
├── GLOSSARY-MAP.md
├── GLOSSARY.md
├── docs/adr/
│   ├── 0001-kernel-free-forensics.md
│   ├── 0002-look-only-work-is-an-inspect-route.md
│   ├── 0003-empty-invocation-prints-plain-help.md
│   ├── 0004-route-prefix-scoped-help.md
│   └── 0005-raw-passthrough-commands.md
├── kernel/src/
│   ├── kernel/GLOSSARY.md
│   ├── shared/GLOSSARY.md
│   └── addons/
│       ├── approval/GLOSSARY.md
│       ├── diagnostics/GLOSSARY.md
│       ├── menu/GLOSSARY.md
│       ├── programs/GLOSSARY.md
│       └── state/GLOSSARY.md
└── skills/verify-cli/GLOSSARY.md
```

## Use the glossary's vocabulary

When your output names a domain concept (in an issue title, a refactor proposal, a hypothesis, a test name), use the term as defined in the owning glossary (see `GLOSSARY-MAP.md`). Do not drift to synonyms the glossary explicitly avoids.

If the concept you need is not in the glossary yet, that is a signal: either you are inventing language the project does not use (reconsider) or there is a real gap (record it via `/domain-modeling` in the same pull request that first uses it).

## Flag decision conflicts

If your output contradicts an existing decision record, surface it explicitly rather than silently overriding:

> _Contradicts ADR 0005 (raw passthrough commands), but worth reopening because..._
