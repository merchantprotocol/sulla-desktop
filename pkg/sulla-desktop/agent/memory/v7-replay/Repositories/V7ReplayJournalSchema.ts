// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { V7ReplaySqliteDatabase } from './V7ReplaySqliteDatabase';

/** Private on-disk schema owned only by the synthetic replay journal. */
export class V7ReplayJournalSchema {
  static readonly VERSION = 1;
  static readonly APPLICATION_ID = 1446466122;

  assertCompatible(database: V7ReplaySqliteDatabase): void {
    const versionRow = database.prepare('PRAGMA user_version').get() as { readonly user_version?: unknown } | undefined;
    const currentVersion = Number(versionRow?.user_version ?? 0);
    if (!Number.isSafeInteger(currentVersion) || currentVersion < 0 || currentVersion > V7ReplayJournalSchema.VERSION) {
      throw new Error('Replay journal schema version is not supported');
    }
    const applicationRow = database.prepare('PRAGMA application_id').get() as { readonly application_id?: unknown } | undefined;
    const applicationId = Number(applicationRow?.application_id ?? 0);
    if (currentVersion === 0 && applicationId === 0) {
      const existingTables = database.prepare(
        'SELECT COUNT(*) AS table_count FROM sqlite_master WHERE type = ? AND name NOT LIKE ?'
      ).get('table', 'sqlite_%') as { readonly table_count?: unknown } | undefined;
      if (Number(existingTables?.table_count ?? 0) !== 0) {
        throw new Error('Replay journal refused an unrecognized SQLite database');
      }
    } else if (applicationId !== V7ReplayJournalSchema.APPLICATION_ID) {
      throw new Error('Replay journal database identity is not recognized');
    }
  }

  ensure(database: V7ReplaySqliteDatabase): void {
    this.assertCompatible(database);
    const versionRow = database.prepare('PRAGMA user_version').get() as { readonly user_version?: unknown } | undefined;
    const currentVersion = Number(versionRow?.user_version ?? 0);
    const applicationRow = database.prepare('PRAGMA application_id').get() as { readonly application_id?: unknown } | undefined;
    if (currentVersion === 0 && Number(applicationRow?.application_id ?? 0) === 0) {
      database.pragma('application_id = 1446466122');
    }

    database.exec([
      'CREATE TABLE IF NOT EXISTS replay_artifacts (',
      '  source_sha256 TEXT PRIMARY KEY CHECK (length(source_sha256) = 64),',
      '  manifest_sha256 TEXT NOT NULL CHECK (length(manifest_sha256) = 64),',
      '  manifest_bytes BLOB NOT NULL,',
      '  source_bytes BLOB NOT NULL,',
      '  source_byte_length INTEGER NOT NULL CHECK (source_byte_length > 0),',
      '  export_version INTEGER NOT NULL CHECK (export_version = 7),',
      '  parser_version INTEGER NOT NULL CHECK (parser_version > 0),',
      '  profile TEXT NOT NULL CHECK (profile = \'synthetic\')',
      ');',
      'CREATE TABLE IF NOT EXISTS replay_runs (',
      '  replay_id TEXT PRIMARY KEY,',
      '  source_sha256 TEXT NOT NULL REFERENCES replay_artifacts(source_sha256),',
      '  generation INTEGER NOT NULL CHECK (generation > 0),',
      '  state TEXT NOT NULL CHECK (state IN (\'incomplete\', \'completed\', \'rolled_back\')),',
      '  metadata_json TEXT NOT NULL,',
      '  report_json TEXT,',
      '  UNIQUE (source_sha256, generation)',
      ');',
      'CREATE INDEX IF NOT EXISTS replay_runs_latest ON replay_runs(source_sha256, generation DESC);',
      'CREATE TABLE IF NOT EXISTS replay_source_rows (',
      '  replay_id TEXT NOT NULL REFERENCES replay_runs(replay_id),',
      '  relation TEXT NOT NULL CHECK (relation IN (\'subjects\', \'episodes\', \'items\', \'evidence\', \'overviews\', \'skills\', \'gaps\')),',
      '  source_ordinal INTEGER NOT NULL CHECK (source_ordinal >= 0),',
      '  raw_json TEXT NOT NULL,',
      '  raw_sha256 TEXT NOT NULL CHECK (length(raw_sha256) = 64),',
      '  value_json TEXT NOT NULL,',
      '  duplicate_identity_json TEXT,',
      '  gap_id_token TEXT,',
      '  parse_issue TEXT,',
      '  identity_json TEXT,',
      '  PRIMARY KEY (replay_id, relation, source_ordinal)',
      ');',
      'CREATE TABLE IF NOT EXISTS replay_source_dispositions (',
      '  replay_id TEXT NOT NULL REFERENCES replay_runs(replay_id),',
      '  relation TEXT NOT NULL,',
      '  source_ordinal INTEGER NOT NULL CHECK (source_ordinal >= 0),',
      '  disposition TEXT NOT NULL CHECK (disposition IN (\'planned\', \'identical_duplicate\', \'quarantined\', \'target_conflict\', \'dependency_quarantined\', \'inserted\', \'already_present\')),',
      '  reason_code TEXT,',
      '  retained_source_ordinal INTEGER,',
      '  identity_json TEXT,',
      '  PRIMARY KEY (replay_id, relation, source_ordinal),',
      '  FOREIGN KEY (replay_id, relation, source_ordinal) REFERENCES replay_source_rows(replay_id, relation, source_ordinal)',
      ');',
      'CREATE TABLE IF NOT EXISTS replay_quarantine_rows (',
      '  replay_id TEXT NOT NULL,',
      '  relation TEXT NOT NULL,',
      '  source_ordinal INTEGER NOT NULL,',
      '  reason_code TEXT NOT NULL,',
      '  identity_json TEXT,',
      '  PRIMARY KEY (replay_id, relation, source_ordinal),',
      '  FOREIGN KEY (replay_id, relation, source_ordinal) REFERENCES replay_source_rows(replay_id, relation, source_ordinal)',
      ');',
      'CREATE TABLE IF NOT EXISTS replay_gap_id_evidence (',
      '  replay_id TEXT NOT NULL,',
      '  relation TEXT NOT NULL CHECK (relation = \'gaps\'),',
      '  source_ordinal INTEGER NOT NULL CHECK (source_ordinal >= 0),',
      '  gap_id_token TEXT,',
      '  raw_json TEXT NOT NULL,',
      '  PRIMARY KEY (replay_id, source_ordinal),',
      '  FOREIGN KEY (replay_id, relation, source_ordinal) REFERENCES replay_source_rows(replay_id, relation, source_ordinal)',
      ');',
      'CREATE TABLE IF NOT EXISTS replay_lineage_edges (',
      '  replay_id TEXT NOT NULL,',
      '  source_relation TEXT NOT NULL,',
      '  source_ordinal INTEGER NOT NULL CHECK (source_ordinal >= 0),',
      '  edge_ordinal INTEGER NOT NULL CHECK (edge_ordinal >= 0),',
      '  source_identity_json TEXT,',
      '  source_field TEXT NOT NULL,',
      '  target_relation TEXT,',
      '  target_identity_key TEXT,',
      '  target_value_json TEXT NOT NULL,',
      '  edge_kind TEXT NOT NULL CHECK (edge_kind IN (\'foreign_key\', \'correction\', \'soft_reference\', \'opaque\')),',
      '  resolution TEXT NOT NULL CHECK (resolution IN (\'retained_unresolved\', \'ambiguous_source\')),',
      '  PRIMARY KEY (replay_id, source_relation, source_ordinal, edge_ordinal),',
      '  FOREIGN KEY (replay_id, source_relation, source_ordinal) REFERENCES replay_source_rows(replay_id, relation, source_ordinal)',
      ');',
      'CREATE TABLE IF NOT EXISTS replay_target_rows (',
      '  identity_key TEXT PRIMARY KEY,',
      '  identity_json TEXT NOT NULL,',
      '  payload_json TEXT NOT NULL,',
      '  value_sha256 TEXT NOT NULL CHECK (length(value_sha256) = 64),',
      '  incarnation_id TEXT NOT NULL UNIQUE,',
      '  generation INTEGER NOT NULL CHECK (generation > 0),',
      '  row_version INTEGER NOT NULL CHECK (row_version > 0),',
      '  eligible INTEGER NOT NULL CHECK (eligible IN (0, 1)),',
      '  owner_kind TEXT NOT NULL CHECK (owner_kind IN (\'replay\', \'writer\')),',
      '  owner_run_id TEXT REFERENCES replay_runs(replay_id),',
      '  owner_generation INTEGER,',
      '  CHECK ((owner_kind = \'replay\' AND owner_run_id IS NOT NULL AND owner_generation = generation) OR (owner_kind = \'writer\' AND owner_run_id IS NULL AND owner_generation IS NULL))',
      ');',
      'CREATE TABLE IF NOT EXISTS replay_ownership (',
      '  replay_id TEXT NOT NULL REFERENCES replay_runs(replay_id),',
      '  identity_key TEXT NOT NULL,',
      '  identity_json TEXT NOT NULL,',
      '  incarnation_id TEXT NOT NULL,',
      '  generation INTEGER NOT NULL CHECK (generation > 0),',
      '  row_version INTEGER NOT NULL CHECK (row_version > 0),',
      '  value_sha256 TEXT NOT NULL CHECK (length(value_sha256) = 64),',
      '  was_eligible INTEGER NOT NULL CHECK (was_eligible = 1),',
      '  rollback_outcome TEXT CHECK (rollback_outcome IN (\'made_ineligible\', \'already_absent\', \'changed_or_writer_owned\')),',
      '  PRIMARY KEY (replay_id, identity_key)',
      ');',
    ].join('\n'));

    if (currentVersion === 0) database.pragma('user_version = 1');
  }
}
