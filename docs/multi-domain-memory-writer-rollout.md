# Multi-domain memory: writer and v7 retirement

This stage targets the dedicated memory integration branch only. It does not
change the active memory path, discard v7 data, or authorize a live migration.
The replay staging branch is `work/multi-domain-c-replay`; any later epic PR
must target `epic/multi-domain-memory-restoration`, not `main`.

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

The parser rejects duplicate envelope keys and marks duplicate row-object keys
for quarantine. The planner quarantines malformed shapes, unsafe numeric IDs,
broken subject/evidence/correction links and cyclic subject/item chains; it
orders valid parents before foreign-key dependents. Gap ID tokens are retained
lexically, so an unsafe integer is quarantined without losing its source ID.
Before canonical hashing, row scanning also quarantines decimal, exponent,
non-finite-after-parse, and unsafe integer tokens so JavaScript number rounding
cannot merge distinct source values. JSON parse errors use a content-free message.

The current v7 `export_json()` does not include `sent` or `packs`; the replay
plan surfaces both omissions instead of representing them as empty migrated
tables. Gap primary keys must remain explicit so replay can preserve the source
IDs rather than using the legacy importer path that lets the database generate
new ones. Any future target adapter must preserve exact source row payloads,
evidence/correction links, and the gap IDs in one transaction.

The coordinator runs against an injected sink only. Its sink contract serializes
replays by source digest, inspects canonical target keys before writes, inserts
only absent rows, stores replay ownership with each insertion, and persists
every exact row token (including duplicates), quarantine and gap-ID evidence in
the same transaction. A mismatch at a target
key never overwrites the existing row; dependent source rows are quarantined.
If a concurrent write changes a preflight result, the sink must abort the whole
transaction so a retry can reconcile again. Rollback iterates only that run's
ownership ledger and makes an imported row ineligible only while its value hash
is unchanged; changed or writer-owned rows are preserved, including a
writer-origin touch that leaves the value hash unchanged. Replaying the same
source after rollback is rejected rather than silently reactivating rows; any
future reactivation path requires an explicit protocol.

This branch does not yet provide a concrete target adapter or the required
behavioral tests. Until both exist and pass against a synthetic rehearsal store,
the package remains an unconnected replay coordinator and cannot be used for
cutover.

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
