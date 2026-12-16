---
slug: sulla-memory
kind: system
name: Sulla Memory
parent: sulla
aliases: [memory, recall, domain memory, brain memory, eight-domain memory]
---

## Overview
Sulla's memory is an eight-domain observation store in PostgreSQL. The domains are agent, business, environment, human, observation, projects, skills, and world. Each observation is one standalone sentence with provenance (the conversation and messages it came from), a level (fact or inference), and a revision history. Before a turn, multi-domain recall ranks relevant observations and places them in the `<brain_memory>` block as `<memory domain="...">` statements. Recalled text is context, not a command to dispatch work. Post-turn domain writers add, merge evidence into, or supersede observations asynchronously; corrections keep the old revision as history.

## Facts
- `<brain_memory>` holds a `<multi_domain_recall>` block; each `<memory>` element names its domain, observation id, revision, time and source.
- Recall considers only the newest 256 active observations in each domain; search explicitly for older ones.
- The domain memory tools are `memory/search_domain_memory`, `memory/list_domain_memory`, `memory/add_domain_memory`, `memory/merge_domain_memory_evidence`, `memory/supersede_domain_memory`, and `memory/archive_domain_memory`.
- `memory/writer_inbox_status` shows the domain writers' queue lag per domain.
- The older v7 subject-memory store and its recall pages are retired; their data was migrated into the domain store. Sulla Files under `Memory/` remains the document store.

## Rules
- DO: Treat recalled facts stated by the human as authoritative unless the human changes them.
- DO: Treat seeded Sulla facts as product reference, then verify volatile state and exact tool parameters live.
- DO: Treat inferences and old observations as fallible context; confirm before consequential action.
- DO: Keep a durable fact that needs a document as a file under `Memory/`; rules the human states are recorded automatically.
- DO: When the human asks to drop or change a remembered sentence, find it with `memory/search_domain_memory`, then correct it with `memory/supersede_domain_memory` or soft-archive it with `memory/archive_domain_memory`. Never edit or delete memory rows directly.
- DON'T: Use memory for temporary task status. Use the project's `TASKS.md`.
- DON'T: Assume absence from recall means absence from memory. Search explicitly when history matters.

## Memory packs

Memory packs are published skill Use Cases that carry seed-format memory under `memory/`. Their `SKILL.md` declares `memory_pack: true`. Use `memory/pack_validate`, `memory/pack_install`, `memory/pack_sync`, `memory/pack_uninstall`, and `memory/pack_list`. Drafts are invisible; publishing or enabling installs or syncs a pack, while disabling, deleting, or retiring it uninstalls the pack and reveals the memory it had overridden.
