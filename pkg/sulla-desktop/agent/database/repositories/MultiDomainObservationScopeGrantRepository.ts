// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PoolClient } from 'pg';
import type { PostgresClient } from '../PostgresClient';
import type {
  MultiDomainObservationScopeGrant,
  MultiDomainObservationScopeGrantInput,
  MultiDomainObservationScopeGrantRevocation,
} from '../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationRepositoryError } from './MultiDomainObservationErrors';

interface ScopeGrantRow {
  authority_ref: string;
  subject_id: string | null;
  agent_id: string | null;
  workspace_id: string | null;
  auth_epoch: string | null;
  grant_fence: string | number;
  revoked_at: Date | string | null;
  revocation_id: string | null;
  revocation_actor_id: string | null;
  revocation_reason: string | null;
}

/** Transactional current-grant ledger shared by trusted adapters, the inert writer and isolated reads. */
export class MultiDomainObservationScopeGrantRepository {
  constructor(private readonly database: PostgresClient) {}

  async establishCurrentGrant(input: MultiDomainObservationScopeGrantInput): Promise<MultiDomainObservationScopeGrant> {
    this.validateInput(input);
    return this.database.transaction(async(client: PoolClient) => {
      const existing = await this.find(client, input.authorityRef, 'update');
      if (existing) return this.assertSameActiveGrant(existing, input);
      const inserted = await client.query<ScopeGrantRow>(`
        INSERT INTO multi_domain_observation_scope_grants
          (authority_ref, subject_id, agent_id, workspace_id, auth_epoch, grant_fence)
        VALUES ($1,$2,$3,$4,$5,1) ON CONFLICT (authority_ref) DO NOTHING
        RETURNING authority_ref, subject_id, agent_id, workspace_id, auth_epoch, grant_fence,
                  revoked_at, revocation_id, revocation_actor_id, revocation_reason`,
      [input.authorityRef, input.subjectId, input.agentId, input.workspaceId ?? '', input.authEpoch]);
      if (inserted.rows[0]) return this.mapActive(inserted.rows[0]);
      const raced = await this.find(client, input.authorityRef, 'update');
      if (!raced) throw new MultiDomainObservationRepositoryError('authority_missing', 'Durable current grant could not be resolved', true);
      return this.assertSameActiveGrant(raced, input);
    });
  }

  async revokeCurrentGrant(
    revocation: MultiDomainObservationScopeGrantRevocation,
  ): Promise<{ duplicate: boolean; grantFence: string }> {
    this.validateRevocation(revocation);
    return this.database.transaction(async(client: PoolClient) => {
      let current = await this.find(client, revocation.authorityRef, 'update');
      if (!current) {
        const inserted = await client.query<ScopeGrantRow>(`
          INSERT INTO multi_domain_observation_scope_grants
            (authority_ref, grant_fence, revoked_at, revocation_id, revocation_actor_id, revocation_reason)
          VALUES ($1,1,$2,$3,$4,$5) ON CONFLICT (authority_ref) DO NOTHING
          RETURNING authority_ref, subject_id, agent_id, workspace_id, auth_epoch, grant_fence,
                    revoked_at, revocation_id, revocation_actor_id, revocation_reason`,
        [revocation.authorityRef, revocation.occurredAt, revocation.revocationId, revocation.actorId, revocation.reason]);
        if (inserted.rows[0]) return { duplicate: false, grantFence: String(inserted.rows[0].grant_fence) };
        current = await this.find(client, revocation.authorityRef, 'update');
        if (!current) throw new MultiDomainObservationRepositoryError('authority_missing', 'Grant revocation tombstone could not be resolved', true);
      }
      if (current.revoked_at !== null) return { duplicate: true, grantFence: String(current.grant_fence) };
      const updated = await client.query<ScopeGrantRow>(`
        UPDATE multi_domain_observation_scope_grants
           SET revoked_at=$2, revocation_id=$3, revocation_actor_id=$4, revocation_reason=$5,
               grant_fence=grant_fence+1
         WHERE authority_ref=$1 AND revoked_at IS NULL
         RETURNING authority_ref, subject_id, agent_id, workspace_id, auth_epoch, grant_fence,
                   revoked_at, revocation_id, revocation_actor_id, revocation_reason`,
      [revocation.authorityRef, revocation.occurredAt, revocation.revocationId, revocation.actorId, revocation.reason]);
      if (!updated.rows[0]) throw new MultiDomainObservationRepositoryError('authority_revocation_conflict', 'Current grant changed during revocation', true);
      return { duplicate: false, grantFence: String(updated.rows[0].grant_fence) };
    });
  }

  /** Caller must use this inside its transaction; FOR SHARE serializes writes against revocation. */
  async lockCurrentGrant(client: PoolClient, authorityRef: string): Promise<MultiDomainObservationScopeGrant | null> {
    const row = await this.find(client, authorityRef, 'share', true);
    if (!row || row.revoked_at !== null) return null;
    return this.mapActive(row);
  }

  private async find(
    client: PoolClient,
    authorityRef: string,
    lockMode: 'update' | 'share' | 'none',
    activeOnly = false,
  ): Promise<ScopeGrantRow | null> {
    const result = await client.query<ScopeGrantRow>(`
      SELECT authority_ref, subject_id, agent_id, workspace_id, auth_epoch, grant_fence,
             revoked_at, revocation_id, revocation_actor_id, revocation_reason
        FROM multi_domain_observation_scope_grants
       WHERE authority_ref=$1${ activeOnly ? ' AND revoked_at IS NULL' : '' }
       ${ lockMode === 'update' ? 'FOR UPDATE' : lockMode === 'share' ? 'FOR SHARE' : '' }`, [authorityRef]);
    return result.rows[0] ?? null;
  }

  private assertSameActiveGrant(row: ScopeGrantRow, input: MultiDomainObservationScopeGrantInput): MultiDomainObservationScopeGrant {
    if (row.revoked_at !== null) {
      throw new MultiDomainObservationRepositoryError('authority_revoked', 'A revoked grant reference cannot be reused', false);
    }
    if (row.subject_id !== input.subjectId || row.agent_id !== input.agentId || row.workspace_id !== (input.workspaceId ?? '') || row.auth_epoch !== input.authEpoch) {
      throw new MultiDomainObservationRepositoryError('authority_ref_conflict', 'A durable grant reference cannot be rebound to another scope', false);
    }
    return this.mapActive(row);
  }

  private mapActive(row: ScopeGrantRow): MultiDomainObservationScopeGrant {
    if (row.subject_id === null || row.agent_id === null || row.workspace_id === null || row.auth_epoch === null || row.revoked_at !== null) {
      throw new MultiDomainObservationRepositoryError('authority_missing', 'A current durable scope grant is unavailable', false);
    }
    return {
      subjectId: row.subject_id,
      agentId: row.agent_id,
      ...(row.workspace_id === '' ? {} : { workspaceId: row.workspace_id }),
      authEpoch: row.auth_epoch,
      authorityRef: row.authority_ref,
      grantFence: String(row.grant_fence),
    };
  }

  private validateInput(input: MultiDomainObservationScopeGrantInput): void {
    for (const [key, value] of Object.entries(input)) {
      if (key === 'workspaceId' && value === undefined) continue;
      if (typeof value !== 'string' || !value.trim() || value.length > 500) {
        throw new MultiDomainObservationRepositoryError('authority_input_invalid', 'Current grant fields must be bounded trusted text', false);
      }
    }
  }

  private validateRevocation(revocation: MultiDomainObservationScopeGrantRevocation): void {
    for (const [key, value] of Object.entries(revocation)) {
      if (typeof value !== 'string' || !value.trim() || value.length > (key === 'reason' ? 1_000 : 500)) {
        throw new MultiDomainObservationRepositoryError('authority_revocation_invalid', 'Grant revocation fields must be bounded trusted text', false);
      }
    }
    const occurredAt = new Date(revocation.occurredAt);
    if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(revocation.occurredAt) ||
      !Number.isFinite(occurredAt.getTime()) || occurredAt.toISOString() !== revocation.occurredAt) {
      throw new MultiDomainObservationRepositoryError('authority_revocation_invalid', 'Grant revocation time must be canonical UTC ISO-8601', false);
    }
  }
}
