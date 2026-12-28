---
slug: sulla-manage-file-memories
label: Manage Files-backed agent memory
trigger_when: When you need to read, create, update, organize, or prune durable agent memory documents in Sulla Files under Memory/ and keep Memory/MEMORY.md concise and indexed.
trigger_actions: [read file memory, update MEMORY.md, create a memory note, organize agent memory files, prune stale memory links]
trigger_phrases: [MEMORY.md, Memory/, file memory, agent memory files, self-managed memory, memory index, save a runbook in Memory]
scope: [sulla-files-memory, sulla-memory, sulla-files]
---

**When:** Use this skill whenever you maintain durable agent-internal working project notes, active task checklists, acceptance checklists, progress logs, runbooks, ledgers, or multi-section reference documents in `/mnt/sulla-files/Memory/` or update the `/mnt/sulla-files/Memory/MEMORY.md` pointer index. `Memory/` is for agents; `Projects/` is strictly for human-facing deliverables.

**Do:**
1. Check `<file_memory_index>` first on normal chat turns: if `Memory/MEMORY.md` exists, Sulla reads `/mnt/sulla-files/Memory/MEMORY.md` directly from the Sulla Files service and auto-injects it alongside `<brain_memory>` (up to 200 lines and 8,192 bytes UTF-8, skipping gracefully if Files is locked or unavailable). In workflow runs—where auto-injection is skipped—or after editing mid-turn, read `/mnt/sulla-files/Memory/MEMORY.md` directly.
2. Search existing memory files before creating a new document so you update in place instead of duplicating:
   `sulla files/search '{"query":"<topic>","folder":"Memory"}'`
   `sulla files/list '{"path":"Memory"}'`
3. Pick the right memory layer (or both when appropriate):
   - **Eight-domain PostgreSQL memory:** atomic standalone sentences (facts, preferences, human-stated rules, lessons). Post-turn writers capture these automatically with transcript provenance; you can also add or correct one directly without transcript provenance (for example `sulla memory/add_domain_memory '{"domain":"environment","content":"<one sentence>.","level":"fact"}'`, or `sulla memory/supersede_domain_memory`). Provenance on `add_domain_memory` and `supersede_domain_memory` is optional and all-or-none (all of `source_thread_id`, `source_conversation_id`, `from_seq`, `to_seq`, `evidence`, or none; `source_agent_id`/`source_channel_id` are optional extras only with the core five), while `merge_domain_memory_evidence` still requires full provenance.
   - **Files `Memory/`:** agent-internal working project notes, active task checklists, acceptance checklists, progress logs, structured durable documents, runbooks, environment maps, ledgers, and multi-section notes that need full markdown layout and survive container/VM restarts (never put these in `Projects/`).
   - **Both:** keep the full structured reference in `Memory/` and let domain memory hold the short atomic rule or summary.
4. Write or update the topic file in place under `/mnt/sulla-files/Memory/sulla/<topic>.md` (or the matching provider subfolder `/mnt/sulla-files/Memory/claude-code/<topic>.md` or `/mnt/sulla-files/Memory/codex/<topic>.md`). Agent writes under `Memory/` are automatically versioned and publish immediately with no Decide approval step unless per-file `require_approval = true` is set.
5. Update `/mnt/sulla-files/Memory/MEMORY.md` so each topic file has one concise pointer line with its path and purpose (for example `- [Memory/sulla/<topic>.md](Memory/sulla/<topic>.md) — <one-line summary>`). Keep the entire `MEMORY.md` well under 200 lines and 8,192 bytes UTF-8 so auto-injection never truncates it.
6. Prune stale, completed, duplicate, or broken entries from `Memory/MEMORY.md` whenever projects finish or topic files are consolidated or retired. If you need to inspect prior revisions or roll back a mistake:
   `sulla files/history '{"path":"Memory/MEMORY.md"}'`
   `sulla files/restore '{"path":"Memory/MEMORY.md","version_id":"<older-version-id>","expected_version_id":"<current-version-id>"}'`

**Check:** The topic file lives in the right `Memory/` subfolder, was updated in place without `-v2`/`-copy` duplicates, has a single concise pointer line in `Memory/MEMORY.md`, and `Memory/MEMORY.md` stays comfortably below 200 lines and 8 KB UTF-8 with no secrets or scratch content.

**Don't:**
- Don't put long prose, full runbooks, or multi-paragraph notes directly inside `Memory/MEMORY.md`; keep it strictly as a pointer index.
- Don't store secrets, credentials, API keys, private tokens, or crypto-wallet data anywhere under `Memory/`.
- Don't save ephemeral scratch, worker briefs, raw logs, build output, or test data in `Memory/` (keep ephemeral scratch in container cwd or `/tmp`).
- Don't dump agent task checklists, working project notes, or bookkeeping into `Projects/` — keep those in `Memory/` so `Projects/` stays strictly for human-facing deliverables.
- Don't create `-v2`, `-new`, `-copy`, or `-final` memory files; edit the canonical file in place.
