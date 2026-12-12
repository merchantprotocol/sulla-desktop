# Synthetic v7 replay journal

This package is an offline rehearsal boundary only. Nothing constructs the
runner during app startup, and it has no live database, export, writer, recall,
pack, or MemorySyncV1 adapter. Do not feed it a production export or private
fixture.

## Fixture contract

Construct V7ReplayFixtureReader with one explicit absolute fixture directory,
NodeV7ReplayReadonlyFileSystem, and the existing V7ReplaySourceParser. That
directory must contain v7-replay.fixture-manifest and one source file named by
the manifest. The manifest is UTF-8 text with exactly these seven unique
fields, one key=value per line:

    format=sulla-v7-replay-fixture-v1
    profile=synthetic
    manifestVersion=1
    exportVersion=7
    sourceFile=fixture.json
    sourceBytes=1234
    sourceSha256=<lowercase SHA-256 of the exact source bytes>

The source filename is a simple basename, not a path. The reader rejects
symlinks, non-regular files, changed descriptors, malformed manifests, BOMs,
invalid UTF-8, source-size mismatches, and source-digest mismatches. The
manifest is capped at 8 KiB and the source at 64 MiB. Reads are read-only and
bounded from the same file descriptor; source labels are opaque digest labels,
not paths.

## Isolated durable store

Construct BetterSqliteV7ReplayDatabaseFactory with the explicit absolute
journal path and the same explicit fixture-root path; the journal path must end
in .v7-replay-journal.sqlite, its parent directory must already exist and be
canonical, and the two directories must be disjoint. Put the journal in a
separate synthetic rehearsal directory, not beside or inside the source
fixture directory. Inject it into
V7ReplaySQLiteJournalRepository with V7ReplayJournalSchema,
V7ReplayLineageExtractor, and CryptoV7ReplayJournalIdFactory, then inject that
sink into V7OfflineReplayService and V7ReplaySyntheticRunner.

The repository owns a private versioned SQLite file, not a registered app
migration. Each service operation uses BEGIN IMMEDIATE, foreign-key checks,
WAL, and full synchronous commits. The source artifact, exact source bytes and
manifest, every raw row token, typed identity, lineage edge, gap-ID token,
quarantine decision, target row incarnation/version/hash/eligibility, ownership
ledger, and run receipt share the same transaction.

Rollback never deletes an archival or target row. It marks a row ineligible
only with a compare-and-set over canonical identity, replay owner, generation,
incarnation, row version, unchanged value hash, and current eligibility. A
changed, writer-owned, replaced, or already-ineligible row is preserved.
Replaying a rolled-back digest is refused; this package has no implicit
reactivation path.

## Independent synthetic verification gate

The independent test engineer should use only generated fixtures and an
isolated temporary journal. Replay twice, close and recreate all objects on the
same journal path, and verify the exact archived artifact, rows, lineages,
decisions, and completed receipt survive restart. Then roll back, restart, and
roll back again; verify the receipt is idempotent and replay of that digest
fails closed. Seed equal/conflicting preexisting writer-owned rows and mutate a
replay-owned row's owner/version before rollback; confirm none is overwritten
or made ineligible, while unchanged replay-owned rows are made ineligible
without deletion. Also verify malformed/ambiguous records remain archived and
quarantined, and opaque references are retained without inventing hard links.

No runtime activation, live export, import_json, migration rollback, app
database access, local test, or CI run is part of this checkpoint.
