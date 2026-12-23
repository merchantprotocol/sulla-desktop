// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PoolClient } from 'pg';

const COLUMNS = [
  ['actual_provider', 'TEXT'],
  ['quota_provider', 'TEXT'],
  ['pace_mode', 'TEXT'],
  ['pace_reason', 'TEXT'],
  ['quota_used_pct', 'DOUBLE PRECISION'],
  ['fair_share_pct', 'DOUBLE PRECISION'],
  ['projected_end_pct', 'DOUBLE PRECISION'],
  ['next_interval_min', 'INTEGER'],
  ['work_size', 'INTEGER'],
  ['quota_data_state', 'TEXT'],
  ['quota_captured_at', 'TIMESTAMPTZ'],
] as const;

export class HeartbeatQuotaPacingMigration {
  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    for (const [column, type] of COLUMNS) {
      await client.query(`ALTER TABLE heartbeat_run_audit ADD COLUMN IF NOT EXISTS ${ column } ${ type }`);
    }
  }

  static async down(client: Pick<PoolClient, 'query'>): Promise<void> {
    for (const [column] of [...COLUMNS].reverse()) {
      await client.query(`ALTER TABLE heartbeat_run_audit DROP COLUMN IF EXISTS ${ column }`);
    }
  }
}

export const up = HeartbeatQuotaPacingMigration.up;
export const down = HeartbeatQuotaPacingMigration.down;
