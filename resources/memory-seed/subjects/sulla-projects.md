---
slug: sulla-projects
kind: system
name: Sulla Projects
parent: sulla
aliases: [Projects, Projects/, PROJECT.md, TASKS.md, project files, project deliverables, project tracking]
---

## Overview
`Projects/` in Sulla Files (`/mnt/sulla-files/Projects/<project-slug>/`) is strictly for the human: final deliverables, mockups, demos, specs, and files the human actually wants to open. Agent-internal working project notes, active task checklists, acceptance checklists, progress logs, and bookkeeping do not belong in `Projects/`; they belong in `/mnt/sulla-files/Memory/` (for example `Memory/sulla/` or agent subfolders), indexed with concise one-line pointers in `Memory/MEMORY.md` while active and pruned when done. Old `~/sulla/projects/<slug>/` content is historical specification content, not live state.

## Facts
- `/mnt/sulla-files/Projects/<project-slug>/` is strictly for human-facing deliverables such as final specs, mockups, demos, and reports the human actually opens.
- Agent-internal working project notes, active task checklists, acceptance checklists, and progress logs belong under `/mnt/sulla-files/Memory/` (for example `Memory/sulla/` or agent subfolders), indexed lightly from `Memory/MEMORY.md` while active and pruned once done.
- There is no project board; nothing in Files claims or runs tasks on its own, and the old project-tracking database service is retired.
- When tracking active tasks in `Memory/`, use `- [ ] task — status · priority · @owner` with status `backlog`, `todo`, `doing`, `review`, `blocked`, `done`, or `cancelled` and priority `critical`, `high`, `medium`, or `low`.

## Rules
- DO: Keep `Projects/<project-slug>/` strictly for human-facing deliverables, mockups, demos, specs, and files the human actually wants to open. Why: agent bookkeeping goes stale quickly and clutters the human's Projects folder.
- DO: Store agent-internal working project notes, active task checklists, acceptance checklists, and progress logs under `/mnt/sulla-files/Memory/`, indexed with concise one-line pointers in `Memory/MEMORY.md` while active and pruned when done (keeping `MEMORY.md` under 200 lines / 8 KB). Why: `Memory/` is the durable agent workspace that survives restarts without cluttering `Projects/`.
- DO: Search existing folders in `Projects/` and `Memory/` before creating a new one, and create a `Projects/<slug>/` folder only for durable multi-session work that produces human-facing deliverables.
- DO: Record verified outcomes, branch or artifact links, and undo paths in your agent working notes under `Memory/` and report them directly to your caller and human.
- DON'T: Dump agent-internal `TASKS.md`, stale `PROJECT.md` wrappers, `PROGRESS.md`, `ACCEPTANCE.md` checklists, worker briefs, or agent bookkeeping into `Projects/`. Why: `Projects/` is for the human, and `Memory/` is for agents.
- DON'T: Use retired project database tools or change another worker's active task status without explicit assignment.
