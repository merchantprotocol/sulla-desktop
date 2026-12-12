# Multi-domain memory: writer and v7 retirement

This stage targets the dedicated memory integration branch only. It does not
change the active memory path, discard v7 data, or authorize a live migration.

## Compatibility boundary

The recall stage owns middleware and index invalidation. The writer must expose
the currently active revisions per authorized scope without requiring recall to
wait for extraction or migration. No scope should be inferred from a v7 row with
ambiguous provenance.

## Rehearsal and release order

1. Capture a consistent, read-only v7 export in an isolated synthetic profile.
2. Replay twice, reconciling distinct imported records, source evidence,
   correction chains and ambiguous records with the original export.
3. Rehearse undo: remove migrated rows from eligibility without deleting the
   source history or losing independent writer observations made after replay.
4. Keep live v7 reads, writes and jobs unchanged until the recall quality gate
   and integrated verification both pass. Retirement and installation are
   coordinated separately; this document does not mark either complete.
