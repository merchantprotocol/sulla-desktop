// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';
import type {
  V7ReplayCanonicalIdentity,
  V7ReplayPlanRow,
  V7ReplayQuarantine,
} from '../V7ReplayReconciliationPlanner';
import type { V7ReplayRawRow } from '../V7ReplaySource';
import type {
  V7ReplayInsertOutcome,
  V7ReplayOwnedRow,
  V7ReplayReport,
  V7ReplayRollbackOutcome,
  V7ReplaySourceMetadata,
  V7ReplayStoredRun,
  V7ReplaySourceDecision,
  V7ReplayTransaction,
} from '../V7ReplaySink';
import type { V7ReplayLineageExtractor } from './V7ReplayLineageExtractor';
import type { V7ReplayJournalIdFactory } from './V7ReplaySQLiteJournalRepository';
import type { V7ReplaySQLiteRollbackRepository } from './V7ReplaySQLiteRollbackRepository';
import type { V7ReplaySqliteDatabase } from './V7ReplaySqliteDatabase';

type SqlRow = Readonly<Record<string, unknown>>;

export class V7ReplaySQLiteTransaction implements V7ReplayTransaction {
  constructor(
    private readonly database: V7ReplaySqliteDatabase,
    private readonly sourceSha256: string,
    private readonly lineageExtractor: V7ReplayLineageExtractor,
    private readonly idFactory: V7ReplayJournalIdFactory,
    private readonly rollbackRepository: V7ReplaySQLiteRollbackRepository
  ) {}

  async latestRun(sourceSha256: string): Promise<V7ReplayStoredRun | undefined> {
    this.assertDigest(sourceSha256);
    const row = this.database.prepare(
      'SELECT replay_id, state, report_json FROM replay_runs WHERE source_sha256 = ? ORDER BY generation DESC LIMIT 1'
    ).get(sourceSha256) as SqlRow | undefined;
    if (!row) return undefined;
    const state = this.stringValue(row.state);
    if (state !== 'completed' && state !== 'rolled_back' && state !== 'incomplete') {
      throw new Error('Replay journal contains an unsupported run state');
    }
    const report = row.report_json === null || row.report_json === undefined
      ? undefined
      : this.parseJson<V7ReplayReport>(row.report_json);
    return Object.freeze({
      replayId: this.stringValue(row.replay_id),
      state,
      ...(report ? { report } : {}),
    });
  }

  async createRun(metadata: V7ReplaySourceMetadata): Promise<string> {
    this.assertDigest(metadata.sourceSha256);
    const artifact = metadata.artifact;
    if (!artifact || artifact.profile !== 'synthetic' || artifact.manifestVersion !== 1) {
      throw new Error('Durable replay requires an explicit synthetic fixture manifest');
    }
    if (!/^[a-f0-9]{64}$/.test(artifact.manifestSha256) ||
        !/^[a-f0-9]{64}$/.test(metadata.sourceSha256) ||
        artifact.sourceByteLength !== Buffer.byteLength(artifact.sourceContents, 'utf8') ||
        this.sha256(artifact.sourceContents) !== metadata.sourceSha256 ||
        this.sha256(artifact.manifestContents) !== artifact.manifestSha256 ||
        metadata.sourceLabel !== 'synthetic-v7-replay:' + metadata.sourceSha256.slice(0, 16) ||
        metadata.exportVersion !== 7) {
      throw new Error('Synthetic replay artifact failed its durable source preflight');
    }

    const sourceBytes = Buffer.from(artifact.sourceContents, 'utf8');
    const manifestBytes = Buffer.from(artifact.manifestContents, 'utf8');
    this.database.prepare([
      'INSERT INTO replay_artifacts',
      '(source_sha256, manifest_sha256, manifest_bytes, source_bytes, source_byte_length, export_version, parser_version, profile)',
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      'ON CONFLICT(source_sha256) DO NOTHING',
    ].join(' ')).run(
      metadata.sourceSha256,
      artifact.manifestSha256,
      manifestBytes,
      sourceBytes,
      artifact.sourceByteLength,
      metadata.exportVersion,
      metadata.parserVersion,
      artifact.profile
    );
    this.assertArtifactMatches(metadata.sourceSha256, artifact.manifestSha256, manifestBytes, sourceBytes);

    const generationRow = this.database.prepare(
      'SELECT COALESCE(MAX(generation), 0) AS generation FROM replay_runs WHERE source_sha256 = ?'
    ).get(metadata.sourceSha256) as SqlRow | undefined;
    const generation = Number(generationRow?.generation ?? 0) + 1;
    if (!Number.isSafeInteger(generation) || generation <= 0) throw new Error('Replay generation is invalid');
    const replayId = this.idFactory.createRunId(metadata.sourceSha256, generation);
    if (!replayId || replayId.length > 200) throw new Error('Replay run identity is invalid');
    const durableMetadata: Omit<V7ReplaySourceMetadata, 'artifact'> = Object.freeze({
      sourceLabel: metadata.sourceLabel,
      sourceSha256: metadata.sourceSha256,
      exportVersion: metadata.exportVersion,
      parserVersion: metadata.parserVersion,
      sourceRows: metadata.sourceRows,
      plannedRows: metadata.plannedRows,
      quarantinedRows: metadata.quarantinedRows,
      omissions: metadata.omissions,
    });
    this.database.prepare(
      'INSERT INTO replay_runs (replay_id, source_sha256, generation, state, metadata_json, report_json) VALUES (?, ?, ?, ?, ?, NULL)'
    ).run(replayId, metadata.sourceSha256, generation, 'incomplete', this.json(durableMetadata));
    return replayId;
  }

  async inspectCanonicalRows(rows: readonly V7ReplayPlanRow[]): Promise<ReadonlyMap<string, string>> {
    const hashes = new Map<string, string>();
    const statement = this.database.prepare(
      'SELECT value_sha256, eligible FROM replay_target_rows WHERE identity_key = ?'
    );
    for (const row of rows) {
      const existing = statement.get(row.identity.key) as SqlRow | undefined;
      if (existing && Number(existing.eligible) === 1) {
        hashes.set(row.identity.key, this.stringValue(existing.value_sha256));
      }
    }
    return hashes;
  }

  async recordSourceRow(
    replayId: string,
    row: V7ReplayRawRow,
    identity?: V7ReplayCanonicalIdentity
  ): Promise<void> {
    this.assertWritableRun(replayId);
    if (this.sha256(row.rawJson) !== row.rawSha256) throw new Error('Replay source row digest is inconsistent');
    this.database.prepare([
      'INSERT INTO replay_source_rows',
      '(replay_id, relation, source_ordinal, raw_json, raw_sha256, value_json, duplicate_identity_json, gap_id_token, parse_issue, identity_json)',
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ].join(' ')).run(
      replayId,
      row.relation,
      row.sourceOrdinal,
      row.rawJson,
      row.rawSha256,
      this.json(row.value),
      row.duplicateTopLevelIdentityValues ? this.json(row.duplicateTopLevelIdentityValues) : null,
      row.gapIdToken ?? null,
      row.parseIssue ?? null,
      identity ? this.json(identity) : null
    );

    const edges = this.lineageExtractor.extract(row, identity);
    const insertEdge = this.database.prepare([
      'INSERT INTO replay_lineage_edges',
      '(replay_id, source_relation, source_ordinal, edge_ordinal, source_identity_json, source_field, target_relation, target_identity_key, target_value_json, edge_kind, resolution)',
      'VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    ].join(' '));
    edges.forEach((edge, edgeOrdinal) => {
      insertEdge.run(
        replayId,
        row.relation,
        row.sourceOrdinal,
        edgeOrdinal,
        edge.sourceIdentity ? this.json(edge.sourceIdentity) : null,
        edge.sourceField,
        edge.targetRelation ?? null,
        edge.targetIdentityKey ?? null,
        this.json(edge.targetValue),
        edge.edgeKind,
        edge.resolution
      );
    });
  }

  async recordSourceDisposition(replayId: string, decision: V7ReplaySourceDecision): Promise<void> {
    this.assertWritableRun(replayId);
    if (decision.reasonCode && !/^[a-z][a-z0-9_]{0,63}$/.test(decision.reasonCode)) {
      throw new Error('Replay source decision code is invalid');
    }
    this.database.prepare([
      'INSERT INTO replay_source_dispositions',
      '(replay_id, relation, source_ordinal, disposition, reason_code, retained_source_ordinal, identity_json)',
      'VALUES (?, ?, ?, ?, ?, ?, ?)',
      'ON CONFLICT(replay_id, relation, source_ordinal) DO UPDATE SET',
      'disposition = excluded.disposition,',
      'reason_code = excluded.reason_code,',
      'retained_source_ordinal = excluded.retained_source_ordinal,',
      'identity_json = excluded.identity_json',
    ].join(' ')).run(
      replayId,
      decision.relation,
      decision.sourceOrdinal,
      decision.disposition,
      decision.reasonCode ?? null,
      decision.retainedSourceOrdinal ?? null,
      decision.identity ? this.json(decision.identity) : null
    );
  }

  async insertIfAbsent(replayId: string, row: V7ReplayPlanRow): Promise<V7ReplayInsertOutcome> {
    const run = this.assertWritableRun(replayId);
    const existing = this.database.prepare(
      'SELECT value_sha256, eligible FROM replay_target_rows WHERE identity_key = ?'
    ).get(row.identity.key) as SqlRow | undefined;
    if (existing) {
      if (Number(existing.eligible) === 1 && this.stringValue(existing.value_sha256) === row.valueSha256) {
        return 'already_present';
      }
      return 'conflict';
    }

    const generation = Number(run.generation);
    const incarnationId = this.idFactory.createIncarnationId();
    if (!incarnationId || incarnationId.length > 200) throw new Error('Replay row incarnation identity is invalid');
    this.database.prepare([
      'INSERT INTO replay_target_rows',
      '(identity_key, identity_json, payload_json, value_sha256, incarnation_id, generation, row_version, eligible, owner_kind, owner_run_id, owner_generation)',
      'VALUES (?, ?, ?, ?, ?, ?, 1, 1, ?, ?, ?)',
    ].join(' ')).run(
      row.identity.key,
      this.json(row.identity),
      this.json(row.sourceRow.value),
      row.valueSha256,
      incarnationId,
      generation,
      'replay',
      replayId,
      generation
    );
    this.database.prepare([
      'INSERT INTO replay_ownership',
      '(replay_id, identity_key, identity_json, incarnation_id, generation, row_version, value_sha256, was_eligible, rollback_outcome)',
      'VALUES (?, ?, ?, ?, ?, 1, ?, 1, NULL)',
    ].join(' ')).run(
      replayId,
      row.identity.key,
      this.json(row.identity),
      incarnationId,
      generation,
      row.valueSha256
    );
    return 'inserted';
  }

  async quarantine(replayId: string, row: V7ReplayQuarantine): Promise<void> {
    this.assertWritableRun(replayId);
    const reasonCode = row.reason;
    if (!/^[a-z][a-z0-9_]{0,63}$/.test(reasonCode)) {
      throw new Error('Replay quarantine requires a content-free reason code');
    }
    this.database.prepare([
      'INSERT INTO replay_quarantine_rows (replay_id, relation, source_ordinal, reason_code, identity_json)',
      'VALUES (?, ?, ?, ?, ?)',
      'ON CONFLICT(replay_id, relation, source_ordinal) DO UPDATE SET',
      'reason_code = excluded.reason_code, identity_json = excluded.identity_json',
    ].join(' ')).run(
      replayId,
      row.sourceRow.relation,
      row.sourceRow.sourceOrdinal,
      reasonCode,
      row.identity ? this.json(row.identity) : null
    );
  }

  async recordGapId(replayId: string, row: V7ReplayRawRow): Promise<void> {
    this.assertWritableRun(replayId);
    if (row.relation !== 'gaps') throw new Error('Only gap source rows carry explicit replay identifiers');
    this.database.prepare([
      'INSERT INTO replay_gap_id_evidence (replay_id, relation, source_ordinal, gap_id_token, raw_json)',
      'VALUES (?, ?, ?, ?, ?)',
    ].join(' ')).run(replayId, row.relation, row.sourceOrdinal, row.gapIdToken ?? null, row.rawJson);
  }

  async completeRun(replayId: string, report: V7ReplayReport): Promise<void> {
    const run = this.assertWritableRun(replayId);
    if (report.replayId !== replayId || report.sourceSha256 !== this.sourceSha256 || report.state !== 'completed') {
      throw new Error('Replay completion receipt does not match its transaction');
    }
    const metadata = this.parseJson<V7ReplaySourceMetadata>(run.metadata_json);
    const counts = this.database.prepare([
      'SELECT',
      '(SELECT COUNT(*) FROM replay_source_rows WHERE replay_id = ?) AS source_count,',
      '(SELECT COUNT(*) FROM replay_source_dispositions WHERE replay_id = ?) AS decision_count,',
      '(SELECT COUNT(*) FROM replay_source_dispositions WHERE replay_id = ? AND disposition = \'planned\') AS planned_count,',
      '(SELECT COUNT(*) FROM replay_source_rows WHERE replay_id = ? AND relation = \'gaps\') AS gap_source_count,',
      '(SELECT COUNT(*) FROM replay_gap_id_evidence WHERE replay_id = ?) AS gap_evidence_count,',
      '(SELECT COUNT(*) FROM replay_quarantine_rows WHERE replay_id = ?) AS quarantine_count',
    ].join(' ')).get(replayId, replayId, replayId, replayId, replayId, replayId) as SqlRow | undefined;
    const dispositionRows = this.database.prepare([
      'SELECT disposition, COUNT(*) AS row_count FROM replay_source_dispositions',
      'WHERE replay_id = ? GROUP BY disposition',
    ].join(' ')).all(replayId) as readonly SqlRow[];
    const dispositionCounts = new Map<string, number>();
    for (const row of dispositionRows) {
      dispositionCounts.set(this.stringValue(row.disposition), Number(row.row_count));
    }
    const insertedCount = dispositionCounts.get('inserted') ?? 0;
    const alreadyPresentCount = dispositionCounts.get('already_present') ?? 0;
    const duplicateCount = dispositionCounts.get('identical_duplicate') ?? 0;
    const targetConflictCount = dispositionCounts.get('target_conflict') ?? 0;
    const quarantinedCount = (dispositionCounts.get('quarantined') ?? 0) + targetConflictCount +
      (dispositionCounts.get('dependency_quarantined') ?? 0);
    if (Number(counts?.source_count) !== metadata.sourceRows ||
        Number(counts?.decision_count) !== metadata.sourceRows ||
        Number(counts?.planned_count) !== 0 ||
        Number(counts?.gap_source_count) !== Number(counts?.gap_evidence_count) ||
        Number(counts?.quarantine_count) !== quarantinedCount ||
        report.sourceRows !== metadata.sourceRows ||
        report.plannedRows !== insertedCount + alreadyPresentCount + targetConflictCount +
          (dispositionCounts.get('dependency_quarantined') ?? 0) ||
        report.insertedRows !== insertedCount ||
        report.alreadyPresentRows !== alreadyPresentCount ||
        report.identicalSourceDuplicates !== duplicateCount ||
        report.targetConflicts !== targetConflictCount ||
        report.quarantinedRows !== quarantinedCount) {
      throw new Error('Replay cannot complete until every exact source row has one final disposition');
    }
    const result = this.database.prepare(
      'UPDATE replay_runs SET state = ?, report_json = ? WHERE replay_id = ? AND state = ?'
    ).run('completed', this.json(report), replayId, 'incomplete');
    if (result.changes !== 1) throw new Error('Replay completion state changed unexpectedly');
  }

  async replayOwnedRows(replayId: string): Promise<readonly V7ReplayOwnedRow[]> {
    return this.rollbackRepository.replayOwnedRows(replayId);
  }

  async rollbackOwnedRow(replayId: string, row: V7ReplayOwnedRow): Promise<V7ReplayRollbackOutcome> {
    return this.rollbackRepository.rollbackOwnedRow(replayId, row);
  }

  async completeRollback(replayId: string, report: V7ReplayReport): Promise<void> {
    await this.rollbackRepository.completeRollback(replayId, report);
  }

  private assertWritableRun(replayId: string): SqlRow {
    const run = this.assertRunBelongsToDigest(replayId);
    if (run.state !== 'incomplete') throw new Error('Replay transaction is not writable');
    return run;
  }

  private assertRunBelongsToDigest(replayId: string): SqlRow {
    const row = this.database.prepare(
      'SELECT replay_id, source_sha256, generation, state, metadata_json FROM replay_runs WHERE replay_id = ?'
    ).get(replayId) as SqlRow | undefined;
    if (!row || row.source_sha256 !== this.sourceSha256) throw new Error('Replay run is outside this source transaction');
    return row;
  }

  private assertArtifactMatches(
    sourceSha256: string,
    manifestSha256: string,
    manifestBytes: Buffer,
    sourceBytes: Buffer
  ): void {
    const row = this.database.prepare([
      'SELECT manifest_sha256, manifest_bytes, source_bytes, source_byte_length, profile',
      'FROM replay_artifacts WHERE source_sha256 = ?',
    ].join(' ')).get(sourceSha256) as SqlRow | undefined;
    const storedManifest = row?.manifest_bytes;
    const storedSource = row?.source_bytes;
    if (!row || row.manifest_sha256 !== manifestSha256 ||
        !Buffer.isBuffer(storedManifest) || !Buffer.isBuffer(storedSource) ||
        !storedManifest.equals(manifestBytes) || !storedSource.equals(sourceBytes) ||
        Number(row.source_byte_length) !== sourceBytes.byteLength || row.profile !== 'synthetic') {
      throw new Error('Replay source digest is already bound to different archived fixture bytes');
    }
  }
  private assertDigest(sourceSha256: string): void {
    if (sourceSha256 !== this.sourceSha256 || !/^[a-f0-9]{64}$/.test(sourceSha256)) {
      throw new Error('Replay source transaction digest is invalid');
    }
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

  private sha256(value: string): string {
    return createHash('sha256').update(value, 'utf8').digest('hex');
  }
}
