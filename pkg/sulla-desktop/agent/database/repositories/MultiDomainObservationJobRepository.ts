// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { PostgresClient } from '../PostgresClient';
import type {
  MultiDomainObservationCommittedSource,
  MultiDomainObservationEnqueueResult,
  MultiDomainObservationEvidence,
  MultiDomainObservationJobStatus,
  MultiDomainObservationScopeGrant,
} from '../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationRepositoryError } from './MultiDomainObservationErrors';
import type {
  MultiDomainObservationCheckpoint,
  MultiDomainObservationLease,
  MultiDomainObservationLockedJob,
  MultiDomainObservationStoredProposal,
} from './MultiDomainObservationStorageContracts';

/** Durable source manifest, idempotent queue, checkpoint, lease and retry operations. */
export class MultiDomainObservationJobRepository {
  static readonly MAX_ATTEMPTS = 5;

  constructor(
    private readonly database: PostgresClient,
    private readonly createId: () => string = randomUUID,
  ) {}

  async enqueue(source: MultiDomainObservationCommittedSource, sourceHash: string, ingestKey: string): Promise<MultiDomainObservationEnqueueResult> {
    const normalizedIngestKey = ingestKey.trim();
    if (!normalizedIngestKey || normalizedIngestKey.length > 500) throw new Error('A bounded ingest key is required');
    return this.database.transaction(async(client: PoolClient) => {
      await client.query(`
        INSERT INTO multi_domain_observation_sources
          (source_id, source_kind, thread_id, turn_id, actor_id, actor_label, committed_at,
           manifest_hash, scope_manifest, evidence_manifest)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9::jsonb,$10::jsonb)
        ON CONFLICT DO NOTHING`,
      [source.sourceId, source.sourceKind, source.threadId, source.turnId, source.actor.id, source.actor.label,
        source.committedAt, sourceHash, JSON.stringify(source.scopes.map(scope => this.scopeSnapshot(scope))),
        JSON.stringify(source.evidence.map(evidence => this.evidenceSnapshot(evidence))) ]);
      const persistedSource = await client.query<{ manifest_hash: string }>(
        'SELECT manifest_hash FROM multi_domain_observation_sources WHERE source_id = $1 FOR SHARE', [source.sourceId]);
      if (!persistedSource.rows[0]) throw new MultiDomainObservationRepositoryError('source_turn_conflict', 'A source turn identity already belongs to a different durable source', false);
      if (persistedSource.rows[0].manifest_hash !== sourceHash) throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Durable source identity changed after its first observation enqueue', false);

      for (const evidence of source.evidence) {
        await client.query(`
          INSERT INTO multi_domain_observation_evidence
            (source_id, evidence_id, evidence_reference, content_sha256, origin_role, verified)
          VALUES ($1,$2,$3,$4,'user',TRUE) ON CONFLICT (source_id,evidence_id) DO NOTHING`,
        [source.sourceId, evidence.id, evidence.reference, evidence.sha256.toLowerCase()]);
        const saved = await client.query<{ evidence_reference: string; content_sha256: string; origin_role: string; verified: boolean }>(`
          SELECT evidence_reference, content_sha256, origin_role, verified
            FROM multi_domain_observation_evidence WHERE source_id=$1 AND evidence_id=$2`, [source.sourceId, evidence.id]);
        const row = saved.rows[0];
        if (!row || row.evidence_reference !== evidence.reference || row.content_sha256 !== evidence.sha256.toLowerCase() || row.origin_role !== 'user' || row.verified !== true) {
          throw new MultiDomainObservationRepositoryError('evidence_reference_conflict', 'Verified evidence reference changed after its first persistence', false);
        }
      }
      const revoked = await client.query('SELECT 1 FROM multi_domain_observation_source_revocations WHERE source_id=$1', [source.sourceId]);
      if (revoked.rows.length) throw new MultiDomainObservationRepositoryError('source_revoked', 'A revoked source cannot be enqueued again', false);
      const inserted = await client.query<{ job_id: string; status: MultiDomainObservationJobStatus }>(`
        INSERT INTO multi_domain_observation_jobs (job_id, source_id, ingest_key)
        VALUES ($1,$2,$3) ON CONFLICT (source_id,ingest_key) DO NOTHING
        RETURNING job_id::text AS job_id, status`, [this.createId(), source.sourceId, normalizedIngestKey]);
      if (inserted.rows[0]) return {
        jobId: inserted.rows[0].job_id, sourceId: source.sourceId, ingestKey: normalizedIngestKey, status: inserted.rows[0].status, duplicate: false,
      };
      const existing = await client.query<{ job_id: string; status: MultiDomainObservationJobStatus }>(`
        SELECT job_id::text AS job_id, status FROM multi_domain_observation_jobs WHERE source_id=$1 AND ingest_key=$2`,
      [source.sourceId, normalizedIngestKey]);
      const job = existing.rows[0];
      if (!job) throw new MultiDomainObservationRepositoryError('job_identity_missing', 'Idempotent observation job could not be resolved', true);
      return { jobId: job.job_id, sourceId: source.sourceId, ingestKey: normalizedIngestKey, status: job.status, duplicate: true };
    });
  }

  async claimNext(workerId: string, leaseMs: number): Promise<MultiDomainObservationLease | null> {
    if (!workerId.trim() || !Number.isSafeInteger(leaseMs) || leaseMs < 1_000) throw new Error('Valid worker identity and lease duration are required');
    return this.database.transaction(async(client: PoolClient) => {
      const found = await client.query<MultiDomainObservationLockedJob>(`
        SELECT j.job_id::text AS job_id, j.source_id, j.ingest_key, j.status, j.attempt_count,
               j.fence::text AS fence, j.checkpoint, j.applied_count, j.ignored_count,
               j.lease_owner, j.lease_token::text AS lease_token, s.manifest_hash AS source_hash
          FROM multi_domain_observation_jobs j
          JOIN multi_domain_observation_sources s ON s.source_id = j.source_id
         WHERE (j.status IN ('queued','retry') AND j.next_attempt_at <= now())
            OR (j.status = 'leased' AND j.lease_until <= now())
         ORDER BY j.next_attempt_at, j.created_at, j.job_id
         FOR UPDATE OF j SKIP LOCKED LIMIT 1`);
      const job = found.rows[0];
      if (!job) return null;
      const leaseToken = this.createId();
      const claimed = await client.query<MultiDomainObservationLockedJob>(`
        UPDATE multi_domain_observation_jobs
           SET status='leased', attempt_count=attempt_count+1, lease_owner=$2, lease_token=$3,
               lease_until=now() + ($4 * interval '1 millisecond'), fence=fence+1, updated_at=now()
         WHERE job_id=$1
         RETURNING job_id::text AS job_id, source_id, ingest_key, status, attempt_count,
                   fence::text AS fence, checkpoint, applied_count, ignored_count,
                   lease_owner, lease_token::text AS lease_token`,
      [job.job_id, workerId, leaseToken, leaseMs]);
      const row = claimed.rows[0];
      if (!row) return null;
      return {
        jobId: row.job_id, sourceId: row.source_id, ingestKey: row.ingest_key, sourceHash: job.source_hash,
        attemptCount: row.attempt_count, leaseOwner: workerId, leaseToken, fence: String(row.fence), checkpoint: this.checkpoint(row.checkpoint),
      };
    });
  }

  async renewLease(lease: MultiDomainObservationLease, leaseMs: number): Promise<boolean> {
    if (!Number.isSafeInteger(leaseMs) || leaseMs < 1_000) return false;
    const rows = await this.database.query<{ job_id: string }>(`
      UPDATE multi_domain_observation_jobs SET lease_until=now() + ($5 * interval '1 millisecond'), updated_at=now()
       WHERE job_id=$1 AND status='leased' AND lease_owner=$2 AND lease_token=$3::uuid
         AND fence=$4::bigint AND lease_until > now()
       RETURNING job_id::text AS job_id`, [lease.jobId, lease.leaseOwner, lease.leaseToken, lease.fence, leaseMs]);
    return rows.length > 0;
  }

  async saveExtractionPlan(
    lease: MultiDomainObservationLease,
    extractorVersion: string,
    proposals: readonly MultiDomainObservationStoredProposal[],
  ): Promise<MultiDomainObservationCheckpoint> {
    return this.database.transaction(async(client: PoolClient) => {
      const job = await this.lockLease(client, lease);
      if (job.source_hash !== lease.sourceHash) throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Durable source manifest changed before extraction checkpoint', false);
      const checkpoint = this.checkpoint(job.checkpoint);
      if (checkpoint.phase === 'apply') return checkpoint;
      const next: MultiDomainObservationCheckpoint = { phase: 'apply', nextIndex: 0, extractorVersion, proposals };
      await client.query(`UPDATE multi_domain_observation_jobs SET checkpoint=$2::jsonb, updated_at=now()
        WHERE job_id=$1 AND lease_token=$3::uuid AND fence=$4::bigint`,
      [lease.jobId, JSON.stringify(next), lease.leaseToken, lease.fence]);
      return next;
    });
  }

  async complete(lease: MultiDomainObservationLease): Promise<{ status: 'completed' | 'no-op'; applied: number; ignored: number }> {
    return this.database.transaction(async(client: PoolClient) => {
      const job = await this.lockLease(client, lease);
      const checkpoint = this.checkpoint(job.checkpoint);
      if (checkpoint.phase !== 'apply' || checkpoint.nextIndex !== (checkpoint.proposals?.length ?? 0)) {
        throw new Error('Cannot complete a job before its durable checkpoint is consumed');
      }
      const applied = Number(job.applied_count);
      const ignored = Number(job.ignored_count);
      const status = applied > 0 ? 'completed' : 'no-op';
      await client.query(`
        UPDATE multi_domain_observation_jobs
           SET status=$2, lease_owner=NULL, lease_token=NULL, lease_until=NULL, last_error_code=NULL, updated_at=now()
         WHERE job_id=$1 AND lease_token=$3::uuid AND fence=$4::bigint`, [lease.jobId, status, lease.leaseToken, lease.fence]);
      return { status, applied, ignored };
    });
  }

  async fail(lease: MultiDomainObservationLease, options: { retryable: boolean; code: string; retryAt: Date }): Promise<'retry' | 'quarantined' | 'lease-lost'> {
    return this.database.transaction(async(client: PoolClient) => {
      const job = await this.tryLockLease(client, lease);
      if (!job) return 'lease-lost';
      const retry = options.retryable && job.attempt_count < MultiDomainObservationJobRepository.MAX_ATTEMPTS;
      const status = retry ? 'retry' : 'quarantined';
      await client.query(`
        UPDATE multi_domain_observation_jobs
           SET status=$2, next_attempt_at=$3, lease_owner=NULL, lease_token=NULL, lease_until=NULL,
               last_error_code=$4, updated_at=now()
         WHERE job_id=$1 AND lease_token=$5::uuid AND fence=$6::bigint`,
      [lease.jobId, status, options.retryAt, options.code.slice(0, 80), lease.leaseToken, lease.fence]);
      return status;
    });
  }

  /** Shared lease assertion used inside revision transactions to fence expired/reclaimed workers. */
  async lockLease(client: PoolClient, lease: MultiDomainObservationLease): Promise<MultiDomainObservationLockedJob> {
    const job = await this.tryLockLease(client, lease);
    if (!job) throw new Error('Observation worker lease was lost or fenced by a newer worker');
    return job;
  }

  async advanceJob(
    client: PoolClient,
    lease: MultiDomainObservationLease,
    checkpoint: MultiDomainObservationCheckpoint,
    index: number,
    outcome: 'applied' | 'no-op' | 'conflict',
  ): Promise<void> {
    const next: MultiDomainObservationCheckpoint = { ...checkpoint, nextIndex: index + 1 };
    const applied = outcome === 'applied' ? 1 : 0;
    const ignored = outcome === 'applied' ? 0 : 1;
    const result = await client.query(`
      UPDATE multi_domain_observation_jobs
         SET checkpoint=$2::jsonb, applied_count=applied_count+$3, ignored_count=ignored_count+$4, updated_at=now()
       WHERE job_id=$1 AND status='leased' AND lease_owner=$5 AND lease_token=$6::uuid AND fence=$7::bigint
         AND lease_until > now()`,
    [lease.jobId, JSON.stringify(next), applied, ignored, lease.leaseOwner, lease.leaseToken, lease.fence]);
    if (result.rowCount !== 1) throw new Error('Observation lease expired before checkpoint advancement');
  }

  checkpoint(value: unknown): MultiDomainObservationCheckpoint {
    const parsed = typeof value === 'string' ? JSON.parse(value) : value;
    if (!parsed || typeof parsed !== 'object') return { phase: 'pending', nextIndex: 0 };
    const checkpoint = parsed as MultiDomainObservationCheckpoint;
    if ((checkpoint.phase !== 'pending' && checkpoint.phase !== 'apply') || !Number.isSafeInteger(checkpoint.nextIndex) || checkpoint.nextIndex < 0) {
      throw new Error('Observation job checkpoint is malformed');
    }
    return checkpoint;
  }

  private async tryLockLease(client: PoolClient, lease: MultiDomainObservationLease): Promise<MultiDomainObservationLockedJob | null> {
    const result = await client.query<MultiDomainObservationLockedJob>(`
      SELECT j.job_id::text AS job_id, j.source_id, j.ingest_key, j.status, j.attempt_count,
             j.fence::text AS fence, j.checkpoint, j.applied_count, j.ignored_count,
             j.lease_owner, j.lease_token::text AS lease_token, s.manifest_hash AS source_hash
        FROM multi_domain_observation_jobs j
        JOIN multi_domain_observation_sources s ON s.source_id=j.source_id
       WHERE j.job_id=$1 AND j.status='leased' AND j.lease_owner=$2 AND j.lease_token=$3::uuid
         AND j.fence=$4::bigint AND j.lease_until > now()
       FOR UPDATE OF j`, [lease.jobId, lease.leaseOwner, lease.leaseToken, lease.fence]);
    return result.rows[0] ?? null;
  }

  private scopeSnapshot(scope: MultiDomainObservationScopeGrant): Record<string, string | null> {
    return { subjectId: scope.subjectId, agentId: scope.agentId, workspaceId: scope.workspaceId ?? null, authEpoch: scope.authEpoch, authorityRef: scope.authorityRef };
  }

  private evidenceSnapshot(evidence: MultiDomainObservationEvidence): Record<string, string | boolean> {
    return { id: evidence.id, sourceId: evidence.sourceId, reference: evidence.reference, sha256: evidence.sha256.toLowerCase(), originRole: evidence.originRole, verified: evidence.verified };
  }
}
