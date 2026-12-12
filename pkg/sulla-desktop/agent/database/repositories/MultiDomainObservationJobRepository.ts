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
import { MultiDomainObservationCheckpointParser } from './MultiDomainObservationCheckpointParser';
import { MultiDomainObservationScopeGrantRepository } from './MultiDomainObservationScopeGrantRepository';
import type {
  MultiDomainObservationCheckpoint,
  MultiDomainObservationLease,
  MultiDomainObservationLockedJob,
  MultiDomainObservationStoredProposal,
} from './MultiDomainObservationStorageContracts';

/** Durable source manifest, idempotent queue, checkpoint, lease and retry operations. */
export class MultiDomainObservationJobRepository {
  static readonly MAX_ATTEMPTS = 5;
  static readonly MAX_SCOPE_GRANTS = 32;

  constructor(
    private readonly database: PostgresClient,
    private readonly createId: () => string = randomUUID,
    private readonly scopeGrants: MultiDomainObservationScopeGrantRepository = new MultiDomainObservationScopeGrantRepository(database),
    private readonly checkpointParser: MultiDomainObservationCheckpointParser = new MultiDomainObservationCheckpointParser(),
  ) {}

  async enqueue(source: MultiDomainObservationCommittedSource, sourceHash: string, ingestKey: string): Promise<MultiDomainObservationEnqueueResult> {
    const normalizedIngestKey = ingestKey.trim();
    if (!normalizedIngestKey || normalizedIngestKey.length > 500) throw new Error('A bounded ingest key is required');
    if (!Array.isArray(source.scopes) || source.scopes.length === 0 || source.scopes.length > MultiDomainObservationJobRepository.MAX_SCOPE_GRANTS) {
      throw new MultiDomainObservationRepositoryError('authority_missing', 'A source must carry a bounded current durable grant set', false);
    }
    const authorityRefs = source.scopes.map(scope => typeof scope?.authorityRef === 'string' ? scope.authorityRef : '');
    if (authorityRefs.some(authorityRef => !authorityRef.trim() || authorityRef.length > 500) ||
      new Set(authorityRefs).size !== authorityRefs.length) {
      throw new MultiDomainObservationRepositoryError('authority_missing', 'A source must carry unique bounded durable grant references', false);
    }
    return this.database.transaction(async(client: PoolClient) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [source.sourceId]);
      const revoked = await client.query('SELECT 1 FROM multi_domain_observation_source_revocations WHERE source_id=$1', [source.sourceId]);
      if (revoked.rows.length) throw new MultiDomainObservationRepositoryError('source_revoked', 'A revoked source cannot be enqueued again', false);
      const scopes = [...source.scopes].sort((left, right) => left.authorityRef.localeCompare(right.authorityRef));
      for (const scope of scopes) {
        const current = await this.scopeGrants.lockCurrentGrant(client, scope.authorityRef);
        if (!current || !this.sameScopeGrant(current, scope)) {
          throw new MultiDomainObservationRepositoryError('authority_missing', 'A source must match every current durable grant before enqueue', false);
        }
      }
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
      await client.query(`UPDATE multi_domain_observation_jobs
        SET status='quarantined', lease_owner=NULL, lease_token=NULL, lease_until=NULL,
            last_error_code='lease_expired_max_attempts', updated_at=now()
        WHERE status='leased' AND lease_until <= now() AND attempt_count >= $1`,
      [MultiDomainObservationJobRepository.MAX_ATTEMPTS]);
      await client.query(`UPDATE multi_domain_observation_jobs
        SET status='quarantined', lease_owner=NULL, lease_token=NULL, lease_until=NULL,
            last_error_code='attempt_limit_reached', updated_at=now()
        WHERE status IN ('queued','retry') AND attempt_count >= $1`,
      [MultiDomainObservationJobRepository.MAX_ATTEMPTS]);
      const found = await client.query<MultiDomainObservationLockedJob>(`
        SELECT j.job_id::text AS job_id, j.source_id, j.ingest_key, j.status, j.attempt_count,
               j.fence::text AS fence, j.checkpoint, j.applied_count, j.ignored_count,
               j.lease_owner, j.lease_token::text AS lease_token, s.manifest_hash AS source_hash
          FROM multi_domain_observation_jobs j
          JOIN multi_domain_observation_sources s ON s.source_id = j.source_id
         WHERE ((j.status IN ('queued','retry') AND j.next_attempt_at <= now())
            OR (j.status = 'leased' AND j.lease_until <= now()))
           AND j.attempt_count < $1
         ORDER BY j.next_attempt_at, j.created_at, j.job_id
         FOR UPDATE OF j SKIP LOCKED LIMIT 1`, [MultiDomainObservationJobRepository.MAX_ATTEMPTS]);
      const job = found.rows[0];
      if (!job) return null;
      let checkpoint: MultiDomainObservationCheckpoint;
      try {
        checkpoint = this.checkpoint(job.checkpoint);
      } catch {
        await client.query(`UPDATE multi_domain_observation_jobs
          SET status='quarantined', lease_owner=NULL, lease_token=NULL, lease_until=NULL,
              last_error_code='checkpoint_invalid', updated_at=now()
          WHERE job_id=$1`, [job.job_id]);
        return null;
      }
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
        attemptCount: row.attempt_count, leaseOwner: workerId, leaseToken, fence: String(row.fence), checkpoint,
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
      await this.assertSourceGrantsCurrent(client, job.source_id, job.source_hash);
      const checkpoint = this.checkpoint(job.checkpoint);
      if (checkpoint.phase === 'apply') return checkpoint;
      if (typeof extractorVersion !== 'string' || !extractorVersion.trim() || extractorVersion.length > 200) {
        throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Extractor version must be bounded text', false);
      }
      const next = this.checkpoint({ phase: 'apply', nextIndex: 0, extractorVersion, proposals });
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
    return this.checkpointParser.parse(value);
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
    return {
      subjectId: scope.subjectId,
      agentId: scope.agentId,
      workspaceId: scope.workspaceId ?? null,
      authEpoch: scope.authEpoch,
      authorityRef: scope.authorityRef,
      grantFence: scope.grantFence,
    };
  }

  private evidenceSnapshot(evidence: MultiDomainObservationEvidence): Record<string, string | boolean> {
    return { id: evidence.id, sourceId: evidence.sourceId, reference: evidence.reference, sha256: evidence.sha256.toLowerCase(), originRole: evidence.originRole, verified: evidence.verified };
  }

  private async assertSourceGrantsCurrent(client: PoolClient, sourceId: string, expectedSourceHash: string): Promise<void> {
    const result = await client.query<{ scope_manifest: unknown; manifest_hash: string }>(`
      SELECT scope_manifest, manifest_hash FROM multi_domain_observation_sources WHERE source_id=$1 FOR SHARE`, [sourceId]);
    const row = result.rows[0];
    if (!row) throw new MultiDomainObservationRepositoryError('source_missing', 'Durable source is unavailable', false);
    if (row.manifest_hash !== expectedSourceHash) throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Locked source manifest changed', false);
    const scopes = this.sourceScopes(row.scope_manifest).sort((left, right) => left.authorityRef.localeCompare(right.authorityRef));
    for (const scope of scopes) {
      const current = await this.scopeGrants.lockCurrentGrant(client, scope.authorityRef);
      if (!current || !this.sameScopeGrant(current, scope)) {
        throw new MultiDomainObservationRepositoryError('authority_missing', 'Source no longer matches a current durable grant', false);
      }
    }
  }

  private sourceScopes(value: unknown): MultiDomainObservationScopeGrant[] {
    let parsed: unknown;
    try {
      parsed = typeof value === 'string' ? JSON.parse(value) : value;
    } catch {
      throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Persisted source scope manifest is malformed', false);
    }
    if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > 32) {
      throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Persisted source scope manifest is missing', false);
    }
    return parsed.map(item => this.checkpointParser.parseScopeGrant(item));
  }

  private sameScopeGrant(left: MultiDomainObservationScopeGrant, right: MultiDomainObservationScopeGrant): boolean {
    return left.subjectId === right.subjectId && left.agentId === right.agentId &&
      (left.workspaceId ?? '') === (right.workspaceId ?? '') && left.authEpoch === right.authEpoch &&
      left.authorityRef === right.authorityRef && left.grantFence === right.grantFence;
  }


}
