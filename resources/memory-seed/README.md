# Sulla memory seed

This folder is what a fresh Sulla Desktop install knows about itself. It replaces
the retired `Docs/` reference pack. On startup, `MemorySeedSeeder`
(`pkg/sulla-desktop/agent/database/seeders/MemorySeedSeeder.ts`) loads it through
`MemoryPackLoader.installCoreSeed` → `MemoryPackDomainEntryBuilder` →
`SeededDomainObservationRepository.sync`, writing directly into the eight-domain
PostgreSQL store (`multi_domain_observations` and
`multi_domain_observation_revisions`)—never into the retired legacy v7
`subject_memory` item, overview, or skill tables. Live multi-domain recall serves
these seeded rows from a dedicated non-competing allotment of up to 2,048
installer-authored rows across all domains alongside the newest 256 active writer
observations per domain.

Everything here must be **true of current `main`**. Every tool name, parameter, path,
port, setting key and UI label must be checked against the source before it goes in.
If you can't verify something, leave it out.

## Layout

```
resources/memory-seed/
├── manifest.json          # { "version": <int> }. Bump it whenever any file changes.
├── subjects/<slug>.md     # one subject: overview, facts, rules
└── skills/<slug>.md       # one skill: when to use it, then exact steps
```

## Subject file: `subjects/<slug>.md`

```markdown
---
slug: sulla-files                 # kebab-case, unique across subjects, must match filename
kind: system                      # global | major | system | tool
name: Sulla Files                 # display name
parent: sulla                     # parent subject slug (must exist in the seed or be 'global')
aliases: [Files, file manager, /mnt/sulla-files, FUSE mount]   # convention-only metadata; not read by parser or recall
---

## Overview
3-12 plain sentences: what it is, where it lives, how an agent uses it, and its limits.
This is the subject's front page.

## Facts
- One verifiable statement per bullet. These become `conclusion` items.

## Rules
- DO: Instruction in the imperative. Why: one short reason.
- DON'T: Instruction. Why: reason.
- LESSON: Something that goes wrong and how to avoid it. Why: reason.
- PREFER: A preference between options. Why: reason.
- DECIDED: A settled direction. Why: reason.
```

### Strict `MemoryPackParser` & `MemoryPackDomainEntryBuilder` rules
- **Frontmatter:** every `subjects/*.md` and `skills/*.md` file must start with valid YAML frontmatter (`---\n...\n---`).
- **Parsed H2 headings in subjects:** `MemoryPackParser` parses ONLY three H2 headings in `subjects/*.md`: `## Overview`, `## Facts`, and `## Rules`. Any other `##` heading is silently dropped.
- **Single-line bullets only:** under `## Facts` and `## Rules`, `MemoryPackParser` matches only single-line `- ...` bullets (`^\s*-\s+(.+?)\s*$`). Wrapped continuation lines are silently dropped.
- **Rule prefixes:** `DO:`, `DON'T:`, `LESSON:`, `PREFER:`, and `DECIDED:` with an optional trailing `Why: <reason>`.
- **Aliases:** `aliases` in subject frontmatter is convention-only documentation metadata; `MemoryPackParser`, `MemoryPackDomainEntryBuilder`, and live recall do not read it.
- **Content length cap:** `MemoryPackDomainEntryBuilder.MAX_CONTENT` is **7,900 characters** per rendered subject overview, bullet, or skill entry (recall skips observations over 8,000 characters, so longer entries are truncated with `\n… (truncated)`). Keep each bullet concise (under ~300 chars) and every rendered overview and skill body well under 7,900 characters.
- **Portable content:** write for an agent on a brand-new install, run by a stranger. Do not include personal machine home paths (use `~/` or `/mnt/sulla-files/...`), real people's projects, PR numbers, dates, or secret-like strings (`validateMemoryPackFormat` rejects personal home paths and credential patterns).
- `## Facts` and `## Rules` are optional; leave out a section rather than pad it.

### Subject tree

```
global
└── sulla                (major)  Sulla: the harness you run in
    ├── sulla-desktop    (system) the app, windows, tabs, settings
    ├── sulla-vm         (system) the VM, exec vs exechost, paths, disk vs restart-lost dirs
    ├── sulla-files      (system) Files, the FUSE mount, versioning, folder metadata
    ├── sulla-memory     (system) eight-domain memory, what recall gives you
    │   └── sulla-files-memory (system) Files-backed agent memory under Memory/ and MEMORY.md
    ├── sulla-tools      (system) the `sulla <category>/<tool>` CLI, browse_tools, integrations proxy, MCP
    │   └── tool-<category>  (tool) one per tool category, e.g. tool-browser, tool-github
    ├── sulla-agents     (system) agents, spawn_agent, jobs, channels, heartbeat
    ├── sulla-workflows  (system) workflows: schema, nodes, triggers
    ├── sulla-functions  (system) custom functions
    ├── sulla-use-cases  (system) Use Cases in Files, drafts, publish through Decide
    ├── sulla-marketplace(system) marketplace, extensions, integration packages
    ├── sulla-repository (system) the sulla-desktop source repo: layout, services, how to build and ship
    └── ...              other features (capture studio, secretary mode, decide, cloud, mobile, vault, identity)
```

Content workers may add `system` subjects under `sulla` (or a relevant system parent) for features that need their own page.
Use the slugs above where they fit so seeded observations keep stable keys instead of creating duplicates.

## Skill file: `skills/<slug>.md`

```markdown
---
slug: sulla-tool-browser          # kebab-case, matches filename; sulla-tool-<category> for tool skills, sulla-<topic> otherwise
label: Use the Sulla browser tools
trigger_when: When you need to open a web page, click, fill a form, read a page or take a screenshot in Sulla's own browser.
trigger_actions: [open a url, take a screenshot, click a button, read page text]
trigger_phrases: [browser, screenshot, open the page, website, tab]
scope: [tool-browser]             # non-empty array of valid subject slugs
---

**When:** ...

**Do:**
1. Exact numbered steps with exact, copy-pasteable commands, e.g.
   `sulla browser/tab '{"action":"upsert","url":"https://example.com"}'`

**Tools:** every tool in the category, one line each:
- `sulla browser/screenshot '{"tabId":"<id>"}'`: what it returns. Required: tabId.

**Don't:**
- ...
```

- `MemoryPackDomainEntryBuilder` renders each skill into a single `skills`-domain observation containing `Skill <slug>: <label>`, `When:`, `Actions:`, `Phrases:`, `Scope:`, and the markdown body, capped at `MAX_CONTENT = 7,900` characters.
- Write `trigger_when`, `trigger_actions`, and `trigger_phrases` the way a person or agent describes needing the skill, not how the code names it.
- Each tool category gets one `sulla-tool-<category>` skill listing every tool in that category (name, what it does, required params, exact example).
- Topic skills (`sulla-manage-file-memories`, `sulla-build-workflow`, `sulla-spawn-and-manage-agents`, ...) cover multi-step jobs.

## How the seeder loads it

1. `MemorySeedSeeder.initialize()` reads `manifest.json` and calls `MemoryPackLoader.installCoreSeed(resolveMemorySeedDir())`.
2. `MemoryPackParser.parse()` reads `manifest.json`, `subjects/*.md`, and `skills/*.md` (ordered parent-first). Each Facts/Rules bullet gets its stable key `seed:<subject>:<sha1-12>`; subject overviews get `seed:overview/<slug>`; skills get `seed:skills/<slug>`.
3. `MemoryPackDomainEntryBuilder.build()` maps each subject to one of the eight domains via `V7SubjectDomainMap` (then nearest mapped parent, then kind: `tool`/`system` → `environment`, `person` → `human`, `client`/`business` → `business`, fallback → `projects`), maps every skill to `skills`, renders each entry as a `fact` observation under 7,900 chars, and attaches `legacyContent` for bullet adoption.
4. `SeededDomainObservationRepository.sync()` reconciles namespace `seed:` with `written_by = 'memory-seed'` inside a transaction serialized by an advisory lock:
   - **Identity & v7 adoption:** revisions are stored with `source_thread_id = 'seeded:<key>'` (`seeded:seed:...`) and `source_conversation_id = 'seeded:<key>#r<revision>'`. Existing migrated `v7:seed:*` rows with `source_agent_id = 'memory-seed'` are adopted without duplicating; unchanged migrated copies are left as-is.
   - **Create / supersede / reactivate:** missing keys create revision 1; live keys whose content hash changed (and does not match `legacyContent`) supersede with a new revision; keys previously archived by `'memory-seed'` are reactivated (and superseded if changed).
   - **Archive removed items:** live observations owned by `'memory-seed'` whose key is no longer in the seed are soft-archived (never deleted) with `archived_by = 'memory-seed'`.
   - **Respect human/writer ownership:** if a domain writer has superseded a seeded observation, or another actor archived it, the seeder skips it and leaves their revision/state untouched.
5. **Recall serving:** live multi-domain recall serves installer-authored revisions (`seeded:*`, adopted `v7:seed:*` by `'memory-seed'`, and adopted `v7:pack:<slug>:*` by `'memory-pack:<slug>'`) from a separate 2,048-row allotment across all domains so normal writer activity (256 newest active observations per domain) never evicts them.

## Memory packs (installable memory)

A memory pack is a **skill Use Case** that carries memory in the same format as the core seed. It is distributed, installed, customized, and uninstalled alongside its skill.

```
Use Cases/skills/<pack-slug>/
├── SKILL.md              # frontmatter includes memory_pack: true; body explains the pack and customization
└── memory/
    ├── manifest.json     # { "version": <int from 1 through 999999> }; bump on every change
    ├── subjects/<slug>.md   # same format as the core seed
    └── skills/<slug>.md     # same format as the core seed
```

- **Storage & namespace:** `MemoryPackLoader.installFiles()` writes pack observations directly into the eight-domain store (`multi_domain_observations` / `multi_domain_observation_revisions`) under namespace `pack:<slug>:` (`source_thread_id = 'seeded:pack:<slug>:...'`, `written_by = 'memory-pack:<slug>'`). `subject_memory.packs` stores only the pack registry metadata (`slug`, `version`, `source`, `installed_at`, `files_hash`); no `subject_memory` memory rows are written.
- **Install, sync & uninstall:** install and sync run idempotently in a single transaction alongside the registry update; changed entries supersede, removed items are archived with `archived_by = 'memory-pack:<slug>'`, and writer-superseded or externally-archived rows are preserved. Uninstall removes the `subject_memory.packs` row and archives every live observation in the pack's namespace.
- **Lifecycle & tools:** installing a pack from the marketplace, publishing an edited pack in Files, and disabling or deleting the pack skill trigger install, sync, and uninstall automatically. `memory/pack_validate`, `memory/pack_install`, `memory/pack_sync`, `memory/pack_uninstall`, and `memory/pack_list` manage packs explicitly. Marketplace installation is compensated if memory installation fails so the skill and memory cannot diverge.
- **Limits & validation:** file names must be relative with no `..` segments; each file may be at most 256 KiB; a pack may contain at most 500 files and 2 MiB total; `manifest.json` version must be an integer from `1` through `999999`. `validateMemoryPackFormat` also checks slug/filename match, required frontmatter fields, valid parent/scope subjects, and absence of personal home paths or secrets. `MemoryPackLoader.validate` emits a warning when a pack defines a subject slug already present in the core seed.
