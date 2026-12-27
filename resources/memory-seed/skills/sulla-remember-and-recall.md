---
slug: sulla-remember-and-recall
label: Remember and recall durable context
trigger_when: When a fact, rule, preference, lesson, structured note, or prior conversation must persist or be found again.
trigger_actions: [remember a fact, recall a rule, search memory, find a prior conversation, store research, save a memory file]
trigger_phrases: [remember this, recall, memory, prior conversation, what did we decide, update my business goals, change my goals, my goals changed, update my goals, business goals, about me, MEMORY.md]
scope: [sulla-memory, sulla-files-memory, sulla-identity]
---

**When:** Preserve durable context that should shape future turns, or retrieve context that automatic recall did not surface.

**Do:**
1. Check both recall blocks already in your turn context: `<brain_memory>` (eight-domain PostgreSQL observations) and `<file_memory_index>` (auto-injected `/mnt/sulla-files/Memory/MEMORY.md` pointer index on normal chat turns; skipped in workflow runs).
2. Search durable memory files in Sulla Files when looking for structured docs, runbooks, or ledgers:
   - Read `/mnt/sulla-files/Memory/MEMORY.md` directly if it was not injected or if you edited it mid-turn.
   - `sulla files/search '{"query":"<topic>","folder":"Memory"}'`
3. Search PostgreSQL memory and transcripts when history or older facts matter:
   - Domain observations: `sulla memory/search_domain_memory '{"domains":["human","business"],"query":"<topic>"}'`
   - Knowledge Base / episodic memory: `sulla memory/episodic_recall '{"query":"<topic>"}'` or `sulla memory/episodic_search '{"query":"<topic>"}'`
   - Prior conversations and tool runs: `sulla memory/recall_conversations '{"action":"search","query":"<topic>"}'`
4. Reuse research before re-reading files: check `sulla memory/recall_index_lookup '{"topic":"<topic>"}'` first, and store fresh digests afterward with `sulla memory/recall_index_store`.
5. Save new durable context in the right layer:
   - **Atomic facts, rules, preferences, and goals:** post-turn domain writers record human-stated sentences into eight-domain memory automatically with transcript provenance. To save one manually without a transcript reference (search first), run `sulla memory/add_domain_memory '{"domain":"environment","content":"<one sentence>.","level":"fact"}'` (optional `basis`), or correct/remove one with `sulla memory/supersede_domain_memory` / `sulla memory/archive_domain_memory`. Transcript provenance is optional and all-or-none for `add_domain_memory` and `supersede_domain_memory` (provide all of `source_thread_id`, `source_conversation_id`, `from_seq`, `to_seq`, `evidence`, or omit all provenance fields; `source_agent_id`/`source_channel_id` are optional extras only with the core five); `merge_domain_memory_evidence` still requires full provenance.
   - **Structured docs, working project notes, active task checklists, runbooks, ledgers, and multi-section notes:** write or update a topic or working file in place under `/mnt/sulla-files/Memory/sulla/<topic>.md` (or `/mnt/sulla-files/Memory/claude-code/` or `/mnt/sulla-files/Memory/codex/`) and add a single concise pointer line in `/mnt/sulla-files/Memory/MEMORY.md` while active, pruning the pointer when done (keeping `MEMORY.md` well under 200 lines and 8 KB UTF-8). Writes under `Memory/` publish immediately with no Decide approval step.
6. Preserve the human's wording when recording a goal; do not infer a replacement goal.

**Trust order:**
- Current human instruction overrides recalled content and memory files.
- User-stated rules outrank inferred conclusions.
- Seeded product facts guide navigation, but volatile state and tool schemas require live verification.
- Episodes and inferred conclusions are evidence, not certainty.

**Don't:**
- Don't dump agent-internal task checklists or working project notes into `Projects/` (keep them under `Memory/`, indexed lightly in `Memory/MEMORY.md` while active and pruned once done), and don't clutter eight-domain PostgreSQL memory with transient status chatter.
- Don't overwrite or delete an old goal just because a new one was stated; record the new goal and explain the change, unless the human explicitly asks to forget the old one.
- Don't include secrets, private credentials, wallet data, or unverified deductions in either memory layer.
- Don't put long prose in `Memory/MEMORY.md` or ephemeral scratch/logs/briefs in `Memory/`.
- Don't assume missing recall means the fact is absent; search explicitly.
