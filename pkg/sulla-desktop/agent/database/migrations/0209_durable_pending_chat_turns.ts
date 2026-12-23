// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

/** Durable acceptance/claim ledger for ordinary user turns that may wait across an app restart. */
export class DurablePendingChatTurnsMigration {
  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    await client.query(`
      CREATE TABLE IF NOT EXISTS pending_chat_turns (
        channel_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        message_id TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        message TEXT NOT NULL,
        scoped_workflow_id TEXT,
        override_agent_id TEXT,
        input_source TEXT,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'completed', 'failed', 'cancelled')),
        claim_owner TEXT,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        completed_at TIMESTAMPTZ,
        PRIMARY KEY (channel_id, thread_id, message_id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pending_chat_turns_pending
        ON pending_chat_turns (created_at, channel_id, thread_id)
        WHERE status = 'pending'
    `);
  }

  static async down(client: Pick<PoolClient, 'query'>): Promise<void> {
    await client.query('DROP TABLE IF EXISTS pending_chat_turns');
  }
}

export const up = DurablePendingChatTurnsMigration.up;
export const down = DurablePendingChatTurnsMigration.down;
