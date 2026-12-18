---
slug: sulla-files
kind: system
name: Sulla Files
parent: sulla
aliases: [Files, file manager, /mnt/sulla-files, FUSE mount, documents, where to save, save this, save the report, save a file, finished document, deliverable]
---

## Overview
Sulla Files is the human's area: the human's own managed file system and File Manager. An agent working there is responsible for keeping it to the human's standards. `Projects/<slug>/` and other human folders are strictly for work the human would actually open—final deliverables, mockups, demos, specs, and reference material—never agent-internal task lists (`TASKS.md`), stale `PROJECT.md` wrappers, `PROGRESS.md`, `ACCEPTANCE` checklists, or bookkeeping. Durable agent-internal working project notes, active task checklists, runbooks, and structured context live in the designated `/mnt/sulla-files/Memory/` folder (see `sulla-files-memory`). Ephemeral scratch, raw logs, worker briefs, test data, and build output never belong in Files; keep those in your container working directory or `/tmp`.

The Files service exposes the managed surface at `/mnt/sulla-files` through an authenticated FUSE mount in the VM, workflow runners, and agent containers. Normal reads and writes on that mount are versioned and audited. New versions become `draft` only when per-file `require_approval = true` is set or when an agent writes under `Use Cases/%` (outside logs); all other agent writes in the home collection—including `Memory/%`, `Projects/%`, and normal home files—publish immediately with no Decide approval step. The File Manager and agent access share the same service-backed files, not a private copy.

## Facts
- The mount supports list, stat, read, create, truncate, positional write, flush, fsync, rename, mkdir, unlink, rmdir, and close; hard links, symlinks, xattrs, locks, mmap, cross-collection moves, and executable workloads fail closed.
- Collections appear as stable top-level directories under `/mnt/sulla-files`; host paths and source capabilities do not enter the VM or agent containers.
- Canonical paths are relative POSIX paths; `..`, backslashes, symlink traversal, raw host paths, and protected wallet or vault names are rejected.
- `FilesTool.resolvePath()` accepts both `/mnt/sulla-files/...` paths and Files-relative paths (for example `Memory/MEMORY.md`) across path-accepting `files/*` tools, and `files/list` accepts `path` without requiring `collection_id`.
- New versions become `draft` only when per-file `require_approval = true` or when an agent writes under `Use Cases/%` (outside logs); all other agent writes in the home collection—including `Memory/%` and `Projects/%`—publish immediately with no Decide approval step.
- A draft is visible to agents with access, while the human sees the published version plus a draft-pending state; only a published Use Case version is runtime-active.
- `/mnt/sulla-files/Memory/` (with `Memory/MEMORY.md`, `Memory/sulla/`, `Memory/claude-code/`, and `Memory/codex/`) is the designated, immediately published folder for durable agent memory files.
- Files keeps versions, records audit attribution, enforces locks and retention, and restores an older version as a new current version via `files/restore` (which requires both `version_id` and `expected_version_id`).
- `files/share_in_chat` returns a private owner/org-scoped chat card (`chatLink`) and authenticated mobile URL (`mobileUrl`), whereas `files/link` creates an intentionally public Sulla Cloud share URL (revoked with `files/revoke_link`).
- `_folder-metadata.yaml` is the File Manager's folder-description file; folder metadata is also served by the Files metadata API.
- The current folder map is live Files data: obtain it with `sulla files/where` or `sulla files/search` / `sulla files/list` instead of embedding it in a system prompt.
- Agents can save files up to 64 MiB through `/mnt/sulla-files`; larger writes fail with `EFBIG` and leave the mount serving other requests.

## Rules
- DO: Treat Files as the human's shared desk. Why: every file left there is part of the human's workspace and standards.
- DO: Save finished human-facing deliverables (final specs, mockups, demos, reports, reference material) in the right human folder such as `Projects/<slug>/`, and keep durable agent-internal working project notes, active task checklists, and agent docs strictly inside `/mnt/sulla-files/Memory/`.
- DO: Search with `sulla files/search '{"query":"<topic>"}'` and locate a destination with `sulla files/where '{"what":"<deliverable>"}'` before creating anything.
- DO: Read the destination folder's `_folder-metadata.yaml` before saving. Why: its description and naming hint tell you what belongs there.
- DO: Update an existing file in place. Why: Files already keeps versions, so duplicates hide the canonical document.
- DO: Describe a new folder immediately with `sulla files/create_folder` and a real purpose; do not make a folder for one file.
- DO: Keep `Projects/<slug>/` strictly for human-facing deliverables (final specs, mockups, demos, reports the human opens), and keep agent-internal working project notes, active task checklists, progress logs, and bookkeeping under `Memory/` (indexed concisely in `Memory/MEMORY.md` while active and pruned when done).
- DON'T: Dump agent-internal `TASKS.md`, stale `PROJECT.md` wrappers, `PROGRESS.md`, `ACCEPTANCE` checklists, worker briefs, or agent bookkeeping into `Projects/`. Why: `Projects/` is strictly for the human, and `Memory/` is for agents.
- DO: Keep Use Case artifacts under `Use Cases/<type>/<slug>/` as drafts, then request publication through `sulla files/request_publish` so the human can approve in Decide.
- DO: Keep ephemeral scratch, logs, briefs, test data, and build output in your own container's working directory or `/tmp`; keep only durable deliverables and `Memory/` docs in Files.
- DO: Open a finished deliverable for the human with `sulla files/open '{"path":"<path>"}'` (supports `placement` `inline`, `pane`, or `tab`). Why: it uses the same editor or viewer as a File Manager click.
- DO: Use `sulla files/history` and `sulla files/versions` to inspect history before restoring; pass both `version_id` and `expected_version_id` to `sulla files/restore`.
- DO: Use `sulla files/share_in_chat` for private owner/org-scoped sharing in chat, and `sulla files/link` only when an intentionally public share URL is requested (revoking it with `sulla files/revoke_link` when done).
- DON'T: Put ephemeral scratch, drafts of drafts, worker briefs, logs, build output, test data, or throwaway notes in Files (including inside `Memory/`). Why: Files is for durable human work and curated agent memory, not scratch storage.
- DON'T: Make `-v2`, `-new`, `-copy`, or `-final` names. Why: version history is already built in.
- DON'T: Delete, move, or rename the human's Files unless the task explicitly requests the change; back up first and verify. Why: those changes alter the human's workspace and may be irreversible.
- DON'T: Work around locks, retention, protected paths, or the publication gate. Why: the Files service is the authority for custody and lifecycle.
- DON'T: Write Files records directly in Postgres. Why: that bypasses versioning, locks, retention, and audit.
- LESSON: If a folder has no description, stop and add one through the supported Files path before placing a deliverable there. Why: undocumented folders become dumping grounds.
- LESSON: If you find duplicate files you created, identify the canonical one and consolidate only agent-created copies after verifying exact paths; preserve human-owned files and keep a restore path.
- LESSON: If `/mnt/sulla-files` reports `Transport endpoint is not connected`, stop writing through that mount and continue in a newly started agent container. Why: an existing container binds the FUSE root itself, so replacing the daemon's root mount cannot repair that container's detached mount namespace; its workspace remains durable for the replacement container.
