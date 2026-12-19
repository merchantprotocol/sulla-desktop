---
slug: sulla-save-work-in-files
label: Save finished work in Sulla Files
trigger_when: When you need to save a finished deliverable, plan, decision, reference document, or project file in the human's File Manager.
trigger_actions: [save a deliverable, create a document, update a file, restore a version, share a file]
trigger_phrases: [save this, put it in Files, File Manager, deliverable, finished document, restore the file, share link]
scope: [sulla-files]
---

**When:** Save finished work the human actually wants to open—final deliverables, mockups, demos, specs, decisions, and reference documents—in Sulla Files (`Projects/<slug>/` or the right human folder). Keep agent-internal working project notes, active task checklists, progress logs, and runbooks in their designated `/mnt/sulla-files/Memory/` folder (see `sulla-manage-file-memories`), never in `Projects/`. Ephemeral scratch, raw logs, worker briefs, test data, and build output stay out of Files entirely.

**Do:**
1. Search for an existing file and destination before creating anything:
   `sulla files/search '{"query":"<topic>"}'`
   `sulla files/where '{"what":"<deliverable>","kind":"<document-kind>"}'`
2. Inspect the suggested folder. `files/list` accepts a Files-relative or `/mnt/sulla-files/...` `path` without requiring `collection_id` (pass `collection_id` only when targeting a specific non-default collection):
   `sulla files/list '{"path":"<folder>"}'`
   Also read `/mnt/sulla-files/<folder>/_folder-metadata.yaml` if it exists. Follow its description and naming hint.
3. Update the canonical existing file in place when one exists. Do not create `-v2`, `-new`, `-copy`, or `-final` names. If no described folder fits, create one with `sulla files/create_folder '{"collection_id":"<collection-id>","path":"<folder>","description":"<real purpose>"}'`; do not create a folder for one file.
4. Write finished human-facing deliverables to `/mnt/sulla-files/<folder>/<name>` through the managed mount (for durable agent working project notes, active task checklists, and agent docs, write inside `/mnt/sulla-files/Memory/` instead of `Projects/` or other human folders). Keep ephemeral scratch, intermediate drafts, worker briefs, logs, test data, and build output in your own container's working directory or `/tmp`, and remove your own leftovers there.
5. Read the saved path back and check that it is the intended file, in the intended folder, with no duplicate or scratch companion. Delete or move a human-owned file only when the task explicitly requests it; back up first.
6. Understand publication state and version history:
   - Agent writes in the home collection—including `Memory/%`, `Projects/%`, and normal home files—publish immediately with no Decide approval step.
   - New versions become `draft` only when per-file `require_approval = true` is set or when an agent writes under `Use Cases/%` (outside logs).
   - Inspect versions with `sulla files/history '{"path":"<folder>/<name>"}'` or `sulla files/versions '{"file_id":"<file-id>"}'`.
   - To roll back to an older version as a new current version, pass BOTH `version_id` and `expected_version_id` (the current version id):
     `sulla files/restore '{"path":"<folder>/<name>","version_id":"<older-version-id>","expected_version_id":"<current-version-id>"}'`
7. For a `draft` under `Use Cases/%` or a file with `require_approval = true`, request publication through Decide:
   `sulla files/request_publish '{"file_id":"<file-id>","version_id":"<version-id>","reason":"Finished deliverable"}'`
   The human (or an agent acting on a human request) settles the request in Decide. Do not treat a draft Use Case as runtime-active.
8. Choose the right sharing tool after checking the file contains no secrets or private data:
   - **Private in-chat delivery (default):** `sulla files/share_in_chat '{"path":"<folder>/<name>"}'` returns a `chatLink` file card for Desktop and an authenticated owner/org-scoped `mobileUrl` (not public).
   - **Open in Desktop viewer:** `sulla files/open '{"path":"<folder>/<name>","placement":"pane"}'` (or `inline` / `tab`).
   - **Public share URL (only when explicitly requested):** `sulla files/link '{"path":"<folder>/<name>","access_mode":"view"}'`. Revoke public links with `sulla files/revoke_link '{"id":"<link-id>"}'` (get `id` from `sulla files/shared '{}'`) when done and verify removal.

**Check:** The file is readable at its canonical path, the folder is described, its publication state matches policy, and all agent scratch is outside Files and cleaned up. For a Use Case or `require_approval` file, publication is approved in Decide before claiming it is active.

**Don't:**
- Don't dump agent-internal `TASKS.md`, stale `PROJECT.md` wrappers, `PROGRESS.md`, `ACCEPTANCE` checklists, or agent bookkeeping into `Projects/` — keep agent working notes and task checklists under `Memory/`.
- Don't save ephemeral scratch, drafts of drafts, worker briefs, raw logs, build output, or test data anywhere in Files; put durable agent working notes and runbooks only under `Memory/`.
- Don't use public `files/link` when private `files/share_in_chat` is what the user wants.
- Don't invent a Files write tool or write directly to Postgres; the managed mount and Files service own versioning and audit.
- Don't delete, move, rename, publish a draft, or publicly share human Files without the required human action.
- Don't bypass a lock, retention rule, protected path, or Decide publication request.
