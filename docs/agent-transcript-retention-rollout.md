# Agent transcript retention: rollout check

The intended policy is seven days by event time, using ingest time only for
events without a valid event timestamp. The transcript table has no aggregate
byte budget. Actual pressure on the Postgres volume can trigger a shorter
emergency window with explicit warnings.

1. Record the pre-merge revision. Activate this code through the normal Desktop
   update/restart; migration startup adds the effective-event-time index.
2. Confirm new jobs receive transcript rows and that the oldest effective event
   timestamp moves into the retention window. Check counts and timestamps only;
   never select or export raw transcript payloads.
3. Check the catch-up cohort separately. Recorded log paths are not proof the
   file survives. Only report a job as restored after its rows appear.
4. To undo the software change, revert the merge and restart Desktop on that
   revision. Replay surviving source logs after choosing a retention policy
   that will keep the recovered rows. A revert does not restore deleted rows.
