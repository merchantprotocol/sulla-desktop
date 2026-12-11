// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PostgresConnection } from '@sulla/foundation/postgres';
import type { ConsumedInputStore } from '../../services/ConsumedInputRegistry';

/** Durable outbox for provider-consumed IDs whose source-row ack is still pending. */
export class PostgresConsumedInputStore implements ConsumedInputStore {
  constructor(private readonly connection: PostgresConnection) {}

  async recordConsumed(inputIds: readonly string[]): Promise<void> {
    const ids = [...new Set(inputIds.map(id => String(id)).filter(Boolean))];
    if (!ids.length) return;
    await this.connection.run(`INSERT INTO agent_consumed_inputs(input_id)
      SELECT unnest($1::text[]) ON CONFLICT(input_id) DO NOTHING`, [ids as unknown as string]);
  }

  async findConsumed(inputIds: readonly string[]): Promise<ReadonlySet<string>> {
    const ids = [...new Set(inputIds.map(id => String(id)).filter(Boolean))];
    if (!ids.length) return new Set();
    const rows = await this.connection.select<{ input_id: string }>(
      'SELECT input_id FROM agent_consumed_inputs WHERE input_id=ANY($1::text[])',
      [ids as unknown as string],
    );
    return new Set(rows.map(row => row.input_id));
  }

  async recordAcknowledged(inputIds: readonly string[]): Promise<void> {
    const ids = [...new Set(inputIds.map(id => String(id)).filter(Boolean))];
    if (!ids.length) return;
    await this.connection.run('DELETE FROM agent_consumed_inputs WHERE input_id=ANY($1::text[])', [ids as unknown as string]);
  }
}
