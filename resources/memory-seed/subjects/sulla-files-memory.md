---
slug: sulla-files-memory
name: Sulla Files Agent Memory
kind: system
parent: sulla-memory
aliases: ["Memory/", "MEMORY.md", "/mnt/sulla-files/Memory", "file memory", "agent memory files", "self-managed memory"]
---

## Overview
Sulla Files Agent Memory is the durable markdown document layer for agents under `/mnt/sulla-files/Memory/`, complementing the automatic eight-domain PostgreSQL observation store. It holds agent-internal working project notes, active task checklists, acceptance checklists, progress logs, runbooks, ledgers, environment maps, and multi-section notes that survive container and VM restarts without cluttering the human's `Projects/` folder. Its canonical root pointer index is `/mnt/sulla-files/Memory/MEMORY.md`, with provisioned subfolders `Memory/sulla/`, `Memory/claude-code/`, and `Memory/codex/` for full topic and working project files. On normal chat turns, Sulla automatically injects `Memory/MEMORY.md` inside `<file_memory_index>` alongside `<brain_memory>` so agents see their index without an extra read.

## Facts
- Provisioned memory folders in Sulla Files are `Memory/`, `Memory/sulla/`, `Memory/claude-code/`, and `Memory/codex/`.
- The canonical root pointer index is `/mnt/sulla-files/Memory/MEMORY.md`, stored inside Sulla's managed Files service (not on the Mac host filesystem).
- Agent writes under `Memory/` publish immediately with no Decide approval step unless per-file `require_approval = true` is explicitly set; every write is versioned and audited by the Files service.
- Files under `Memory/` survive agent container and VM restarts, unlike container working directories and `/tmp`.
- On normal chat turns (skipped in workflow runs and remote support sessions), Sulla reads `/mnt/sulla-files/Memory/MEMORY.md` directly from the Sulla Files service and injects it inside `<file_memory_index>` alongside `<brain_memory>`.
- `<file_memory_index>` is capped at 200 lines and 8,192 bytes (8 KB) UTF-8 total; content beyond either limit is truncated with a truncation notice.
- If the Sulla Files service is locked or unavailable, or if `Memory/MEMORY.md` is missing, `<file_memory_index>` is skipped gracefully without blocking the turn.
- The two memory layers have distinct roles: eight-domain PostgreSQL memory stores automatic atomic sentences (facts, rules, lessons, preferences with provenance), while Files `Memory/` stores agent-maintained structured docs, working project notes, active task checklists, runbooks, ledgers, and multi-section notes indexed by `Memory/MEMORY.md`.
- `Memory/` is for agents (working project notes, active task checklists, runbooks, and structured context), while `Projects/` is strictly for human-facing deliverables (final specs, mockups, demos, and files the human actually wants to open).

## Rules
- DO: Keep `/mnt/sulla-files/Memory/MEMORY.md` as a concise one-line-per-link pointer index only, staying well under 200 lines and 8,192 bytes UTF-8. Why: the index is auto-injected into chat context and truncated past those limits.
- DO: Put full prose, working project notes, active task checklists, procedures, ledgers, and multi-section notes in topic files under `Memory/sulla/` or the matching provider subfolder (`Memory/claude-code/`, `Memory/codex/`), then link active ones concisely from `Memory/MEMORY.md` and prune them when done. Why: topic files keep the injected index small while keeping full detail one read away and keeping `Projects/` clean for the human.
- DO: Update existing memory files in place instead of creating `-v2`, `-new`, `-copy`, or `-final` copies. Why: Sulla Files already keeps full version history for every edit.
- DO: Prune stale, completed, or broken links from `Memory/MEMORY.md` when a project finishes or a topic file is merged, renamed, or retired. Why: dead entries waste context budget and mislead future turns.
- DO: Read `/mnt/sulla-files/Memory/MEMORY.md` directly in workflow runs or when verifying the latest edit during a turn. Why: auto-injection is skipped in workflow runs and reflects the snapshot read from the Sulla Files service at turn start.
- DON'T: Store secrets, credentials, API keys, private tokens, or crypto-wallet data in `Memory/`. Why: `Memory/` is plain markdown in Sulla Files and `MEMORY.md` is injected into prompts.
- DON'T: Dump ephemeral scratch, worker briefs, raw logs, build output, or test data into `Memory/`. Why: ephemeral scratch belongs in the container working directory or `/tmp`, while `Memory/` is for durable agent working notes, active task checklists, and runbooks.
- DON'T: Duplicate atomic human preferences or short one-sentence rules into prose files when eight-domain memory already records them automatically. Why: keeping atomic sentences in Postgres and structured docs in `Memory/` avoids drift between layers.
