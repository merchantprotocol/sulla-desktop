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

  /** Creates an observation with revision 1, or returns the existing revision for the same source range and content. */
  add(input: MultiDomainObservationAddInput, contentHash: string): Promise<MultiDomainObservationWriteResult> {
    return this.database.transaction(async(client) => {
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
        return { outcome: 'duplicate', record: await this.recordByKey(client, input.domain, input, contentHash) };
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
   * Compare-and-set on the current revision id; a retry of an already-applied supersede returns 'duplicate'.
   */
  supersede(input: MultiDomainObservationSupersedeInput, contentHash: string): Promise<MultiDomainObservationWriteResult> {
    return this.database.transaction(async(client) => {
      const observation = await this.lockObservation(client, input.observationId);
      const existing = await this.findByKey(client, observation.domain, input, contentHash);
      if (existing) {
        if (existing.observation_id !== input.observationId) {
          throw new MultiDomainObservationRepositoryError('duplicate_elsewhere',
            `The same sentence from this source range already exists as observation ${ existing.observation_id }`, false);
        }
        return { outcome: 'duplicate', record: this.mapper.toRecord(existing) };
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
        // A concurrent writer committed the same sentence for this range elsewhere between our check and insert.
        await client.query('ROLLBACK TO SAVEPOINT multi_domain_observation_supersede');
        throw new MultiDomainObservationRepositoryError('duplicate_elsewhere',
          'The same sentence from this source range was written concurrently; search again', true);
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
    const result = await client.query(`
      INSERT INTO multi_domain_observation_revisions
        (revision_id, observation_id, domain, scope, revision_number, content, content_hash, level, basis,
         source_thread_id, source_conversation_id, source_agent_id, source_channel_id, from_seq, to_seq, evidence,
         is_current, supersedes_revision_id, supersede_reason, written_by)
      VALUES ($1::uuid, $2::uuid, $3, 'global', $4, $5, $6, $7, $8, $9, $10, $11, $12, $13::bigint, $14::bigint, $15,
              TRUE, $16::uuid, $17, $18)
      ON CONFLICT (domain, scope, source_conversation_id, from_seq, to_seq, content_hash) DO NOTHING
      RETURNING revision_id`,
    [row.revisionId, row.observationId, row.domain, row.revisionNumber, input.content, row.contentHash, input.level,
      input.basis ?? null, input.sourceThreadId, input.sourceConversationId, input.sourceAgentId ?? null,
      input.sourceChannelId ?? null, input.fromSeq, input.toSeq, input.evidence, row.supersedesRevisionId, row.reason,
      input.writtenBy]);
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

  private async findByKey(
    client: PoolClient,
    domain: string,
    input: { sourceConversationId: string; fromSeq: string; toSeq: string },
    contentHash: string,
  ): Promise<MultiDomainObservationRecordRow | null> {
    const result = await client.query<MultiDomainObservationRecordRow>(`${ this.mapper.select }
      WHERE r.domain = $1 AND r.scope = 'global' AND r.source_conversation_id = $2
        AND r.from_seq = $3::bigint AND r.to_seq = $4::bigint AND r.content_hash = $5`,
    [domain, input.sourceConversationId, input.fromSeq, input.toSeq, contentHash]);
    return result.rows[0] ?? null;
  }

  private async recordByKey(
    client: PoolClient,
    domain: string,
    input: { sourceConversationId: string; fromSeq: string; toSeq: string },
    contentHash: string,
  ) {
    const row = await this.findByKey(client, domain, input, contentHash);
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
