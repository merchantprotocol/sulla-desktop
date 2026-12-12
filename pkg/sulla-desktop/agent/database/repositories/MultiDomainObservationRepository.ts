// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { PostgresClient } from '../PostgresClient';
import type {
  MultiDomainObservationCommittedSource,
  MultiDomainObservationEnqueueResult,
  MultiDomainObservationProposal,
  MultiDomainObservationScopeGrant,
  MultiDomainObservationSourceRevocation,
} from '../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationJobRepository } from './MultiDomainObservationJobRepository';
import { MultiDomainObservationRepositoryError } from './MultiDomainObservationErrors';
import type {
  MultiDomainObservationApplyResult,
  MultiDomainObservationCheckpoint,
  MultiDomainObservationLease,
  MultiDomainObservationStoredProposal,
} from './MultiDomainObservationStorageContracts';

export { MultiDomainObservationRepositoryError } from './MultiDomainObservationErrors';
export type {
  MultiDomainObservationApplyResult,
  MultiDomainObservationCheckpoint,
  MultiDomainObservationLease,
  MultiDomainObservationStoredProposal,
} from './MultiDomainObservationStorageContracts';

interface ClaimRow {
  claim_id: string;
  head_revision_id: string | null;
  head_cursor: string | null;
}

interface SourceRow {
  source_id: string;
  actor_id: string;
  actor_label: string;
  committed_at: Date | string;
}

/** Public writer repository facade. Revision CAS, ordered history and revocation tombstones live here. */
export class MultiDomainObservationRepository {
  private readonly jobs: MultiDomainObservationJobRepository;

  constructor(
    private readonly database: PostgresClient,
    private readonly createId: () => string = randomUUID,
  ) {
    this.jobs = new MultiDomainObservationJobRepository(database, createId);
  }

  enqueue(source: MultiDomainObservationCommittedSource, sourceHash: string, ingestKey: string): Promise<MultiDomainObservationEnqueueResult> {
    return this.jobs.enqueue(source, sourceHash, ingestKey);
  }

  claimNext(workerId: string, leaseMs: number): Promise<MultiDomainObservationLease | null> {
    return this.jobs.claimNext(workerId, leaseMs);
  }

  renewLease(lease: MultiDomainObservationLease, leaseMs: number): Promise<boolean> {
    return this.jobs.renewLease(lease, leaseMs);
  }

  saveExtractionPlan(
    lease: MultiDomainObservationLease,
    extractorVersion: string,
    proposals: readonly MultiDomainObservationStoredProposal[],
  ): Promise<MultiDomainObservationCheckpoint> {
    return this.jobs.saveExtractionPlan(lease, extractorVersion, proposals);
  }

  complete(lease: MultiDomainObservationLease): Promise<{ status: 'completed' | 'no-op'; applied: number; ignored: number }> {
    return this.jobs.complete(lease);
  }

  fail(lease: MultiDomainObservationLease, options: { retryable: boolean; code: string; retryAt: Date }): Promise<'retry' | 'quarantined' | 'lease-lost'> {
    return this.jobs.fail(lease, options);
  }

  async headRevision(scope: MultiDomainObservationScopeGrant, domain: MultiDomainObservationProposal['domain'], claimIdentity: string): Promise<string | null> {
    const rows = await this.database.query<ClaimRow>(`
      SELECT claim_id::text AS claim_id, head_revision_id::text AS head_revision_id, head_cursor::text AS head_cursor
        FROM multi_domain_observation_claims
       WHERE subject_id=$1 AND agent_id=$2 AND workspace_id=$3 AND auth_epoch=$4 AND domain=$5 AND claim_identity=$6`,
    [scope.subjectId, scope.agentId, scope.workspaceId ?? '', scope.authEpoch, domain, claimIdentity]);
    return rows[0]?.head_revision_id ?? null;
  }

  async applyAndAdvance(
    lease: MultiDomainObservationLease,
    index: number,
    stored: MultiDomainObservationStoredProposal,
  ): Promise<MultiDomainObservationApplyResult> {
    return this.database.transaction(async(client: PoolClient) => {
      const job = await this.jobs.lockLease(client, lease);
      const checkpoint = this.jobs.checkpoint(job.checkpoint);
      const persisted = checkpoint.proposals?.[index];
      if (checkpoint.phase !== 'apply' || !persisted || persisted.revisionId !== stored.revisionId) {
        throw new Error('Observation proposal is not part of the durable extraction checkpoint');
      }
      if (index < checkpoint.nextIndex) return 'already-advanced';
      if (index !== checkpoint.nextIndex) throw new Error('Observation checkpoint cannot skip an unapplied proposal');
      const sourceRevoked = await client.query('SELECT 1 FROM multi_domain_observation_source_revocations WHERE source_id=$1', [lease.sourceId]);
      if (sourceRevoked.rows.length) throw new MultiDomainObservationRepositoryError('source_revoked', 'Committed source was revoked before proposal commit', false);

      const { proposal } = stored;
      const scope = proposal.scope;
      const workspaceId = scope.workspaceId ?? '';
      let claim = await this.lockClaim(client, scope, proposal, stored.claimIdentity);
      if (!claim) {
        await client.query(`
          INSERT INTO multi_domain_observation_claims
            (claim_id,claim_identity,domain,claim_subject,claim_predicate,subject_id,agent_id,workspace_id,auth_epoch)
          VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9) ON CONFLICT DO NOTHING`,
        [stored.claimId, stored.claimIdentity, proposal.domain, proposal.claimSubject.trim(), proposal.claimPredicate.trim(),
          scope.subjectId, scope.agentId, workspaceId, scope.authEpoch]);
        claim = await this.lockClaim(client, scope, proposal, stored.claimIdentity);
      }
      const current = claim;
      if (!current) throw new Error('Observation claim identity could not be resolved');
      if (current.head_revision_id !== stored.expectedHeadRevision) {
        await this.jobs.advanceJob(client, lease, checkpoint, index, 'conflict');
        return 'conflict';
      }
      if (proposal.operation === 'remove' && current.head_revision_id) {
        const head = await client.query<{ operation: string }>(
          'SELECT operation FROM multi_domain_observation_revisions WHERE revision_id=$1::uuid', [current.head_revision_id]);
        if (head.rows[0]?.operation === 'remove') {
          await this.jobs.advanceJob(client, lease, checkpoint, index, 'no-op');
          return 'no-op';
        }
      }

      const sourceResult = await client.query<SourceRow>(`
        SELECT source_id, actor_id, actor_label, committed_at
          FROM multi_domain_observation_sources WHERE source_id=$1`, [lease.sourceId]);
      const source = sourceResult.rows[0];
      if (!source) throw new MultiDomainObservationRepositoryError('source_missing', 'Durable source disappeared before observation commit', false);
      if (current.head_revision_id) {
        const previous = await client.query<{ source_id: string; committed_at: Date | string }>(`
          SELECT s.source_id, s.committed_at
            FROM multi_domain_observation_revisions r
            JOIN multi_domain_observation_sources s ON s.source_id=r.source_id
           WHERE r.revision_id=$1::uuid`, [current.head_revision_id]);
        const previousSource = previous.rows[0];
        if (previousSource && previousSource.source_id !== lease.sourceId &&
            new Date(source.committed_at).getTime() <= new Date(previousSource.committed_at).getTime()) {
          await this.jobs.advanceJob(client, lease, checkpoint, index, 'conflict');
          return 'conflict';
        }
      }

      const evidence = await client.query<{ evidence_id: string }>(`
        SELECT evidence_id FROM multi_domain_observation_evidence
         WHERE source_id=$1 AND evidence_id=ANY($2::text[]) AND origin_role='user' AND verified=TRUE`,
      [lease.sourceId, [...proposal.evidenceIds]]);
      if (new Set(evidence.rows.map(row => row.evidence_id)).size !== new Set(proposal.evidenceIds).size) {
        throw new MultiDomainObservationRepositoryError('evidence_missing', 'Proposal evidence is missing or not verified for this source', false);
      }
      const seen = await client.query<{ evidence_id: string }>(`
        SELECT evidence_id FROM multi_domain_observation_claim_evidence
         WHERE claim_id=$1::uuid AND source_id=$2 AND evidence_id=ANY($3::text[])`,
      [current.claim_id, lease.sourceId, [...proposal.evidenceIds]]);
      if (seen.rows.length === proposal.evidenceIds.length) {
        await this.jobs.advanceJob(client, lease, checkpoint, index, 'no-op');
        return 'no-op';
      }

      const nextCursor = await this.nextCursor(client);
      await client.query(`
        INSERT INTO multi_domain_observation_revisions
          (revision_id,claim_id,operation,domain,statement,priority,occurred_at,actor_id,actor_label,
           scope_context,context,assertion,provenance,source_id,expected_head_revision_id,change_cursor)
        VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::uuid,$16::bigint)`,
      [stored.revisionId, current.claim_id, proposal.operation, proposal.domain, proposal.statement, proposal.priority,
        source.committed_at, source.actor_id, source.actor_label,
        JSON.stringify({ subjectId: scope.subjectId, agentId: scope.agentId, workspaceId: scope.workspaceId ?? null, authEpoch: scope.authEpoch, authorityRef: scope.authorityRef }),
        proposal.context.trim(), proposal.assertion, proposal.provenance.trim(), lease.sourceId, stored.expectedHeadRevision, nextCursor]);
      await this.linkEvidence(client, current.claim_id, stored.revisionId, lease.sourceId, proposal.evidenceIds);
      await client.query(`
        INSERT INTO multi_domain_observation_changes
          (cursor,claim_id,revision_id,operation,subject_id,agent_id,workspace_id,auth_epoch)
        VALUES ($1::bigint,$2::uuid,$3::uuid,$4,$5,$6,$7,$8)`,
      [nextCursor, current.claim_id, stored.revisionId, proposal.operation, scope.subjectId, scope.agentId, workspaceId, scope.authEpoch]);
      const updated = await client.query<{ claim_id: string }>(`
        UPDATE multi_domain_observation_claims SET head_revision_id=$2::uuid, head_cursor=$3::bigint
         WHERE claim_id=$1::uuid AND head_revision_id IS NOT DISTINCT FROM $4::uuid
         RETURNING claim_id::text AS claim_id`, [current.claim_id, stored.revisionId, nextCursor, stored.expectedHeadRevision]);
      if (!updated.rows.length) throw new MultiDomainObservationRepositoryError('expected_head_conflict', 'Observation expected-head compare-and-set failed', true);
      await this.jobs.advanceJob(client, lease, checkpoint, index, 'applied');
      return 'applied';
    });
  }

  async revokeSource(revocation: MultiDomainObservationSourceRevocation): Promise<{ duplicate: boolean; tombstones: number }> {
    return this.database.transaction(async(client: PoolClient) => {
      const source = await client.query('SELECT source_id FROM multi_domain_observation_sources WHERE source_id=$1 FOR UPDATE', [revocation.sourceId]);
      if (!source.rows[0]) throw new MultiDomainObservationRepositoryError('source_missing', 'Cannot revoke an unknown durable source', false);
      const recorded = await client.query(`
        INSERT INTO multi_domain_observation_source_revocations (source_id,revocation_id,actor_id,reason,occurred_at)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (source_id) DO NOTHING RETURNING source_id`,
      [revocation.sourceId, revocation.revocationId, revocation.actorId, revocation.reason, revocation.occurredAt]);
      if (!recorded.rows.length) return { duplicate: true, tombstones: 0 };
      await client.query(`UPDATE multi_domain_observation_jobs SET status='quarantined', lease_owner=NULL, lease_token=NULL,
        lease_until=NULL, last_error_code='source_revoked', updated_at=now()
        WHERE source_id=$1 AND status IN ('queued','retry','leased')`, [revocation.sourceId]);
      const claims = await client.query<ClaimRow & { domain: string; subject_id: string; agent_id: string; workspace_id: string; auth_epoch: string }>(`
        SELECT c.claim_id::text AS claim_id, c.head_revision_id::text AS head_revision_id,
               c.head_cursor::text AS head_cursor, c.domain, c.subject_id, c.agent_id, c.workspace_id, c.auth_epoch
          FROM multi_domain_observation_claims c
         WHERE c.head_revision_id IS NOT NULL
           AND EXISTS (SELECT 1 FROM multi_domain_observation_revision_evidence re
                        WHERE re.revision_id=c.head_revision_id AND re.source_id=$1)
           AND EXISTS (SELECT 1 FROM multi_domain_observation_revisions r
                        WHERE r.revision_id=c.head_revision_id AND r.operation='upsert')
         ORDER BY c.claim_id FOR UPDATE OF c`, [revocation.sourceId]);
      let tombstones = 0;
      for (const claim of claims.rows) {
        const cursor = await this.nextCursor(client);
        const revisionId = this.createId();
        await client.query(`
          INSERT INTO multi_domain_observation_revisions
            (revision_id,claim_id,operation,domain,statement,priority,occurred_at,actor_id,actor_label,
             scope_context,context,assertion,provenance,source_id,expected_head_revision_id,change_cursor)
          VALUES ($1::uuid,$2::uuid,'remove',$3,NULL,FALSE,$4,$5,$5,$6,$7,'retirement',$8,$9,$10::uuid,$11::bigint)`,
        [revisionId, claim.claim_id, claim.domain, revocation.occurredAt, revocation.actorId,
          JSON.stringify({ subjectId: claim.subject_id, agentId: claim.agent_id, workspaceId: claim.workspace_id, authEpoch: claim.auth_epoch }),
          revocation.reason, JSON.stringify({ kind: 'source_revocation', sourceId: revocation.sourceId, revocationId: revocation.revocationId }),
          revocation.sourceId, claim.head_revision_id, cursor]);
        await client.query(`INSERT INTO multi_domain_observation_changes
          (cursor,claim_id,revision_id,operation,subject_id,agent_id,workspace_id,auth_epoch)
          VALUES ($1::bigint,$2::uuid,$3::uuid,'remove',$4,$5,$6,$7)`,
        [cursor, claim.claim_id, revisionId, claim.subject_id, claim.agent_id, claim.workspace_id, claim.auth_epoch]);
        const updated = await client.query(`UPDATE multi_domain_observation_claims SET head_revision_id=$2::uuid, head_cursor=$3::bigint
          WHERE claim_id=$1::uuid AND head_revision_id=$4::uuid RETURNING claim_id`,
        [claim.claim_id, revisionId, cursor, claim.head_revision_id]);
        if (!updated.rows.length) throw new MultiDomainObservationRepositoryError('revocation_head_conflict', 'Source-revocation tombstone lost its expected head', true);
        tombstones++;
      }
      return { duplicate: false, tombstones };
    });
  }

  private async lockClaim(
    client: PoolClient,
    scope: MultiDomainObservationScopeGrant,
    proposal: MultiDomainObservationProposal,
    claimIdentity: string,
  ): Promise<ClaimRow | null> {
    const rows = await client.query<ClaimRow>(`
      SELECT claim_id::text AS claim_id, head_revision_id::text AS head_revision_id, head_cursor::text AS head_cursor
        FROM multi_domain_observation_claims
       WHERE subject_id=$1 AND agent_id=$2 AND workspace_id=$3 AND domain=$4 AND claim_identity=$5
         AND auth_epoch=$6
       FOR UPDATE`, [scope.subjectId, scope.agentId, scope.workspaceId ?? '', proposal.domain, claimIdentity, scope.authEpoch]);
    return rows.rows[0] ?? null;
  }

  private async linkEvidence(client: PoolClient, claimId: string, revisionId: string, sourceId: string, ids: readonly string[]): Promise<void> {
    await client.query(`
      INSERT INTO multi_domain_observation_claim_evidence (claim_id,source_id,evidence_id,first_revision_id)
      SELECT $1::uuid, evidence.source_id, evidence.evidence_id, $4::uuid
        FROM multi_domain_observation_evidence evidence
       WHERE evidence.source_id=$2 AND evidence.evidence_id=ANY($3::text[])
      ON CONFLICT (claim_id,source_id,evidence_id) DO NOTHING`, [claimId, sourceId, [...ids], revisionId]);
    await client.query(`
      INSERT INTO multi_domain_observation_revision_evidence (revision_id,source_id,evidence_id)
      SELECT $1::uuid, evidence.source_id, evidence.evidence_id
        FROM multi_domain_observation_evidence evidence
       WHERE evidence.source_id=$2 AND evidence.evidence_id=ANY($3::text[])
      ON CONFLICT DO NOTHING`, [revisionId, sourceId, [...ids]]);
  }

  private async nextCursor(client: PoolClient): Promise<string> {
    const clock = await client.query<{ cursor: string }>(
      'SELECT cursor::text AS cursor FROM multi_domain_observation_clock WHERE singleton=TRUE FOR UPDATE');
    if (!clock.rows[0]) throw new MultiDomainObservationRepositoryError('migration_missing', 'Multi-domain observation storage has not been migrated', false);
    const next = (BigInt(clock.rows[0].cursor) + 1n).toString();
    await client.query('UPDATE multi_domain_observation_clock SET cursor=$1::bigint WHERE singleton=TRUE', [next]);
    return next;
  }
}
