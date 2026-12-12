// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { PostgresClient } from '../PostgresClient';
import type { MultiDomainObservationSourceRevocation } from '../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationRepositoryError } from './MultiDomainObservationErrors';

interface RevocableClaimRow {
  claim_id: string;
  head_revision_id: string;
  head_cursor: string;
  claim_subject: string;
  claim_predicate: string;
  domain: string;
  subject_id: string;
  agent_id: string;
  workspace_id: string;
  auth_epoch: string;
  authority_ref: string;
  grant_fence: string;
}

/** Records source revocations first, then appends CAS tombstones for dependent current heads. */
export class MultiDomainObservationSourceRevocationRepository {
  constructor(
    private readonly database: PostgresClient,
    private readonly createId: () => string = randomUUID,
  ) {}

  async revokeSource(revocation: MultiDomainObservationSourceRevocation): Promise<{ duplicate: boolean; tombstones: number }> {
    return this.database.transaction(async(client: PoolClient) => {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [revocation.sourceId]);
      await client.query(`SELECT job_id FROM multi_domain_observation_jobs
        WHERE source_id=$1 AND status IN ('queued','retry','leased') ORDER BY job_id FOR UPDATE`, [revocation.sourceId]);
      await client.query('SELECT source_id FROM multi_domain_observation_sources WHERE source_id=$1 FOR UPDATE', [revocation.sourceId]);
      const recorded = await client.query(`
        INSERT INTO multi_domain_observation_source_revocations (source_id,revocation_id,actor_id,reason,occurred_at)
        VALUES ($1,$2,$3,$4,$5) ON CONFLICT (source_id) DO NOTHING RETURNING source_id`,
      [revocation.sourceId, revocation.revocationId, revocation.actorId, revocation.reason, revocation.occurredAt]);
      if (!recorded.rows.length) return { duplicate: true, tombstones: 0 };
      await client.query(`UPDATE multi_domain_observation_jobs SET status='quarantined', lease_owner=NULL, lease_token=NULL,
        lease_until=NULL, last_error_code='source_revoked', updated_at=now()
        WHERE source_id=$1 AND status IN ('queued','retry','leased')`, [revocation.sourceId]);
      const claims = await client.query<RevocableClaimRow>(`
        SELECT c.claim_id::text AS claim_id, c.head_revision_id::text AS head_revision_id,
               c.head_cursor::text AS head_cursor, c.claim_subject, c.claim_predicate,
               c.domain, c.subject_id, c.agent_id, c.workspace_id, c.auth_epoch, c.authority_ref, c.grant_fence::text AS grant_fence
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
             scope_context,context,disposition,provenance,source_id,expected_head_revision_id,change_cursor)
          VALUES ($1::uuid,$2::uuid,'remove',$3,NULL,FALSE,$4,$5,$5,$6,$7,'retirement',$8,$9,$10::uuid,$11::bigint)`,
        [revisionId, claim.claim_id, claim.domain, revocation.occurredAt, revocation.actorId,
          JSON.stringify({ subjectId: claim.subject_id, agentId: claim.agent_id, workspaceId: claim.workspace_id, authEpoch: claim.auth_epoch, authorityRef: claim.authority_ref, grantFence: claim.grant_fence }),
          revocation.reason, JSON.stringify({ kind: 'source_revocation', sourceId: revocation.sourceId, revocationId: revocation.revocationId }),
          revocation.sourceId, claim.head_revision_id, cursor]);
        await client.query(`INSERT INTO multi_domain_observation_changes
          (cursor,claim_id,revision_id,operation,subject_id,agent_id,workspace_id,auth_epoch,authority_ref,grant_fence)
          VALUES ($1::bigint,$2::uuid,$3::uuid,'remove',$4,$5,$6,$7,$8,$9::bigint)`,
        [cursor, claim.claim_id, revisionId, claim.subject_id, claim.agent_id, claim.workspace_id, claim.auth_epoch, claim.authority_ref, claim.grant_fence]);
        const updated = await client.query(`UPDATE multi_domain_observation_claims SET head_revision_id=$2::uuid, head_cursor=$3::bigint
          WHERE claim_id=$1::uuid AND head_revision_id=$4::uuid RETURNING claim_id`,
        [claim.claim_id, revisionId, cursor, claim.head_revision_id]);
        if (!updated.rows.length) throw new MultiDomainObservationRepositoryError('revocation_head_conflict', 'Source-revocation tombstone lost its expected head', true);
        tombstones++;
      }
      return { duplicate: false, tombstones };
    });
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
