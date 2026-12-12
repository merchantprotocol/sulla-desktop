// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash, randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { PostgresClient } from '../PostgresClient';
import type {
  MultiDomainObservationCommittedSource,
  MultiDomainObservationEnqueueResult,
  MultiDomainObservationProposal,
  MultiDomainObservationScopeGrant,
  MultiDomainObservationScopeGrantInput,
  MultiDomainObservationScopeGrantPort,
  MultiDomainObservationScopeGrantRevocation,
  MultiDomainObservationSourceRevocation,
} from '../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationJobRepository } from './MultiDomainObservationJobRepository';
import { MultiDomainObservationRepositoryError } from './MultiDomainObservationErrors';
import { MultiDomainObservationScopeGrantRepository } from './MultiDomainObservationScopeGrantRepository';
import { MultiDomainObservationSourceRevocationRepository } from './MultiDomainObservationSourceRevocationRepository';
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
  claim_subject: string;
  claim_predicate: string;
  head_revision_id: string | null;
  head_cursor: string | null;
}

interface SourceRow {
  source_id: string;
  source_kind: string;
  manifest_hash: string;
  scope_manifest: unknown;
  actor_id: string;
  actor_label: string;
  committed_at: Date | string;
}

interface HeadRevisionRow {
  operation: 'upsert' | 'remove';
  domain: MultiDomainObservationProposal['domain'];
  statement: string | null;
  priority: boolean;
  context: string;
  provenance: string;
}

/** Public writer repository facade. Revision CAS, ordered history and revocation tombstones live here. */
export class MultiDomainObservationRepository implements MultiDomainObservationScopeGrantPort {
  private readonly jobs: MultiDomainObservationJobRepository;
  private readonly scopeGrants: MultiDomainObservationScopeGrantRepository;
  private readonly sourceRevocations: MultiDomainObservationSourceRevocationRepository;

  constructor(
    private readonly database: PostgresClient,
    private readonly createId: () => string = randomUUID,
    scopeGrants?: MultiDomainObservationScopeGrantRepository,
  ) {
    this.scopeGrants = scopeGrants ?? new MultiDomainObservationScopeGrantRepository(database);
    this.jobs = new MultiDomainObservationJobRepository(database, createId, this.scopeGrants);
    this.sourceRevocations = new MultiDomainObservationSourceRevocationRepository(database, createId);
  }

  establishCurrentGrant(input: MultiDomainObservationScopeGrantInput): Promise<MultiDomainObservationScopeGrant> {
    return this.scopeGrants.establishCurrentGrant(input);
  }

  revokeCurrentGrant(revocation: MultiDomainObservationScopeGrantRevocation): Promise<{ duplicate: boolean; grantFence: string }> {
    return this.scopeGrants.revokeCurrentGrant(revocation);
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
       WHERE subject_id=$1 AND agent_id=$2 AND workspace_id=$3 AND auth_epoch=$4 AND authority_ref=$5 AND grant_fence=$6
         AND domain=$7 AND claim_identity=$8`,
    [scope.subjectId, scope.agentId, scope.workspaceId ?? '', scope.authEpoch, scope.authorityRef, scope.grantFence, domain, claimIdentity]);
    return rows[0]?.head_revision_id ?? null;
  }

  async applyAndAdvance(
    lease: MultiDomainObservationLease,
    index: number,
  ): Promise<MultiDomainObservationApplyResult> {
    return this.database.transaction(async(client: PoolClient) => {
      const job = await this.jobs.lockLease(client, lease);
      const checkpoint = this.jobs.checkpoint(job.checkpoint);
      const stored = checkpoint.phase === 'apply' ? checkpoint.proposals?.[index] : undefined;
      if (!stored) throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Observation proposal is not part of the durable checkpoint', false);
      if (index < checkpoint.nextIndex) return 'already-advanced';
      if (index !== checkpoint.nextIndex) throw new Error('Observation checkpoint cannot skip an unapplied proposal');
      const sourceResult = await client.query<SourceRow>(`
        SELECT source_id, source_kind, manifest_hash, scope_manifest, actor_id, actor_label, committed_at
          FROM multi_domain_observation_sources WHERE source_id=$1 FOR SHARE`, [job.source_id]);
      const source = sourceResult.rows[0];
      if (!source || source.manifest_hash !== job.source_hash) {
        throw new MultiDomainObservationRepositoryError('source_missing', 'Locked durable source is unavailable or changed', false);
      }
      const sourceRevoked = await client.query('SELECT 1 FROM multi_domain_observation_source_revocations WHERE source_id=$1', [job.source_id]);
      if (sourceRevoked.rows.length) throw new MultiDomainObservationRepositoryError('source_revoked', 'Committed source was revoked before proposal commit', false);

      const proposal = stored.proposal;
      const persistedGrant = this.sourceScopes(source.scope_manifest).find(scope => scope.authorityRef === proposal.scope.authorityRef);
      if (!persistedGrant || !this.sameScopeGrant(persistedGrant, proposal.scope)) {
        throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Proposal grant does not match the locked source manifest', false);
      }
      const scope = await this.scopeGrants.lockCurrentGrant(client, persistedGrant.authorityRef);
      if (!scope || !this.sameScopeGrant(scope, persistedGrant)) {
        throw new MultiDomainObservationRepositoryError('authority_revoked', 'Observation scope grant is no longer current', false);
      }
      if (this.claimIdentity(proposal) !== stored.claimIdentity) {
        throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Stored claim identity does not match its proposal', false);
      }
      if (proposal.disposition !== 'support' && stored.expectedHeadRevision !== proposal.targetRevisionId) {
        throw new MultiDomainObservationRepositoryError('checkpoint_invalid', 'Correction or retirement CAS does not match its exact target', false);
      }
      const workspaceId = scope.workspaceId ?? '';
      let claim = await this.lockClaim(client, scope, proposal, stored.claimIdentity);
      if (!claim) {
        if (proposal.disposition !== 'support' || stored.expectedHeadRevision !== null) {
          await this.jobs.advanceJob(client, lease, checkpoint, index, 'conflict');
          return 'conflict';
        }
        await client.query(`
          INSERT INTO multi_domain_observation_claims
            (claim_id,claim_identity,domain,claim_subject,claim_predicate,subject_id,agent_id,workspace_id,auth_epoch,authority_ref,grant_fence)
          VALUES ($1::uuid,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::bigint) ON CONFLICT DO NOTHING`,
        [stored.claimId, stored.claimIdentity, proposal.domain, proposal.claimSubject.trim(), proposal.claimPredicate.trim(),
          scope.subjectId, scope.agentId, workspaceId, scope.authEpoch, scope.authorityRef, scope.grantFence]);
        claim = await this.lockClaim(client, scope, proposal, stored.claimIdentity);
      }
      const current = claim;
      if (!current) throw new Error('Observation claim identity could not be resolved');
      let expectedHeadRevision = stored.expectedHeadRevision;
      let head: HeadRevisionRow | undefined;
      if (current.head_revision_id) {
        const headResult = await client.query<HeadRevisionRow>(`
          SELECT operation, domain, statement, priority, context, provenance
            FROM multi_domain_observation_revisions WHERE revision_id=$1::uuid`, [current.head_revision_id]);
        head = headResult.rows[0];
      }
      if (proposal.disposition === 'support') {
        if (current.head_revision_id) {
          if (!head || !this.isEquivalentSupport(current, head, proposal)) {
            await this.jobs.advanceJob(client, lease, checkpoint, index, 'conflict');
            return 'conflict';
          }
          expectedHeadRevision = current.head_revision_id;
        } else if (stored.expectedHeadRevision !== null) {
          await this.jobs.advanceJob(client, lease, checkpoint, index, 'conflict');
          return 'conflict';
        }
      } else if (current.head_revision_id !== stored.expectedHeadRevision || !head || head.operation !== 'upsert') {
        await this.jobs.advanceJob(client, lease, checkpoint, index, 'conflict');
        return 'conflict';
      }

      if (proposal.disposition !== 'support' && current.head_revision_id) {
        const previous = await client.query<{ source_id: string; committed_at: Date | string }>(`
          SELECT s.source_id, s.committed_at
            FROM multi_domain_observation_revisions r
            JOIN multi_domain_observation_sources s ON s.source_id=r.source_id
           WHERE r.revision_id=$1::uuid`, [current.head_revision_id]);
        const previousSource = previous.rows[0];
        if (previousSource && previousSource.source_id !== job.source_id &&
            new Date(source.committed_at).getTime() <= new Date(previousSource.committed_at).getTime()) {
          await this.jobs.advanceJob(client, lease, checkpoint, index, 'conflict');
          return 'conflict';
        }
      }

      const evidence = await client.query<{ evidence_id: string }>(`
        SELECT evidence_id FROM multi_domain_observation_evidence
         WHERE source_id=$1 AND evidence_id=ANY($2::text[]) AND origin_role='user' AND verified=TRUE`,
      [job.source_id, [...proposal.evidenceIds]]);
      if (new Set(evidence.rows.map(row => row.evidence_id)).size !== new Set(proposal.evidenceIds).size) {
        throw new MultiDomainObservationRepositoryError('evidence_missing', 'Proposal evidence is missing or not verified for this source', false);
      }
      const seen = await client.query<{ evidence_id: string }>(`
        SELECT evidence_id FROM multi_domain_observation_claim_evidence
         WHERE claim_id=$1::uuid AND source_id=$2 AND evidence_id=ANY($3::text[])`,
      [current.claim_id, job.source_id, [...proposal.evidenceIds]]);
      if (proposal.disposition === 'support' && seen.rows.length === proposal.evidenceIds.length) {
        await this.jobs.advanceJob(client, lease, checkpoint, index, 'no-op');
        return 'no-op';
      }

      const nextCursor = await this.nextCursor(client);
      await client.query(`
        INSERT INTO multi_domain_observation_revisions
          (revision_id,claim_id,operation,domain,statement,priority,occurred_at,actor_id,actor_label,
           scope_context,context,disposition,provenance,source_id,expected_head_revision_id,change_cursor)
        VALUES ($1::uuid,$2::uuid,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15::uuid,$16::bigint)`,
      [stored.revisionId, current.claim_id, proposal.operation, proposal.domain, proposal.statement, proposal.priority,
        source.committed_at, source.actor_id, source.actor_label,
        JSON.stringify({ subjectId: scope.subjectId, agentId: scope.agentId, workspaceId: scope.workspaceId ?? null, authEpoch: scope.authEpoch, authorityRef: scope.authorityRef, grantFence: scope.grantFence }),
        proposal.context.trim(), proposal.disposition, proposal.provenance.trim(), job.source_id, expectedHeadRevision, nextCursor]);
      await this.linkEvidence(client, current.claim_id, stored.revisionId, job.source_id, proposal.evidenceIds);
      await client.query(`
        INSERT INTO multi_domain_observation_changes
          (cursor,claim_id,revision_id,operation,subject_id,agent_id,workspace_id,auth_epoch,authority_ref,grant_fence)
        VALUES ($1::bigint,$2::uuid,$3::uuid,$4,$5,$6,$7,$8,$9,$10::bigint)`,
      [nextCursor, current.claim_id, stored.revisionId, proposal.operation, scope.subjectId, scope.agentId, workspaceId, scope.authEpoch, scope.authorityRef, scope.grantFence]);
      const updated = await client.query<{ claim_id: string }>(`
        UPDATE multi_domain_observation_claims SET head_revision_id=$2::uuid, head_cursor=$3::bigint
         WHERE claim_id=$1::uuid AND head_revision_id IS NOT DISTINCT FROM $4::uuid
         RETURNING claim_id::text AS claim_id`, [current.claim_id, stored.revisionId, nextCursor, expectedHeadRevision]);
      if (!updated.rows.length) throw new MultiDomainObservationRepositoryError('expected_head_conflict', 'Observation expected-head compare-and-set failed', true);
      await this.jobs.advanceJob(client, lease, checkpoint, index, 'applied');
      return 'applied';
    });
  }

  revokeSource(revocation: MultiDomainObservationSourceRevocation): Promise<{ duplicate: boolean; tombstones: number }> {
    return this.sourceRevocations.revokeSource(revocation);
  }

  private async lockClaim(
    client: PoolClient,
    scope: MultiDomainObservationScopeGrant,
    proposal: MultiDomainObservationProposal,
    claimIdentity: string,
  ): Promise<ClaimRow | null> {
    const rows = await client.query<ClaimRow>(`
      SELECT claim_id::text AS claim_id, claim_subject, claim_predicate,
             head_revision_id::text AS head_revision_id, head_cursor::text AS head_cursor
        FROM multi_domain_observation_claims
       WHERE subject_id=$1 AND agent_id=$2 AND workspace_id=$3 AND auth_epoch=$4
         AND authority_ref=$5 AND grant_fence=$6 AND domain=$7 AND claim_identity=$8
       FOR UPDATE`, [scope.subjectId, scope.agentId, scope.workspaceId ?? '', scope.authEpoch,
      scope.authorityRef, scope.grantFence, proposal.domain, claimIdentity]);
    return rows.rows[0] ?? null;
  }

  private isEquivalentSupport(claim: ClaimRow, head: HeadRevisionRow, proposal: MultiDomainObservationProposal): boolean {
    return head.operation === 'upsert' && head.domain === proposal.domain &&
      claim.claim_subject.trim() === proposal.claimSubject.trim() &&
      claim.claim_predicate.trim() === proposal.claimPredicate.trim() &&
      head.statement === proposal.statement && head.priority === proposal.priority &&
      head.context === proposal.context.trim() && head.provenance === proposal.provenance.trim();
  }

  private claimIdentity(proposal: MultiDomainObservationProposal): string {
    return createHash('sha256').update(JSON.stringify([
      proposal.scope.subjectId,
      proposal.scope.agentId,
      proposal.scope.workspaceId ?? '',
      proposal.scope.authEpoch,
      proposal.scope.authorityRef,
      proposal.scope.grantFence,
      proposal.domain,
      proposal.claimSubject.normalize('NFKC').trim().toLowerCase(),
      proposal.claimPredicate.normalize('NFKC').trim().toLowerCase(),
    ])).digest('hex');
  }

  private sameScopeGrant(left: MultiDomainObservationScopeGrant, right: MultiDomainObservationScopeGrant): boolean {
    return left.subjectId === right.subjectId && left.agentId === right.agentId &&
      (left.workspaceId ?? '') === (right.workspaceId ?? '') && left.authEpoch === right.authEpoch &&
      left.authorityRef === right.authorityRef && left.grantFence === right.grantFence;
  }

  private sourceScopes(value: unknown): MultiDomainObservationScopeGrant[] {
    let parsed: unknown;
    try {
      parsed = typeof value === 'string' ? JSON.parse(value) : value;
    } catch {
      throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Locked source scope manifest is malformed', false);
    }
    if (!Array.isArray(parsed) || !parsed.length || parsed.length > 32) {
      throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Locked source scope manifest is missing', false);
    }
    const scopes = parsed.map(item => {
      if (typeof item !== 'object' || item === null || Array.isArray(item)) {
        throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Locked source grant is malformed', false);
      }
      const record = item as Record<string, unknown>;
      const text = (field: unknown): string => {
        if (typeof field !== 'string' || !field.trim() || field.length > 500) {
          throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Locked source grant field is malformed', false);
        }
        return field;
      };
      const workspaceId = record.workspaceId === null || record.workspaceId === undefined ? undefined : text(record.workspaceId);
      const grantFence = text(record.grantFence);
      if (!/^[1-9][0-9]*$/.test(grantFence)) throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Locked source grant fence is malformed', false);
      return {
        subjectId: text(record.subjectId),
        agentId: text(record.agentId),
        ...(workspaceId === undefined ? {} : { workspaceId }),
        authEpoch: text(record.authEpoch),
        authorityRef: text(record.authorityRef),
        grantFence,
      };
    });
    if (new Set(scopes.map(scope => scope.authorityRef)).size !== scopes.length) {
      throw new MultiDomainObservationRepositoryError('source_manifest_conflict', 'Locked source grants contain duplicate references', false);
    }
    return scopes;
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
