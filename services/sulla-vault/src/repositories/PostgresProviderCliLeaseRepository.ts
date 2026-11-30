// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { QueryResultRow } from 'pg';

import type { Queryable } from '../db.js';
import type {
  ProviderCliLeaseBinding, ProviderCliLeaseRecord, ProviderCliLeaseRepository, ProviderCliOperation, ProviderCliIntegration,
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
    binding: ProviderCliLeaseBinding,
    renewedAt: number,
    expiresAt: number,
  ): Promise<ProviderCliLeaseRecord | null> {
    const result = await this.database.query<ProviderCliLeaseRow>(
      `UPDATE provider_cli_leases
          SET expires_at = $1, renewed_at = $2
        WHERE lease_id = $3 AND subject_id = $4 AND vault_generation = $5
          AND agent_id = $6 AND job_id = $7 AND container_id = $8 AND provider = $9
          AND integration_id = $10 AND account_id = $11 AND auth_mode = $12
          AND revoked_at IS NULL AND expires_at > $2
      RETURNING lease_id, token_hash, subject_id, agent_id, job_id, container_id, provider,
                integration_id, account_id, auth_mode, operations, vault_generation,
                issued_at, expires_at, revoked_at`,
      [new Date(expiresAt), new Date(renewedAt), binding.leaseId, binding.subjectId, binding.generation,
        binding.agentId, binding.jobId, binding.containerId, binding.provider, binding.integrationId,
        binding.accountId, binding.authMode],
    );
    return result.rows[0] ? this.fromRow(result.rows[0]) : null;
  }

  async revoke(binding: ProviderCliLeaseBinding, revokedAt: number): Promise<boolean> {
    const result = await this.database.query<{ lease_id: string } & QueryResultRow>(
      `UPDATE provider_cli_leases SET revoked_at = COALESCE(revoked_at, $1)
        WHERE lease_id = $2 AND subject_id = $3 AND vault_generation = $4
          AND agent_id = $5 AND job_id = $6 AND container_id = $7 AND provider = $8
          AND integration_id = $9 AND account_id = $10 AND auth_mode = $11
      RETURNING lease_id`,
      [new Date(revokedAt), binding.leaseId, binding.subjectId, binding.generation, binding.agentId,
        binding.jobId, binding.containerId, binding.provider, binding.integrationId, binding.accountId,
        binding.authMode],
    );
    return result.rows.length > 0;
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
