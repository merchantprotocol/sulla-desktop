// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { QueryResultRow } from 'pg';

import type { Queryable } from '../db.js';
import type {
  ProviderCliLeaseRecord, ProviderCliLeaseRepository, ProviderCliOperation, ProviderCliIntegration,
} from '../localAuthority/ProviderCliCapabilityService.js';

/** Durable lease storage. The repository accepts token hashes only, never raw capabilities. */
export class PostgresProviderCliLeaseRepository implements ProviderCliLeaseRepository {
  constructor(private readonly database: Queryable) {}

  async create(record: ProviderCliLeaseRecord): Promise<void> {
    await this.database.query(
      `INSERT INTO provider_cli_leases (
        lease_id, token_hash, subject_id, agent_id, job_id, container_id, provider,
        integration_id, account_id, auth_mode, operations, vault_generation,
        issued_at, expires_at, revoked_at
      ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [
        record.leaseId, record.tokenHash, record.subjectId, record.agentId, record.jobId,
        record.containerId, record.provider, record.integrationId, record.accountId,
        record.authMode, record.operations, record.generation, new Date(record.issuedAt),
        new Date(record.expiresAt), record.revokedAt === null ? null : new Date(record.revokedAt),
      ],
    );
  }

  async findByTokenHash(tokenHash: string): Promise<ProviderCliLeaseRecord | null> {
    const result = await this.database.query<ProviderCliLeaseRow>(
      `SELECT lease_id, token_hash, subject_id, agent_id, job_id, container_id, provider,
              integration_id, account_id, auth_mode, operations, vault_generation,
              issued_at, expires_at, revoked_at
         FROM provider_cli_leases WHERE token_hash = $1 LIMIT 1`,
      [tokenHash],
    );
    return result.rows[0] ? this.fromRow(result.rows[0]) : null;
  }

  async renew(
    leaseId: string,
    subjectId: string,
    generation: number,
    renewedAt: number,
    expiresAt: number,
  ): Promise<ProviderCliLeaseRecord | null> {
    const result = await this.database.query<ProviderCliLeaseRow>(
      `UPDATE provider_cli_leases
          SET expires_at = $1, renewed_at = $2
        WHERE lease_id = $3 AND subject_id = $4 AND vault_generation = $5
          AND revoked_at IS NULL AND expires_at > $2
      RETURNING lease_id, token_hash, subject_id, agent_id, job_id, container_id, provider,
                integration_id, account_id, auth_mode, operations, vault_generation,
                issued_at, expires_at, revoked_at`,
      [new Date(expiresAt), new Date(renewedAt), leaseId, subjectId, generation],
    );
    return result.rows[0] ? this.fromRow(result.rows[0]) : null;
  }

  async revoke(leaseId: string, revokedAt: number): Promise<void> {
    await this.database.query(
      'UPDATE provider_cli_leases SET revoked_at = COALESCE(revoked_at, $2) WHERE lease_id = $1',
      [leaseId, new Date(revokedAt)],
    );
  }

  private fromRow(row: ProviderCliLeaseRow): ProviderCliLeaseRecord {
    return {
      leaseId: row.lease_id,
      tokenHash: row.token_hash,
      subjectId: row.subject_id,
      agentId: row.agent_id,
      jobId: row.job_id,
      containerId: row.container_id,
      provider: row.provider,
      integrationId: row.integration_id as ProviderCliIntegration,
      accountId: row.account_id,
      authMode: row.auth_mode,
      operations: row.operations as ProviderCliOperation[],
      generation: Number(row.vault_generation),
      issuedAt: new Date(row.issued_at).getTime(),
      expiresAt: new Date(row.expires_at).getTime(),
      revokedAt: row.revoked_at === null ? null : new Date(row.revoked_at).getTime(),
    };
  }
}

interface ProviderCliLeaseRow extends QueryResultRow {
  lease_id: string;
  token_hash: string;
  subject_id: string;
  agent_id: string;
  job_id: string;
  container_id: string;
  provider: 'anthropic' | 'openai';
  integration_id: string;
  account_id: string;
  auth_mode: 'api_key' | 'chatgpt_oauth';
  operations: string[];
  vault_generation: string | number;
  issued_at: Date | string;
  expires_at: Date | string;
  revoked_at: Date | string | null;
}
