---
slug: sulla-keep-a-playbook
label: Keep a live Playbook for a multi-step goal
trigger_when: When work has multiple chunks, background jobs, decisions, blockers, or milestones and the human needs one live sidebar plan to follow.
trigger_actions: [create a playbook, update the plan, track multi-step work, show progress in sidebar]
trigger_phrases: [make a plan, keep me updated, track the work, playbook, multi-step goal, sidebar plan]
scope: [sulla-chat, sulla-heartbeat]
---

**When:** Every multi-step goal gets one living Playbook before execution starts. A quick answer or single reversible action stays in chat.

**Do:**
1. Outline every chunk from start to finish before writing details. Give each chunk an honest status color: `good` (`var(--success)`) done, `info` (`var(--info)`) moving, `warn` (`var(--warning)`) blocked or needs the human, `crit` (`var(--danger)`) failed, and `neutral` (`var(--text-dim)`) not started.
2. Keep your working spec JSON in your own working directory or `/tmp` (for example `scratch/<goal-slug>/playbook.json`), or in Sulla Files (for example `Memory/sulla/<goal-slug>/playbook.json` when using `specFile`). Check block types and spec fields with `sulla skills/skill_get '{"slug":"chat-dashboard-components"}'` — do not materialize or copy the kit, and never run `npm install`.
3. Read the real clock before each log timestamp: `date '+%Y-%m-%d %H:%M %Z'`. Never estimate a time.
4. Publish the Playbook with the built-in command, passing the JSON payload on stdin:
   ```
   sulla chat/publish_playbook - <<'JSON'
   {"name":"Playbook · <goal title>","project":"<project-slug>","spec":{ ...playbook spec object... },"status":"working","focus":true}
   JSON
   ```
   Optionally pass `"specFile":"Memory/sulla/<goal-slug>/playbook.json"` instead of `"spec"`. `sulla chat/publish_playbook` renders in the app theme, sanitizer-verifies the output, writes or overwrites `Projects/<project-slug>/Playbook · <goal title>.html` in place (Files keeps versions), shows it in the chat pane (falling back to the sidebar `html` artifact), and returns `OK` plus where it landed (file path / artifact id). Reuse the same stable name `Playbook · <goal title>`; never create a second Playbook for the same goal.
5. Record each decision as “decision, because reason, undo path.” Keep a clear “Needs the human” section. Add clock-stamped log entries for starts, results, failures, recoveries, decisions, and completion.
6. After every move, check for human edits first (read the published Playbook file or run `sulla chat/artifact_read '{"idOrName":"Playbook · <goal title>"}'`), carry any human edits into your spec, add a Log line, and rerun `sulla chat/publish_playbook`.
7. Set `"focus":true` in `sulla chat/publish_playbook` (or call `sulla chat/artifact_focus '{"idOrName":"Playbook · <goal title>"}'`) when the human should look.
8. If `sulla chat/publish_playbook` fails, read its error and fix the spec. Never fall back to a Markdown artifact.
9. When every chunk is final, republish with `"status":"done"` and `"focus":true`, include the final clock-stamped log entry, and report the chat heartbeat's contract met (`sulla chat/set_heartbeat '{"contractMet":"Playbook final: <one-line outcome>"}'`).

**Don't:**
- Don't materialize or copy `chat-dashboard-components` or run `npm install` to publish a Playbook.
- Don't call `chat/artifact_create`, `artifact_update`, or `artifact_edit` directly for Playbooks, and don't paste a Markdown plan into an HTML artifact.
- Don't hardcode colors or use green as the primary accent.
- Don't report progress in chat that the Playbook does not yet show.
- Don't overwrite a human edit without carrying it into your spec first.
