// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

/** Durable per-batch transcript storage accounting without a hot singleton-row write. */
export class AgentTranscriptStorageDeltasMigration {
  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_transcript_storage_deltas (
        id BIGSERIAL PRIMARY KEY,
        delta_bytes BIGINT NOT NULL,
        delta_rows BIGINT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
  }

  static async down(client: Pick<PoolClient, 'query'>): Promise<void> {
    await client.query(`
      UPDATE agent_transcript_storage_state
      SET live_bytes = GREATEST(0::bigint, live_bytes + deltas.delta_bytes),
          live_rows = GREATEST(0::bigint, live_rows + deltas.delta_rows),
          updated_at = now()
      FROM (
        SELECT COALESCE(sum(delta_bytes), 0)::bigint AS delta_bytes,
               COALESCE(sum(delta_rows), 0)::bigint AS delta_rows
        FROM agent_transcript_storage_deltas
      ) deltas
      WHERE singleton_id = 1
    `);
    await client.query('DROP TABLE IF EXISTS agent_transcript_storage_deltas');
  }
}
