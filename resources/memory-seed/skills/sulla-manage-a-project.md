---
slug: sulla-manage-a-project
label: Manage a project across Projects/ and Memory/
trigger_when: When work spans multiple sessions and needs human-facing deliverables in Projects/ plus durable agent-internal task checklists and working notes in Memory/.
trigger_actions: [find a project, create a project, update a task, record progress, close a task]
trigger_phrases: [project, PROJECT.md, TASKS.md, project status, task list, multi-session goal, make this your goal, don't stop until it's done, where are we, status of everything, add tasks, find the gaps, plan this out]
scope: [sulla-projects, sulla-files-memory]
---

**When:** Use a project structure only for a durable multi-session goal. Finish a one-off request in the conversation and do not create project clutter. Keep `Projects/<slug>/` strictly for human-facing deliverables and keep agent-internal working project notes, active task checklists, acceptance checklists, and progress logs under `Memory/`.

**Do:**
1. Search both surfaces first:
   - Human deliverables: `sulla files/search '{"folder":"Projects","query":"<goal or project name>"}'`
   - Agent working notes and checklists: check `<file_memory_index>` (or `/mnt/sulla-files/Memory/MEMORY.md`) and `sulla files/search '{"folder":"Memory","query":"<goal or project name>"}'`.
2. Put **only human-facing deliverables** inside `/mnt/sulla-files/Projects/<slug>/` — final specs, mockups, demos, reports, and files the human actually wants to open. Read `/mnt/sulla-files/Projects/<slug>/_folder-metadata.yaml` first; create a new `Projects/<slug>/` folder (with a real description right away) only when the goal produces human-facing deliverables and no existing folder fits.
3. Keep **agent-internal tracking** under `/mnt/sulla-files/Memory/` (for example `Memory/sulla/projects/<slug>/` or a topic file under `Memory/sulla/`): active task checklists, working project notes, acceptance checklists, and progress logs. Add a concise one-line pointer in `/mnt/sulla-files/Memory/MEMORY.md` while active (keeping `MEMORY.md` well under 200 lines and 8 KB UTF-8), and prune the pointer when the work finishes.
4. Keep task lines in your `Memory/` checklist in this form: `- [ ] task — status · priority · @owner`. Allowed status values are `backlog`, `todo`, `doing`, `review`, `blocked`, `done`, and `cancelled`; priority is `critical`, `high`, `medium`, or `low`.
5. Change only the task you own. Add a short outcome with evidence, links, and an undo path under that task in `Memory/`. Preserve file version history by editing in place.
6. Mark a completed task `- [x]` with status `done`; cancel rather than delete a task and record the reason. When a project wraps up, prune its active pointer from `Memory/MEMORY.md`.
7. Keep ephemeral scratch, raw logs, worker briefs, test data, and build output in your own container's working directory or `/tmp` (never in `Projects/` or `Memory/`) and clean them up before you finish.

**Check:** `Projects/<slug>/` contains only finished human-facing deliverables (zero `TASKS.md`, stale `PROJECT.md` wrappers, `PROGRESS.md`, `ACCEPTANCE.md`, worker briefs, or bookkeeping), active agent working notes and checklists live under `Memory/` with concise pointers in `Memory/MEMORY.md` (pruned once done), and no scratch files remain.

**Don't:**
- Don't dump agent-internal `TASKS.md`, stale `PROJECT.md` wrappers, `PROGRESS.md`, `ACCEPTANCE` checklists, worker briefs, or agent bookkeeping into `Projects/`.
- Don't use retired project database tools or change another worker's task status without explicit assignment.
- Don't delete tasks; mark them cancelled with a reason.
- Don't delete, move, or rename human-owned files in `Projects/` unless the task explicitly requests it; back up first and verify.
