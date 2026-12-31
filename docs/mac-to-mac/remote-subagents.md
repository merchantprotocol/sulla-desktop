# Mac to Mac · Epic B · Sub-agents on a paired Mac

Status: in progress. Owner: Coding Manager (Epic B).

Goal: `meta/spawn_agent` accepts a target device (paired Mac by id or name). The job runs on that Mac under its own vault and keys, is mirrored in this Mac's job registry and sub-agent rail with a device tag, and `check_agent_jobs`, `send_job_message`, `stop_agent_job` (incl. wrap_up), check-ins and return contracts work across devices. A remote result wakes the local parent exactly like a local child's.

Transport: Epic A's Mac-to-Mac link (see `MAC-TO-MAC-LINK-CONTRACT.md`, Epic A branch `epic/mac-to-mac-chat`). This epic owns only the job/agent layer.

Design details are filled in by the research stories and kept here as the source of truth.
