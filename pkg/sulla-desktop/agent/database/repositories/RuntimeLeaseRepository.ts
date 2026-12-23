// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PostgresClient } from '../PostgresClient';
import { postgresClient } from '../PostgresClient';

type RuntimeLeaseDatabaseClient = Pick<PostgresClient, 'query'>
  & Partial<Pick<PostgresClient, 'withOperationTimeout'>>;

/** Tracks the liveness of app processes sharing the same Postgres database. */
export class RuntimeLeaseRepository {
  private static readonly OPERATION_TIMEOUT_MS = 2_500;

  constructor(private readonly client: RuntimeLeaseDatabaseClient = postgresClient) {}

  async heartbeat(runtimeId: string): Promise<void> {
    await this.withOperationTimeout(() => this.client.query(`
      INSERT INTO pending_chat_runtime_leases (runtime_id, heartbeat_at)
      VALUES ($1, now())
      ON CONFLICT (runtime_id) DO UPDATE SET heartbeat_at = EXCLUDED.heartbeat_at
    `, [runtimeId]));
  }

  async isLive(runtimeId: string): Promise<boolean> {
    if (!runtimeId) return false;
    const rows = await this.withOperationTimeout(() => this.client.query<{ live: boolean }>(`
      SELECT EXISTS (
        SELECT 1 FROM pending_chat_runtime_leases
        WHERE runtime_id = $1 AND heartbeat_at > now() - interval '30 seconds'
      ) AS live
    `, [runtimeId]));
    return rows[0]?.live === true;
  }

  async release(runtimeId: string): Promise<void> {
    if (!runtimeId) return;
    await this.withOperationTimeout(() => this.client.query(`
      DELETE FROM pending_chat_runtime_leases WHERE runtime_id = $1
    `, [runtimeId]));
  }

  private withOperationTimeout<T>(operation: () => Promise<T>): Promise<T> {
    return this.client.withOperationTimeout
      ? this.client.withOperationTimeout.call(this.client, RuntimeLeaseRepository.OPERATION_TIMEOUT_MS, operation)
      : operation();
  }
}
