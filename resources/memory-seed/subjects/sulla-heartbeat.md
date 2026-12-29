---
slug: sulla-heartbeat
kind: system
name: Heartbeat
parent: sulla
aliases: [heartbeat, chat heartbeat, autonomous agent, background agent, proactive work, heartbeatWindow]
---

## Overview
Sulla has two distinct heartbeat systems. A chat heartbeat belongs to one thread and lets its current agent wake itself while a multi-step goal is unfinished. The always-running Heartbeat agent is a separate autonomous agent on the `heartbeat` channel. It pursues the install's north star, runs reversible experiments, and keeps an idea lab between scheduled wakes. Neither heartbeat is a generic cron replacement.

## Facts
- Every chat heartbeat is a self-given contract: `sulla chat/set_heartbeat '{"intervalMinutes":5,"message":"...","contract":{"done":"<what must be true for it to end>","maxMinutes":120}}'` enables it. `contract.done` is required; `maxMinutes` defaults to 360 (6 h) and may not exceed 1440 (24 h); optional `watchJobId` ends it when that job finishes.
- `sulla chat/set_heartbeat '{"contractMet":"<evidence>"}'` reports the contract met; `{"intervalMinutes":0,"reason":"<why>"}` turns it off.
- A heartbeat always ends: contract met, turned off, watched job finished, owner job task ended, chat closed, or expiry (with one final notice). `read_heartbeat` shows the contract, time left, and the `stopReason`.
- Human-set heartbeats get the contract "Set by you in this chat" and a 6 h window. Live Agents lists every running heartbeat and can turn one off.
- A chat heartbeat can carry a custom `message`; omitting it preserves the current message or uses the default.
- A chat beat is delivered to the same thread and channel as a system-originated user message after a full idle interval.
- A running graph pauses the chat timer. When it stops, a new full interval starts and no held beat is delivered.
- The chat heartbeat tool also registers relay or background threads that have no open Desktop tab.
- The autonomous Heartbeat agent uses the `heartbeat` graph and channel, and follows the north star plus at most three measurable active goals.
- The autonomous agent records ideas, experiments, evidence, and verdicts in `Memory/sulla/heartbeat-idea-lab/` in Files (indexed concisely in `Memory/MEMORY.md` while active, keeping `Projects/` strictly for human-facing deliverables).
- Message the autonomous agent with a channel message such as `<channel:heartbeat>Evidence and requested outcome.</channel:heartbeat>`.

## Rules
- DO: Enable the chat heartbeat in the same turn that background work begins. Why: it can recover a worker or job that later dies.
- PREFER: About 5 minutes while driving workers and about 30 minutes while waiting only on the human. Why: cadence should match the wait.
- DO: Make a real move on every wake and update the Playbook. Why: unchanged-status reports do not advance the goal.
- DO: Report `contractMet` (or turn it off) as soon as the contract is true. Why: a finished goal needs no more wakes.
- DON'T: Confuse a thread's chat heartbeat with the autonomous Heartbeat agent. Why: they have different owners, scopes, and schedulers.
- DON'T: Use either heartbeat for exact-time recurrence. Use a scheduled Sulla Workflow instead. Why: workflows are the scheduling system.
