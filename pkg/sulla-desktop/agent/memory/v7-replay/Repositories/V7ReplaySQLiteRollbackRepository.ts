// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { V7ReplayCanonicalIdentity } from '../V7ReplayReconciliationPlanner';
import type {
  V7ReplayOwnedRow,
  V7ReplayReport,
  V7ReplayRollbackOutcome,
} from '../V7ReplaySink';
import type { V7ReplaySqliteDatabase } from './V7ReplaySqliteDatabase';

type SqlRow = Readonly<Record<string, unknown>>;

/** Version- and incarnation-guarded rollback over only one replay ownership ledger. */
export class V7ReplaySQLiteRollbackRepository {
  constructor(
    private readonly database: V7ReplaySqliteDatabase,
    private readonly sourceSha256: string
  ) {}

  async replayOwnedRows(replayId: string): Promise<readonly V7ReplayOwnedRow[]> {
    this.assertRun(replayId);
    const rows = this.database.prepare([
      'SELECT identity_json, value_sha256, incarnation_id, generation, row_version, was_eligible',
      'FROM replay_ownership WHERE replay_id = ? ORDER BY identity_key',
    ].join(' ')).all(replayId) as readonly SqlRow[];
    return Object.freeze(rows.map((row) => {
      if (Number(row.was_eligible) !== 1) throw new Error('Replay ownership ledger is invalid');
      return Object.freeze({
        identity: this.parseJson<V7ReplayCanonicalIdentity>(row.identity_json),
        valueSha256: this.stringValue(row.value_sha256),
        incarnationId: this.stringValue(row.incarnation_id),
        generation: Number(row.generation),
        rowVersion: Number(row.row_version),
        wasEligible: true as const,
      });
    }));
  }

  async rollbackOwnedRow(replayId: string, row: V7ReplayOwnedRow): Promise<V7ReplayRollbackOutcome> {
    const run = this.assertRun(replayId);
    const owned = this.database.prepare([
      'SELECT value_sha256, incarnation_id, generation, row_version, was_eligible',
      'FROM replay_ownership WHERE replay_id = ? AND identity_key = ?',
    ].join(' ')).get(replayId, row.identity.key) as SqlRow | undefined;
    if (!owned ||
        this.stringValue(owned.incarnation_id) !== row.incarnationId ||
        Number(owned.generation) !== row.generation ||
        Number(owned.row_version) !== row.rowVersion ||
        this.stringValue(owned.value_sha256) !== row.valueSha256 ||
        Number(owned.was_eligible) !== 1 ||
        Number(run.generation) !== row.generation) {
      return 'changed_or_writer_owned';
    }

    const target = this.database.prepare([
      'SELECT incarnation_id, value_sha256, generation, row_version, eligible, owner_kind, owner_run_id, owner_generation',
      'FROM replay_target_rows WHERE identity_key = ?',
    ].join(' ')).get(row.identity.key) as SqlRow | undefined;
    if (!target) {
      this.setOutcome(replayId, row.identity.key, 'already_absent');
      return 'already_absent';
    }
    const stillOwned = this.stringValue(target.incarnation_id) === row.incarnationId &&
      this.stringValue(target.value_sha256) === row.valueSha256 &&
      Number(target.generation) === row.generation &&
      Number(target.row_version) === row.rowVersion &&
      Number(target.eligible) === 1 &&
      target.owner_kind === 'replay' &&
      target.owner_run_id === replayId &&
      Number(target.owner_generation) === row.generation;
    if (!stillOwned) {
      this.setOutcome(replayId, row.identity.key, 'changed_or_writer_owned');
      return 'changed_or_writer_owned';
    }

    const result = this.database.prepare([
      'UPDATE replay_target_rows SET eligible = 0, row_version = row_version + 1',
      'WHERE identity_key = ? AND incarnation_id = ? AND generation = ? AND row_version = ?',
      'AND value_sha256 = ? AND eligible = 1 AND owner_kind = \'replay\' AND owner_run_id = ? AND owner_generation = ?',
    ].join(' ')).run(
      row.identity.key,
      row.incarnationId,
      row.generation,
      row.rowVersion,
      row.valueSha256,
      replayId,
      row.generation
    );
    const outcome = result.changes === 1 ? 'made_ineligible' : 'changed_or_writer_owned';
    this.setOutcome(replayId, row.identity.key, outcome);
    return outcome;
  }

  async completeRollback(replayId: string, report: V7ReplayReport): Promise<void> {
    this.assertRun(replayId);
    if (report.replayId !== replayId || report.sourceSha256 !== this.sourceSha256 ||
        report.state !== 'rolled_back' || !report.rollback) {
      throw new Error('Replay rollback receipt does not match its transaction');
    }
    const counts = this.database.prepare([
      'SELECT',
      '(SELECT COUNT(*) FROM replay_ownership WHERE replay_id = ? AND rollback_outcome = \'made_ineligible\') AS ineligible_count,',
      '(SELECT COUNT(*) FROM replay_ownership WHERE replay_id = ? AND rollback_outcome = \'changed_or_writer_owned\') AS preserved_count,',
      '(SELECT COUNT(*) FROM replay_ownership WHERE replay_id = ? AND rollback_outcome = \'already_absent\') AS absent_count',
    ].join(' ')).get(replayId, replayId, replayId) as SqlRow | undefined;
    if (Number(counts?.ineligible_count) !== report.rollback.rowsMadeIneligible ||
        Number(counts?.preserved_count) !== report.rollback.rowsPreservedAsChangedOrWriterOwned ||
        Number(counts?.absent_count) !== report.rollback.rowsAlreadyAbsent) {
      throw new Error('Replay rollback receipt does not match the ownership ledger');
    }
    const result = this.database.prepare(
      'UPDATE replay_runs SET state = ?, report_json = ? WHERE replay_id = ? AND state = ?'
    ).run('rolled_back', this.json(report), replayId, 'completed');
    if (result.changes !== 1) throw new Error('Replay rollback state changed unexpectedly');
  }

  private assertRun(replayId: string): SqlRow {
    const row = this.database.prepare(
      'SELECT replay_id, source_sha256, generation, state FROM replay_runs WHERE replay_id = ?'
    ).get(replayId) as SqlRow | undefined;
    if (!row || row.source_sha256 !== this.sourceSha256) throw new Error('Replay run is outside this source transaction');
    return row;
  }

  private setOutcome(replayId: string, identityKey: string, outcome: V7ReplayRollbackOutcome): void {
    const result = this.database.prepare(
      'UPDATE replay_ownership SET rollback_outcome = ? WHERE replay_id = ? AND identity_key = ?'
    ).run(outcome, replayId, identityKey);
    if (result.changes !== 1) throw new Error('Replay ownership ledger changed during rollback');
  }

  private stringValue(value: unknown): string {
    if (typeof value !== 'string') throw new Error('Replay journal contains an invalid text value');
    return value;
  }

  private json(value: unknown): string {
    const result = JSON.stringify(value);
    if (result === undefined) throw new Error('Replay journal value is not serializable');
    return result;
  }

  private parseJson<T>(value: unknown): T {
    if (typeof value !== 'string') throw new Error('Replay journal JSON is unavailable');
    try {
      return JSON.parse(value) as T;
    } catch {
      throw new Error('Replay journal JSON is invalid');
    }
  }
}
