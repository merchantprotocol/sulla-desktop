// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { createHash } from 'node:crypto';
import type { PoolClient } from 'pg';
import type { PostgresClient } from '../PostgresClient';
import type {
  MultiDomainObservationChange,
  MultiDomainObservationChanges,
  MultiDomainObservationChangesRequest,
  MultiDomainObservationCurrentRequest,
  MultiDomainObservationCurrentResult,
  MultiDomainObservationDomain,
  MultiDomainObservationReadPort,
  MultiDomainObservationRow,
  MultiDomainObservationScopeKey,
  MultiDomainObservationSnapshot,
} from '../../memory/MultiDomainObservationContracts';
import type { MultiDomainObservationScopeGrant } from '../../memory/MultiDomainObservationContracts';
import { MultiDomainObservationScopeGrantRepository } from './MultiDomainObservationScopeGrantRepository';

interface ClockRow {
  epoch: string;
  cursor: string | number;
}

interface ObservationRowRecord {
  id: string;
  revision: string;
  domain: MultiDomainObservationDomain;
  statement: string;
  priority: boolean;
  occurred_at: Date | string;
  source_kind: string;
  source_id: string;
}

/** Scope-filtered read side. Every operation uses the trusted scope key, never user search text. */
export class MultiDomainObservationReadRepository implements MultiDomainObservationReadPort {
  static readonly MAX_CURRENT_CHECKS = 512;

  constructor(
    private readonly database: PostgresClient,
    private readonly scopeGrants: MultiDomainObservationScopeGrantRepository = new MultiDomainObservationScopeGrantRepository(database),
  ) {}

  async snapshot(scope: MultiDomainObservationScopeKey, signal?: AbortSignal): Promise<MultiDomainObservationSnapshot> {
    this.assertScope(scope);
    this.assertNotAborted(signal);
    return this.database.transaction(async(client: PoolClient) => {
      await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      this.assertNotAborted(signal);
      const grant = await this.readCurrentGrant(client, scope);
      const clock = await this.readClock(client);
      const rows = await client.query<ObservationRowRecord>(`
        SELECT c.claim_id::text AS id, r.revision_id::text AS revision, r.domain, r.statement,
               r.priority, r.occurred_at, s.source_kind, s.source_id
          FROM multi_domain_observation_claims c
          JOIN multi_domain_observation_revisions r ON r.revision_id = c.head_revision_id
          JOIN multi_domain_observation_sources s ON s.source_id = r.source_id
         WHERE c.authority_ref = $1 AND c.grant_fence = $2
           AND c.subject_id = $3 AND c.agent_id = $4 AND c.workspace_id = $5 AND c.auth_epoch = $6
           AND r.operation = 'upsert' AND r.change_cursor <= $7::bigint
           AND NOT EXISTS (
             SELECT 1 FROM multi_domain_observation_revision_evidence ce
             JOIN multi_domain_observation_source_revocations sr ON sr.source_id = ce.source_id
              WHERE ce.revision_id = r.revision_id
           )
         ORDER BY r.priority DESC, r.change_cursor DESC, c.claim_id`,
      [grant.authorityRef, grant.grantFence, grant.subjectId, grant.agentId, grant.workspaceId ?? '', grant.authEpoch, String(clock.cursor)]);
      this.assertNotAborted(signal);
      return {
        epoch:     this.epoch(grant, clock.epoch),
        watermark: String(clock.cursor),
        rows:      rows.rows.map(row => this.mapRow(row)),
      };
    });
  }

  async changes(
    scope: MultiDomainObservationScopeKey,
    request: MultiDomainObservationChangesRequest,
    signal?: AbortSignal,
  ): Promise<MultiDomainObservationChanges> {
    const from = this.cursorToken(request.after) ? request.after : '0';
    try {
      this.assertScope(scope);
      this.assertNotAborted(signal);
      return await this.database.transaction(async(client: PoolClient) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const grant = await this.readCurrentGrant(client, scope);
        const clock = await this.readClock(client);
        const epoch = this.epoch(grant, clock.epoch);
        const to = String(clock.cursor);
        if (request.epoch !== epoch || !this.cursorToken(request.after) || BigInt(request.after) > BigInt(to)) {
          return { epoch, resetRequired: true, from, to, changes: [] };
        }
        const revokedUpserts = await client.query(`
          SELECT 1
            FROM multi_domain_observation_changes ch
            JOIN multi_domain_observation_revision_evidence ce ON ce.revision_id = ch.revision_id
            JOIN multi_domain_observation_source_revocations sr ON sr.source_id = ce.source_id
           WHERE ch.authority_ref=$1 AND ch.grant_fence=$2
             AND ch.subject_id = $3 AND ch.agent_id = $4 AND ch.workspace_id = $5 AND ch.auth_epoch = $6
             AND ch.cursor > $7::bigint AND ch.cursor <= $8::bigint AND ch.operation = 'upsert'
           LIMIT 1`, [grant.authorityRef, grant.grantFence, grant.subjectId, grant.agentId, grant.workspaceId ?? '', grant.authEpoch, request.after, to]);
        if (revokedUpserts.rows.length) {
          return { epoch, resetRequired: true, from: request.after, to, changes: [] };
        }
        const rows = await client.query<ObservationRowRecord & { cursor: string | number; operation: 'upsert' | 'remove' }>(`
          SELECT ch.cursor, ch.operation, c.claim_id::text AS id, r.revision_id::text AS revision,
                 r.domain, r.statement, r.priority, r.occurred_at, s.source_kind, s.source_id
            FROM multi_domain_observation_changes ch
            JOIN multi_domain_observation_claims c ON c.claim_id = ch.claim_id
            JOIN multi_domain_observation_revisions r ON r.revision_id = ch.revision_id
            JOIN multi_domain_observation_sources s ON s.source_id = r.source_id
           WHERE ch.authority_ref=$1 AND ch.grant_fence=$2
             AND ch.subject_id = $3 AND ch.agent_id = $4 AND ch.workspace_id = $5 AND ch.auth_epoch = $6
             AND ch.cursor > $7::bigint AND ch.cursor <= $8::bigint
           ORDER BY ch.cursor ASC`,
        [grant.authorityRef, grant.grantFence, grant.subjectId, grant.agentId, grant.workspaceId ?? '', grant.authEpoch, request.after, to]);
        this.assertNotAborted(signal);
        const changes: MultiDomainObservationChange[] = rows.rows.map(row => row.operation === 'remove'
          ? { cursor: String(row.cursor), kind: 'remove', id: row.id, revision: row.revision }
          : { cursor: String(row.cursor), kind: 'upsert', row: this.mapRow(row),
          });
        return { epoch, resetRequired: false, from: request.after, to, changes };
      });
    } catch {
      // Never let a failed delta read masquerade as an empty, current feed.
      const from = this.cursorToken(request.after) ? request.after : '0';
      return { epoch: 'reset-required', resetRequired: true, from, to: from, changes: [] };
    }
  }

  async current(
    scope: MultiDomainObservationScopeKey,
    request: MultiDomainObservationCurrentRequest,
    signal?: AbortSignal,
  ): Promise<MultiDomainObservationCurrentResult> {
    const fallbackEpoch = 'reset-required';
    try {
      this.assertScope(scope);
      this.assertNotAborted(signal);
      if (request.revisions.length > MultiDomainObservationReadRepository.MAX_CURRENT_CHECKS) {
        return { epoch: fallbackEpoch, resetRequired: true, visible: [] };
      }
      return await this.database.transaction(async(client: PoolClient) => {
        await client.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
        const grant = await this.readCurrentGrant(client, scope);
        const clock = await this.readClock(client);
        const epoch = this.epoch(grant, clock.epoch);
        if (request.epoch !== epoch) return { epoch, resetRequired: true, visible: [] };
        const revisions = [...new Map(request.revisions.map(item => [`${ item.id }\u0000${ item.revision }`, item])).values()];
        if (!revisions.length) return { epoch, resetRequired: false, visible: [] };
        const rows = await client.query<{ id: string; revision: string }>(`
          SELECT c.claim_id::text AS id, r.revision_id::text AS revision
            FROM unnest($1::text[], $2::text[]) AS requested(id, revision)
            JOIN multi_domain_observation_claims c ON c.claim_id::text = requested.id
            JOIN multi_domain_observation_revisions r ON r.revision_id = c.head_revision_id
                 AND r.revision_id::text = requested.revision
           WHERE c.authority_ref = $3 AND c.grant_fence = $4
             AND c.subject_id = $5 AND c.agent_id = $6 AND c.workspace_id = $7 AND c.auth_epoch = $8
             AND r.operation = 'upsert'
             AND NOT EXISTS (
               SELECT 1 FROM multi_domain_observation_revision_evidence ce
               JOIN multi_domain_observation_source_revocations sr ON sr.source_id = ce.source_id
                WHERE ce.revision_id = r.revision_id
             )`,
        [revisions.map(item => item.id), revisions.map(item => item.revision), grant.authorityRef, grant.grantFence,
          grant.subjectId, grant.agentId, grant.workspaceId ?? '', grant.authEpoch]);
        this.assertNotAborted(signal);
        return { epoch, resetRequired: false, visible: rows.rows };
      });
    } catch {
      // Fail closed: callers must not use a stale cached row when confirmation cannot be completed.
      return { epoch: fallbackEpoch, resetRequired: true, visible: [] };
    }
  }

  private async readClock(client: PoolClient): Promise<ClockRow> {
    const result = await client.query<ClockRow>('SELECT epoch, cursor::text AS cursor FROM multi_domain_observation_clock WHERE singleton = TRUE');
    const clock = result.rows[0];
    if (!clock) throw new Error('Multi-domain observation storage has not been migrated');
    return clock;
  }

  private async readCurrentGrant(client: PoolClient, scope: MultiDomainObservationScopeKey): Promise<MultiDomainObservationScopeGrant> {
    const grant = await this.scopeGrants.lockCurrentGrant(client, scope.authorityRef);
    if (!grant) throw new Error('Current durable multi-domain observation authority grant is missing or revoked');
    return grant;
  }

  private mapRow(row: ObservationRowRecord): MultiDomainObservationRow {
    const occurredAt = new Date(row.occurred_at).toISOString();
    return {
      id:         row.id,
      revision:   row.revision,
      domain:     row.domain,
      statement:  row.statement,
      priority:   row.priority === true,
      occurredAt,
      source:     { kind: row.source_kind, id: row.source_id },
    };
  }

  private epoch(grant: MultiDomainObservationScopeGrant, storageEpoch: string): string {
    return createHash('sha256')
      .update(JSON.stringify([grant.authorityRef, grant.grantFence, storageEpoch]))
      .digest('base64url');
  }

  private cursorToken(value: string): boolean {
    return typeof value === 'string' && /^(0|[1-9][0-9]*)$/.test(value);
  }

  private nonEmpty(value: string): boolean {
    return typeof value === 'string' && value.trim().length > 0;
  }

  private assertScope(scope: MultiDomainObservationScopeKey): void {
    if (!this.nonEmpty(scope.authorityRef)) {
      throw new Error('A current trusted multi-domain ScopeKey is required');
    }
  }

  private assertNotAborted(signal?: AbortSignal): void {
    if (signal?.aborted) throw signal.reason ?? new Error('Multi-domain observation read aborted');
  }
}
