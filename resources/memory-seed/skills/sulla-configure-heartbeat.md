---
slug: sulla-configure-heartbeat
label: Keep a chat awake with a contract-bound heartbeat
trigger_when: When you are starting background work, driving workers or jobs, waiting for a result, or need the current chat to wake itself and keep work moving until a stated goal is met.
trigger_actions: [turn on chat heartbeat, monitor background work, wake this chat, watch a job, report heartbeat contract met, turn off chat heartbeat]
trigger_phrases: [keep working in the background, check on the workers, wake this chat, chat heartbeat, set heartbeat, heartbeat contract, contract met]
scope: [sulla-heartbeat, sulla-chat]
---

**When:** Use the chat heartbeat for an unfinished goal that must survive an idle chat. It belongs to this chat (or delegated task) and is separate from the always-running Heartbeat agent. Every heartbeat is a self-given contract: you say what "done" means and how long it may run, and it always ends.

**Do:**
1. Turn it on in the same turn that background work starts, with a contract. `contract.done` is required; `maxMinutes` is optional (default 360 = 6 h, at most 1440 = 24 h):
   `sulla chat/set_heartbeat '{"intervalMinutes":5,"message":"Check every running worker and job. Recover or relaunch any that died, verify returned work, update the Playbook, make the next real move.","contract":{"done":"All 3 sub-PRs are merged into the epic and the epic CI is green","maxMinutes":180}}'`
2. Watching one delegated job? Add `watchJobId` (the jobId `spawn_agent` returned). When that job completes, fails or is stopped, the heartbeat turns off by itself. An unknown or already-finished job is rejected:
   `sulla chat/set_heartbeat '{"intervalMinutes":5,"message":"Check the worker and land its result.","contract":{"done":"Worker result reviewed and merged","maxMinutes":120,"watchJobId":"agent-job-123"}}'`
3. Match the interval to the wait: about 5 minutes while actively driving workers or jobs, about 30 minutes when only the human can supply the next input.
4. On every wake, inspect the real state and act. Each beat shows the contract, the time left (for example `4h 12m left, auto-off at Dec 28, 1:45 PM PST`), and the commands to report it met or turn it off.
5. When the contract is true, report it met with one line of evidence. This turns it off with `stopReason: contract_met`:
   `sulla chat/set_heartbeat '{"contractMet":"PR #4704 merged at 3:10 PM, CI green"}'`
6. To stop for any other reason, turn it off with a reason (`stopReason: turned_off`):
   `sulla chat/set_heartbeat '{"intervalMinutes":0,"reason":"Goal cancelled by the human"}'`
7. Need to change interval, message or contract while it is on? Call set_heartbeat again with the full enable shape. The window restarts at now + maxMinutes, but total life since it first turned on can never pass 24 h; the error says how much time is left.
8. Check status any time with `sulla chat/read_heartbeat '{}'`: contract, time left, and when off the `stopReason`.

**It also ends by itself:**
- `expired`: maxMinutes ran out. You get one final notice that names the contract that was not confirmed met. If the work is still open, set a new heartbeat with a contract.
- `owner_job_ended`: it was set from a delegated job task, and that task ended (returned, failed, stopped, or died).
- `watched_job_resolved`: the job in `watchJobId` finished.
- `chat_closed`: its chat was archived, deleted, or closed.
- `turned_off_live_agents`: the human switched it off in Live Agents.

**Human-set heartbeats:** A heartbeat the human sets in the composer gets the contract "Set by you in this chat" and a 6 h window. Leave it on unless the human asks you to change it.

**Always-running Heartbeat agent:** This is a different agent on the `heartbeat` channel. It wakes on its own scheduler to pursue its north star, run reversible experiments, and maintain its idea lab. Message it only when that autonomous lane needs evidence or a systemic concern: `<channel:heartbeat>Concise evidence and requested outcome.</channel:heartbeat>`. Use the chat heartbeat, not that agent, to supervise this chat's goal.

**Don't:**
- Don't enable a heartbeat without a real contract. "Keep working" is not a stop condition; name the observable end state.
- Don't ask for more than 24 h (`maxMinutes` above 1440 is rejected, not clamped).
- Don't leave it on after the contract is met. Report `contractMet` the moment it is true.
- Don't enable the global Heartbeat agent settings to keep one chat alive.
- Don't spend a wake saying "nothing changed." Change approach or make another real move.
