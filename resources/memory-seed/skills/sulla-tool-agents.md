---
slug: sulla-tool-agents
label: Use the Sulla agents tools
trigger_when: When you need to choose a specialist, delegate bounded work, monitor it, or return a child result.
trigger_actions: [agents, Sulla agents tool, tool call]
trigger_phrases: [agent directory, delegate work, spawn a worker, check agent job, stop a job]
scope: [tool-agents]
---

**When:** Use `exec` to dispatch an exact `sulla agents/<tool>` command. Discover current tools with `sulla meta/browse_tools '{"category":"agents"}'` before an unfamiliar call.

**Tools:**

<!-- tools:generated:start -->
- `sulla agents/directory '{}'`: Directory of every callable custom agent (from agent_definitions) as compact cards: when to call it, when not to, what to send, what it returns, cost tier, and which agents it can call. Use it to pick the right specialist before spawn_agent. Search with query, fetch one card with slug, or omit both to list all enabled agents. Required: none. Optional: query, slug, includeInactive, limit.
- `sulla agents/answer_decision '{"decisionId":"<decisionId>","action":"<action>"}'`: Answer or pass a worker question, or approve/deny a worker approval. Any ancestor of the asker can act; identity is bound to your verified tool session. Required: decisionId, action. Optional: answers, note.
- `sulla agents/check_agent_jobs '{}'`: Inspect delegated jobs with lineage. A jobId returns global full detail; scope mine (default) lists only descendants of this chat, while all returns the fleet. Required: none. Optional: jobId, limit, includeFinished, scope, view.
- `sulla agents/close_agent_conversation '{"conversationId":"<conversationId>"}'`: Close a sub-agent conversation and free its resources (drops the sub-agent's graph + state). Do this when you're done talking to a sub-agent. Required: conversationId. Optional: none.
- `sulla agents/link_result '{"jobId":"<jobId>","taskIndex":1}'`: Link an existing follow-up task to the original result or real decision IDs so its card updates live. Both tasks must be direct children of your manager conversation. This records display metadata only; never answers, retries, completes or wakes work. Required: jobId, taskIndex. Optional: followUpOf, decisionIds.
- `sulla agents/list_agents '{}'`: List the live named agents you can message (heartbeat, mobile-relay, other frontends) with their channel, status, and uptime — the roster from turn context, queryable on demand. Message any with a <channel:CHANNEL>text</channel:CHANNEL> tag (fire-and-forget; the reply arrives on a later turn). Use spawn_agent for bounded delegated work. Required: none. Optional: none.
- `sulla agents/promote_to_tab '{"jobId":"<jobId>"}'`: Open a running hidden task in a visible chat tab. The tab binds to the task's existing thread, so nothing restarts and its history shows. Only the job's ancestors or the human may promote it. Returns the tab handle (tabId) and sets promotedToTab on the task. Required: jobId. Optional: taskIndex.
- `sulla agents/read_agent_conversation '{}'`: Read the transcript of an open sub-agent conversation, or list all open conversations when called without a conversationId. Required: none. Optional: conversationId.
- `sulla agents/read_transcript '{}'`: Read stored transcript rows for any worker by job/task or thread, whether it is running, stopped, or finished. This tool adds no ownership/status gate or read-time redaction. Pages are ordered by transcript row id and include decoded stored lines. Required: none. Optional: jobId, taskIndex, threadId, afterId, limit.
- `sulla agents/report_progress '{"summary":"<summary>"}'`: Record a milestone check-in for your current delegated task (hidden worker or agent tab). Call it at meaningful milestones and at least every ~5 minutes; your parent sees it in its subagent directory. Required: summary. Optional: step, filesTouched, blockers, percent, reviewUpdates.
- `sulla agents/return_result '{}'`: Finish your delegated task by returning its contract to the agent that launched you (hidden worker or agent tab). The result is checked against the contract in your brief; a mismatch is refused so you can fix it. Default contract: {status: completed|blocked|failed, summary, output}. A tab closes only when you call this. Required: none. Optional: status, summary, output, result, jobId, reviewUpdates.
- `sulla agents/send_agent_message '{"conversationId":"<conversationId>","message":"<message>"}'`: DEPRECATED conversation compatibility surface. For a running spawn_agent job, use send_job_message with its jobId instead. Required: conversationId, message. Optional: none.
- `sulla agents/send_job_message '{"jobId":"<jobId>","message":"<message>"}'`: Send new direction to one or all running tasks in a delegated job, hidden or tab. Hidden workers get it live when possible, otherwise at their next model-call boundary; a tab child gets it in its chat (steers a live turn or starts one). Required: jobId, message. Optional: taskIndex, reviewItems, closeReviewItems.
- `sulla agents/start_agent_conversation '{"prompt":"<prompt>"}'`: DEPRECATED compatibility wrapper over spawn_agent. Launches one async job and returns jobId plus a conversationId alias. Results wake the parent graph; use check_agent_jobs only as fallback/history. Multi-turn follow-ups are not supported. Required: prompt. Optional: agentId, label.
- `sulla agents/stop_agent_job '{"jobId":"<jobId>"}'`: Stop one task or a whole delegated job. Pass taskIndex to target one task; omit it to stop every running task in the job. mode "hard" aborts cooperatively after the current LLM/tool call, while mode "wrap_up" first asks the target for a partial contract and hard-stops it after the grace period. Use for misfired, duplicate, stalled, or obsolete work; check_agent_jobs confirms settlement as 'stopped'. Required: jobId. Optional: taskIndex, mode, gracePeriodSeconds, reason.
- `sulla agents/wait '{"seconds":1,"reason":"<reason>"}'`: Park this delegated worker durably for any finite positive number of seconds or until its manager sends a message, whichever happens first. A concise plain-English reason is required and shown in the live status countdown. End your turn immediately after it succeeds. Required: seconds, reason. Optional: none.
<!-- tools:generated:end -->
**Do:**
1. `sulla agents/directory '{"query":"<work description>"}'` to choose a specialist.
2. `sulla meta/spawn_agent '{"tasks":[{"prompt":"<self-contained task>","label":"<label>","returnContract":{"name":"result"}}],"async":true}'` to delegate.
3. `sulla agents/check_agent_jobs '{"jobId":"<jobId>"}'` to inspect progress and blockers.
4. `sulla agents/send_job_message '{"jobId":"<jobId>","message":"<new direction>"}'` to steer a running task.
5. `sulla agents/return_result '{"status":"completed","summary":"<summary>","output":"<deliverable>"}'` to close a delegated task.

**Don't:**
- Don't delegate without a concrete prompt, acceptance checks, and return contract.
- Don't stop a job until you have checked its result; stopping is a kill switch.
