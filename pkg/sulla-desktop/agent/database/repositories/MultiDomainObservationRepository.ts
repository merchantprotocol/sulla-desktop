// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';

import { postgresClient } from '../PostgresClient';
import type {
  MultiDomainObservationAddInput,
  MultiDomainObservationArchiveInput,
  MultiDomainObservationMergeEvidenceInput,
  MultiDomainObservationProvenance,
  MultiDomainObservationSupersedeInput,
  MultiDomainObservationWriteResult,
} from '../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationRepositoryError } from './MultiDomainObservationErrors';
import { MultiDomainObservationRecordMapper, type MultiDomainObservationRecordRow } from './MultiDomainObservationRecordMapper';

export { MultiDomainObservationRepositoryError } from './MultiDomainObservationErrors';

/** The transaction surface this repository needs from PostgresClient. */
export interface MultiDomainObservationTransactionalDatabase {
  transaction<T>(callback: (client: PoolClient) => Promise<T>): Promise<T>;
}

interface LockedObservationRow {
  observation_id: string;
  domain: string;
  scope: string;
  status: 'active' | 'archived';
  current_revision_id: string | null;
  revision_number: number;
}

/**
 * Domain-memory writes. Every write is one transaction; duplicate safety comes from unique keys with
 * ON CONFLICT DO NOTHING (never query-then-insert), so a retried write returns the existing row.
 */
export class MultiDomainObservationRepository {
  constructor(
    private readonly database: MultiDomainObservationTransactionalDatabase = postgresClient,
    private readonly createId: () => string = randomUUID,
    private readonly mapper = new MultiDomainObservationRecordMapper(),
  ) {}

  /**
   * Creates an observation with revision 1, or returns the existing revision on duplicate.
   *
   * - With provenance: deduplicates on (domain, scope, source_conversation_id, from_seq, to_seq, content_hash).
   * - Without provenance (manual): first returns 'duplicate' if any current active revision in the same
   *   domain+scope already holds the same content_hash (under any provenance, preventing double recall),
   *   then inserts guarded by the partial unique index (domain, scope, content_hash) WHERE
   *   source_conversation_id IS NULL AND is_current. If the matching current manual observation is archived,
   *   returns outcome 'archived_duplicate'.
   */
  add(input: MultiDomainObservationAddInput, contentHash: string): Promise<MultiDomainObservationWriteResult> {
    return this.database.transaction(async(client) => {
      if (!input.provenance) {
        const activeDuplicate = await this.findActiveCurrentByContentHash(client, input.domain, contentHash);
        if (activeDuplicate) {
          return { outcome: 'duplicate', record: this.mapper.toRecord(activeDuplicate) };
        }
      }
      const observationId = this.createId();
      const revisionId = this.createId();
      await client.query('SAVEPOINT multi_domain_observation_add');
      await client.query(`
        INSERT INTO multi_domain_observations (observation_id, domain, scope, current_revision_id)
        VALUES ($1::uuid, $2, 'global', $3::uuid)`, [observationId, input.domain, revisionId]);
      const inserted = await this.insertRevision(client, {
        revisionId, observationId, domain: input.domain, revisionNumber: 1, input, contentHash, supersedesRevisionId: null, reason: null,
      });
      if (!inserted) {
        await client.query('ROLLBACK TO SAVEPOINT multi_domain_observation_add');
        const existing = await this.recordByKey(client, input.domain, input.provenance, contentHash);
        const outcome = !input.provenance && existing.status === 'archived' ? 'archived_duplicate' : 'duplicate';
        return { outcome, record: existing };
      }
      await client.query('RELEASE SAVEPOINT multi_domain_observation_add');
      return { outcome: 'created', record: await this.recordByRevision(client, revisionId) };
    });
  }

  /** Adds corroborating provenance to an active observation without changing its sentence. */
  mergeEvidence(input: MultiDomainObservationMergeEvidenceInput): Promise<MultiDomainObservationWriteResult> {
    return this.database.transaction(async(client) => {
      const observation = await this.lockObservation(client, input.observationId);
      if (observation.status !== 'active') {
        throw new MultiDomainObservationRepositoryError('observation_archived', 'Cannot merge evidence into an archived observation', false);
      }
      const currentRevisionId = this.requireHead(observation);
      const ownRange = await client.query(`
        SELECT 1 FROM multi_domain_observation_revisions
         WHERE observation_id = $1::uuid AND source_conversation_id = $2 AND from_seq = $3::bigint AND to_seq = $4::bigint
         LIMIT 1`, [input.observationId, input.sourceConversationId, input.fromSeq, input.toSeq]);
      let merged = false;
      if (!ownRange.rows.length) {
        const inserted = await client.query(`
          INSERT INTO multi_domain_observation_evidence
            (evidence_id, observation_id, revision_id, level, basis, source_thread_id, source_conversation_id,
             source_agent_id, source_channel_id, from_seq, to_seq, evidence, written_by)
          VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5, $6, $7, $8, $9, $10::bigint, $11::bigint, $12, $13)
          ON CONFLICT (observation_id, source_conversation_id, from_seq, to_seq) DO NOTHING
          RETURNING evidence_id`,
        [this.createId(), input.observationId, currentRevisionId, input.level, input.basis ?? null, input.sourceThreadId,
          input.sourceConversationId, input.sourceAgentId ?? null, input.sourceChannelId ?? null, input.fromSeq, input.toSeq,
          input.evidence, input.writtenBy]);
        merged = inserted.rows.length > 0;
      }
      if (merged) {
        await client.query('UPDATE multi_domain_observations SET updated_at = now() WHERE observation_id = $1::uuid', [input.observationId]);
      }
      return { outcome: merged ? 'merged' : 'duplicate', record: await this.recordByRevision(client, currentRevisionId) };
    });
  }

  /**
   * Replaces the current sentence with a new revision and keeps the old one as history.
   * Compare-and-set on the current revision id; a retry of an already-applied supersede returns 'duplicate'
   * (or 'archived_duplicate' if a matching current provenance-less observation is archived).
   */
  supersede(input: MultiDomainObservationSupersedeInput, contentHash: string): Promise<MultiDomainObservationWriteResult> {
    return this.database.transaction(async(client) => {
      const observation = await this.lockObservation(client, input.observationId);
      const existing = await this.findByKey(client, observation.domain, input.provenance, contentHash);
      if (existing) {
        if (existing.observation_id !== input.observationId) {
          const message = input.provenance
            ? `The same sentence from this source range already exists as observation ${ existing.observation_id }`
            : `The same sentence already exists in domain ${ observation.domain } as observation ${ existing.observation_id }`;
          throw new MultiDomainObservationRepositoryError('duplicate_elsewhere', message, false);
        }
        if (input.provenance) {
          return { outcome: 'duplicate', record: this.mapper.toRecord(existing) };
        }
        const isRetryOfThisRevision = existing.supersedes_revision_id === input.expectedRevisionId
          || existing.revision_id === input.expectedRevisionId;
        if (isRetryOfThisRevision) {
          return {
            outcome: existing.status === 'archived' ? 'archived_duplicate' : 'duplicate',
            record:  this.mapper.toRecord(existing),
          };
        }
      }
      if (observation.status !== 'active') {
        throw new MultiDomainObservationRepositoryError('observation_archived', 'Cannot supersede an archived observation', false);
      }
      const currentRevisionId = this.requireHead(observation);
      if (currentRevisionId !== input.expectedRevisionId) {
        throw new MultiDomainObservationRepositoryError('revision_conflict',
          `Observation changed: current revision is ${ currentRevisionId }, not ${ input.expectedRevisionId }. Search again and retry.`, true);
      }
      const revisionId = this.createId();
      await client.query('SAVEPOINT multi_domain_observation_supersede');
      await client.query(`
        UPDATE multi_domain_observation_revisions SET is_current = FALSE
         WHERE revision_id = $1::uuid AND is_current`, [currentRevisionId]);
      const inserted = await this.insertRevision(client, {
        revisionId,
        observationId:        input.observationId,
        domain:               observation.domain,
        revisionNumber:       Number(observation.revision_number) + 1,
        input,
        contentHash,
        supersedesRevisionId: currentRevisionId,
        reason:               input.reason,
      });
      if (!inserted) {
        // A concurrent writer committed the same sentence for this key elsewhere between our check and insert.
        await client.query('ROLLBACK TO SAVEPOINT multi_domain_observation_supersede');
        const message = input.provenance
          ? 'The same sentence from this source range was written concurrently; search again'
          : 'The same sentence was written concurrently in this domain; search again';
        throw new MultiDomainObservationRepositoryError('duplicate_elsewhere', message, true);
      }
      await client.query('RELEASE SAVEPOINT multi_domain_observation_supersede');
      await client.query(`
        UPDATE multi_domain_observation_revisions SET superseded_by_revision_id = $2::uuid
         WHERE revision_id = $1::uuid`, [currentRevisionId, revisionId]);
      await client.query(`
        UPDATE multi_domain_observations SET current_revision_id = $2::uuid, updated_at = now()
         WHERE observation_id = $1::uuid`, [input.observationId, revisionId]);
      return { outcome: 'superseded', record: await this.recordByRevision(client, revisionId) };
    });
  }

  /** Soft archive: the observation leaves default search; every revision stays. Repeating it is a no-op. */
  archive(input: MultiDomainObservationArchiveInput): Promise<MultiDomainObservationWriteResult> {
    return this.database.transaction(async(client) => {
      const observation = await this.lockObservation(client, input.observationId);
      const currentRevisionId = this.requireHead(observation);
      if (observation.status === 'archived') {
        return { outcome: 'already-archived', record: await this.recordByRevision(client, currentRevisionId) };
      }
      await client.query(`
        UPDATE multi_domain_observations
           SET status = 'archived', archived_at = now(), archived_by = $2, archive_reason = $3, updated_at = now()
         WHERE observation_id = $1::uuid AND status = 'active'`, [input.observationId, input.writtenBy, input.reason]);
      return { outcome: 'archived', record: await this.recordByRevision(client, currentRevisionId) };
    });
  }

  private async insertRevision(client: PoolClient, row: {
    revisionId: string;
    observationId: string;
    domain: string;
    revisionNumber: number;
    input: MultiDomainObservationAddInput | MultiDomainObservationSupersedeInput;
    contentHash: string;
    supersedesRevisionId: string | null;
    reason: string | null;
  }): Promise<boolean> {
    const { input } = row;
    const provenance = input.provenance;
    const conflictClause = provenance
      ? 'ON CONFLICT (domain, scope, source_conversation_id, from_seq, to_seq, content_hash) DO NOTHING'
      : 'ON CONFLICT (domain, scope, content_hash) WHERE source_conversation_id IS NULL AND is_current DO NOTHING';
    const result = await client.query(`
      INSERT INTO multi_domain_observation_revisions
        (revision_id, observation_id, domain, scope, revision_number, content, content_hash, level, basis,
         source_thread_id, source_conversation_id, source_agent_id, source_channel_id, from_seq, to_seq, evidence,
         is_current, supersedes_revision_id, supersede_reason, written_by)
      VALUES ($1::uuid, $2::uuid, $3, 'global', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::bigint, $14::bigint, $15,
              TRUE, $16::uuid, $17, $18)
      ${ conflictClause }
      RETURNING revision_id`,
    [
      row.revisionId,
      row.observationId,
      row.domain,
      row.revisionNumber,
      input.content,
      row.contentHash,
      input.level,
      input.basis ?? null,
      provenance?.sourceThreadId ?? null,
      provenance?.sourceConversationId ?? null,
      provenance?.sourceAgentId ?? null,
      provenance?.sourceChannelId ?? null,
      provenance?.fromSeq ?? null,
      provenance?.toSeq ?? null,
      provenance?.evidence ?? null,
      row.supersedesRevisionId,
      row.reason,
      input.writtenBy,
    ]);
    return result.rows.length > 0;
  }

  private async lockObservation(client: PoolClient, observationId: string): Promise<LockedObservationRow> {
    const result = await client.query<LockedObservationRow>(`
      SELECT o.observation_id::text AS observation_id, o.domain, o.scope, o.status,
             o.current_revision_id::text AS current_revision_id,
             COALESCE((SELECT max(r.revision_number) FROM multi_domain_observation_revisions r
                        WHERE r.observation_id = o.observation_id), 0) AS revision_number
        FROM multi_domain_observations o
       WHERE o.observation_id = $1::uuid
       FOR UPDATE OF o`, [observationId]);
    const row = result.rows[0];
    if (!row) throw new MultiDomainObservationRepositoryError('observation_not_found', `No domain memory with id ${ observationId }`, false);
    return row;
  }

  private requireHead(observation: LockedObservationRow): string {
    if (!observation.current_revision_id) {
      throw new MultiDomainObservationRepositoryError('observation_corrupt', 'Observation has no current revision', false);
    }
    return observation.current_revision_id;
  }

  private async findActiveCurrentByContentHash(
    client: PoolClient,
    domain: string,
    contentHash: string,
  ): Promise<MultiDomainObservationRecordRow | null> {
    const result = await client.query<MultiDomainObservationRecordRow>(`${ this.mapper.select }
      WHERE r.domain = $1 AND r.scope = 'global' AND r.is_current
        AND o.status = 'active' AND r.content_hash = $2
      ORDER BY (r.source_conversation_id IS NULL) DESC, o.updated_at DESC
      LIMIT 1`,
    [domain, contentHash]);
    return result.rows[0] ?? null;
  }

  private async findByKey(
    client: PoolClient,
    domain: string,
    provenance: Pick<MultiDomainObservationProvenance, 'sourceConversationId' | 'fromSeq' | 'toSeq'> | null,
    contentHash: string,
  ): Promise<MultiDomainObservationRecordRow | null> {
    if (!provenance) {
      const result = await client.query<MultiDomainObservationRecordRow>(`${ this.mapper.select }
        WHERE r.domain = $1 AND r.scope = 'global'
          AND r.source_conversation_id IS NULL AND r.is_current
          AND r.content_hash = $2`,
      [domain, contentHash]);
      return result.rows[0] ?? null;
    }
    const result = await client.query<MultiDomainObservationRecordRow>(`${ this.mapper.select }
      WHERE r.domain = $1 AND r.scope = 'global' AND r.source_conversation_id = $2
        AND r.from_seq = $3::bigint AND r.to_seq = $4::bigint AND r.content_hash = $5`,
    [domain, provenance.sourceConversationId, provenance.fromSeq, provenance.toSeq, contentHash]);
    return result.rows[0] ?? null;
  }

  private async recordByKey(
    client: PoolClient,
    domain: string,
    provenance: Pick<MultiDomainObservationProvenance, 'sourceConversationId' | 'fromSeq' | 'toSeq'> | null,
    contentHash: string,
  ) {
    const row = await this.findByKey(client, domain, provenance, contentHash);
    if (!row) throw new MultiDomainObservationRepositoryError('duplicate_not_visible', 'Duplicate write detected but the existing row is not visible yet', true);
    return this.mapper.toRecord(row);
  }

  private async recordByRevision(client: PoolClient, revisionId: string) {
    const result = await client.query<MultiDomainObservationRecordRow>(`${ this.mapper.select }
      WHERE r.revision_id = $1::uuid`, [revisionId]);
    const row = result.rows[0];
    if (!row) throw new MultiDomainObservationRepositoryError('revision_not_found', `No revision with id ${ revisionId }`, false);
    return this.mapper.toRecord(row);
  }
}
