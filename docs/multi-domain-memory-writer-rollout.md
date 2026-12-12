# Multi-domain memory: writer and v7 retirement

This stage targets the dedicated memory integration branch only. It does not
change the active memory path, discard v7 data, or authorize a live migration.

## Compatibility boundary

The recall stage owns middleware and index invalidation. The writer must expose
the currently active revisions per authorized scope without requiring recall to
wait for extraction or migration. No scope should be inferred from a v7 row with
ambiguous provenance.

## Offline v7 source contract

The replay package starts from one immutable, already-read
`subject_memory.export_json()` file. It accepts export `version: 7`, records a
parser version and SHA-256 of the entire source, and keeps each row's original
JSON text alongside a frozen parsed value. Canonical identities are
table-specific primary keys: `subjects.slug`, `episodes.id`, `items.id`,
`evidence.(item_id, episode_id)`, `overviews.(subject, ts)`,
`skills.(slug, version_ts)`, and `gaps.id`. Identical duplicate IDs are planned
once and reported; conflicting source rows sharing an ID are quarantined
together. No row is normalized or written by this source/parser stage.

The current v7 `export_json()` does not include `sent` or `packs`; the replay
plan surfaces both omissions instead of representing them as empty migrated
tables. Gap primary keys must remain explicit so replay can preserve the source
IDs rather than using the legacy importer path that lets the database generate
new ones. Any future target adapter must preserve exact source row payloads,
evidence/correction links, and the gap IDs in one transaction.

## Rehearsal and release order

1. Capture a consistent, read-only v7 export in an isolated synthetic profile.
2. Replay twice, reconciling distinct imported records, source evidence,
   correction chains and ambiguous records with the original export.
3. Rehearse undo: remove migrated rows from eligibility without deleting the
   source history or losing independent writer observations made after replay.
4. Keep live v7 reads, writes and jobs unchanged until the recall quality gate
   and integrated verification both pass. Retirement and installation are
   coordinated separately; this document does not mark either complete.

The offline replay package is not a cutover switch. A later, separately reviewed
fence must cover the turn writer, Dreamer, edit/retire paths, and memory-pack
load/sync/uninstall paths. MemorySyncV1 is independent and must be inventoried
separately, including manual IPC entry points. None of those paths, their
callers, the live database, or runtime wiring is changed by this rehearsal.
Rollback must be scoped to rows introduced by one replay ledger and must leave
writer-origin rows untouched; it must never remove the immutable source file or
the v7 source history. Migration 0133's `down` drops the entire schema with
`CASCADE` and is explicitly not a replay or rollback procedure.
