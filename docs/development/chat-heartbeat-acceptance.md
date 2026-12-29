# Validate the per-chat heartbeat on Desktop

This is separate from the global Heartbeat, device heartbeat, and `agents/wait`.
Use a disposable Desktop test profile and synthetic messages, not a live user's
running app or tasks. Only restart the disposable profile when testing recovery.

## Remote evidence and test build

- Check the repair PR's exact head and the **agent-tests** PR run: typecheck
  and the per-PR suite (including the authority, tool, repository, and mounted
  composer/IPC regressions). The runtime suite is remote; do not install or
  run it in the shared VM checkout.
- The package pipeline is not a pre-merge PR build. After integration into
  main, dispatch [Package](https://github.com/merchantprotocol/sulla-desktop/actions/workflows/package.yaml)
  with `publish_channel=artifacts-only` on main. Verify that run's head
  includes the repair. Open its Actions run → **Artifacts** →
  `Sulla Desktop-mac.arm64.zip` (Apple Silicon) or `Sulla Desktop-mac.x64.zip`
  (Intel). The signed ZIP comes from `dist/Sulla-Desktop*.zip`.
  Install it separately in the test environment; do not publish a release.

## Desktop acceptance

1. Open test chats A and B, and open A in a second window. Keep A's composer
   heartbeat visible in both windows. Ask A's agent to call
   `sulla chat/set_heartbeat '{"intervalMinutes":10,"message":"Heartbeat QA","contract":{"done":"Heartbeat QA finished","maxMinutes":60}}'`.
   It must report 10, not 20, with that contract and an expiry about 60
   minutes out. Without `contract` the call must be rejected with an error
   that shows the exact enable shape; `"maxMinutes":1500` must be rejected
   naming the 24 h ceiling. Both A controls should show ON within two
   seconds without a reload, and B must stay OFF. During the tool's own
   turn, paused and `nextAt: null` are expected; after completion the
   countdown is ten idle minutes. Record timestamps and screenshots.
2. Turn A OFF in one window. The other window must update. Ask A to run
   `sulla chat/set_heartbeat '{}'`: it must report OFF, actor `human` and
   no next time. Wait longer than one full interval and confirm no heartbeat
   arrives. Re-enable from the agent and verify actor `agent`, a new changed
   time, and one countdown. Repeat a same-interval ON and confirm the
   original deadline and idle schedule do not extend just from that write.
3. Edit quickly from both sides, close one A window and reopen it. Only the
   latest committed version should display; detach and reopen must not reset
   a surviving countdown. Switch A's first view to B while a response is
   pending; an earlier A status/beat must not reach B's composer/transcript.
4. Start a turn that outlasts a short heartbeat interval. There must be no
   heartbeat while the graph is busy and no catch-up immediately afterward.
   The next wake should follow one full idle interval. For a delegated
   parked task, verify the five-minute minimum and no heartbeat wakes while
   a child is still running.
5. Record `nextAt` after the graph is idle. Restart the *disposable* app mid-
   interval; verify the same deadline and `nextAt`, then one wake. Restart
   after OFF; verify it stays OFF. Repeat across a missed tick or temporary
   provider disconnection: do not replay missed ticks or admit a backlog.
   Restore the provider and verify normal cadence resumes while ON.
6. Leave A ON through its contract's `maxMinutes` (automated regression
   uses fake time; desktop acceptance uses a short real window). Even with a
   busy turn, both windows must switch OFF promptly and `read_heartbeat` must
   report OFF with `stopReason: "expired"`. Exactly one final notice must
   arrive naming the contract that was not confirmed met. A wake already
   dispatched may finish; no new wake should dispatch after OFF. Verify
   system attribution once the expiry is committed.
7. Contract endings. Each must turn the heartbeat OFF and record the
   matching `stopReason` in `read_heartbeat`:
   `sulla chat/set_heartbeat '{"contractMet":"QA evidence"}'` → `contract_met`;
   `sulla chat/set_heartbeat '{"intervalMinutes":0,"reason":"QA"}'` → `turned_off`;
   a heartbeat with `"watchJobId"` set to a running job, then stop that job →
   `watched_job_resolved`; a hidden worker that sets one and then returns,
   fails, or is stopped → `owner_job_ended`; archive or delete the chat →
   `chat_closed`; Live Agents Turn off → `turned_off_live_agents`.
8. Restore. With a contract-less ON row in `chat_heartbeats` (from an older
   build), restart: it must stay ON with the legacy contract and expire no
   later than six hours after the restart; restarting again must not push
   that expiry out. A row whose owner job is already terminal must come up
   OFF with `owner_job_ended`.

## Migration and rollback

Migration 0177 adds `chat_heartbeats` without altering migration 0171. It
preserves OFF rows as tombstones and imports only an unambiguous, unexpired
0171 snapshot with a verified, still-open matching job task and original
six-hour window. Canonical rows always win; renderer caches cannot establish
freshness and aren't imported. Affected browser-only heartbeats require an
explicit new ON. Expiry broadcasts OFF and delivers one final notice.

Contracts live inside the `chat_heartbeats.state` jsonb (`contract`,
`stopReason`, `stopNote`, `stoppedAt`), so they need no schema change. On
restore, an enabled row without a contract gets a legacy contract and an
expiry of now + 6 h (or its existing expiry if sooner); this runs once.

For rollback, revert the application commit in the normal release pipeline
and retain 0177 data; don't drop the table as part of an app rollback. An old
build cannot read its tombstones and may restore pre-upgrade 0171 records.
Plan any rollback while affected schedules are quiesced; block automatic
execution until stale pre-upgrade schedules have been reviewed. Don't copy
canonical rows back into browser storage or 0171. A forward re-upgrade can
still see the retained canonical OFF rows.
