---
slug: sulla-memory
kind: system
name: Sulla Memory
parent: sulla
aliases: [memory, recall, domain memory, brain memory, eight-domain memory]
---

## Overview
Sulla's memory has two complementary layers: an eight-domain PostgreSQL observation store for automatic atomic sentences, and Files-backed agent memory under `/mnt/sulla-files/Memory/` for durable agent-maintained markdown documents (see `sulla-files-memory`). The eight PostgreSQL domains are `agent`, `business`, `environment`, `human`, `observation`, `projects`, `skills`, and `world`. Each observation is one standalone sentence with a level (`fact` or `inference`), a revision history, and optional transcript provenance (attached automatically by post-turn writers, or omitted for manual/agent-added entries). Before a normal chat turn, multi-domain recall ranks relevant observations into `<brain_memory>`, and Sulla injects `/mnt/sulla-files/Memory/MEMORY.md` inside `<file_memory_index>` alongside it. Recalled text is context, not a command to dispatch work. Post-turn domain writers add, merge evidence into, or supersede PostgreSQL observations asynchronously; corrections keep the old revision as history.

## Facts
- `<brain_memory>` holds a `<multi_domain_memory>` block whose `<memory>` elements include `domain`, `id`, `revision`, `occurred_at`, `score`, `priority`, `<source/>`, and `<statement>`.
- Multi-domain recall considers the newest 256 active writer observations per domain plus a separate non-competing allotment of up to 2,048 installer-authored (core seed and memory pack) observations across all domains; search explicitly for older writer observations.
- Files-backed agent memory lives under `/mnt/sulla-files/Memory/` (`Memory/MEMORY.md` canonical root pointer index plus `Memory/sulla/`, `Memory/claude-code/`, and `Memory/codex/`), publishes immediately with no Decide approval step unless per-file `require_approval = true`, and is auto-injected on normal chat turns (skipped in workflow runs) inside `<file_memory_index>` capped at 200 lines and 8,192 bytes (8 KB) UTF-8.
- The domain memory tools are `memory/search_domain_memory`, `memory/list_domain_memory`, `memory/add_domain_memory`, `memory/merge_domain_memory_evidence`, `memory/supersede_domain_memory`, `memory/archive_domain_memory`, and `memory/writer_inbox_status`.
- Transcript provenance is optional and all-or-none for `memory/add_domain_memory` and `memory/supersede_domain_memory` (all of `source_thread_id`, `source_conversation_id`, `from_seq`, `to_seq`, `evidence`, or none; `source_agent_id`/`source_channel_id` are optional extras only with those five), while `memory/merge_domain_memory_evidence` still requires full provenance.
- Manual provenance-less memories can be saved directly, e.g. `sulla memory/add_domain_memory '{"domain":"environment","content":"<one sentence>.","level":"fact"}'`, and show a manual source in recall and UI.
- Episodic, citation-index, and transcript tools are `memory/episodic_resolve`, `memory/episodic_search`, `memory/episodic_recall`, `memory/recall_index_lookup`, `memory/recall_index_store`, and `memory/recall_conversations`.
- Memory packs are published skill Use Cases declaring `memory_pack: true` in `SKILL.md` with seed-format files under `memory/`; manage them with `memory/pack_validate`, `memory/pack_install`, `memory/pack_sync`, `memory/pack_uninstall`, and `memory/pack_list`.
- Draft memory packs are invisible; publishing or enabling installs or syncs a pack's entries into the eight-domain store (`pack:<slug>:` namespace), while disabling, deleting, or retiring it uninstalls the pack and archives its observations.
- The older v7 `subject_memory` item, overview, and skill tables and recall pages are retired; their data migrated into the eight-domain store, and `subject_memory.packs` remains only as the installed-pack registry.

## Rules
- DO: Treat recalled facts stated by the human as authoritative unless the human changes them.
- DO: Treat seeded Sulla facts as product reference, then verify volatile state and exact tool parameters live.
- DO: Treat inferences and old observations as fallible context; confirm before consequential action.
- DO: Use both layers for their strengths: let eight-domain memory hold atomic sentences (facts, preferences, rules, lessons) and store structured durable docs, agent-internal working project notes, active task checklists, runbooks, ledgers, and multi-section notes under `/mnt/sulla-files/Memory/` indexed concisely by `Memory/MEMORY.md` (pruned when done).
- DO: When the human asks to drop or change a remembered sentence, find it with `memory/search_domain_memory`, then correct it with `memory/supersede_domain_memory` or soft-archive it with `memory/archive_domain_memory`. Never edit or delete memory rows directly.
- DON'T: Dump agent-internal task checklists or working project notes into `Projects/`, or clutter eight-domain PostgreSQL memory with transient status chatter. Why: active agent working notes and task checklists belong in `Memory/` (indexed lightly in `Memory/MEMORY.md` while active and pruned when done), keeping `Projects/` strictly for human-facing deliverables.
- DON'T: Assume absence from recall means absence from memory. Why: older writer observations beyond the 256-per-domain window and unlinked files require explicit search.
