// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

/** Durable receipt ledger and process leases for startup-only chat recovery. */
export class RestartResumePendingChatTurnsMigration {
  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    await client.query(`
      CREATE TABLE IF NOT EXISTS pending_chat_turns (
        channel_id TEXT NOT NULL,
        thread_id TEXT NOT NULL,
        send_id TEXT NOT NULL,
        trigger_type TEXT NOT NULL,
        message TEXT NOT NULL,
        scoped_workflow_id TEXT,
        override_agent_id TEXT,
        input_source TEXT,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        status TEXT NOT NULL DEFAULT 'pending'
          CHECK (status IN ('pending', 'requeued', 'handed_off', 'completed', 'failed', 'cancelled')),
        claim_owner TEXT,
        accept_seq BIGSERIAL NOT NULL,
        resume_attempts INTEGER NOT NULL DEFAULT 0 CHECK (resume_attempts >= 0),
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        completed_at TIMESTAMPTZ,
        last_error TEXT,
        PRIMARY KEY (channel_id, thread_id, send_id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pending_chat_turns_resume_order
        ON pending_chat_turns (channel_id, thread_id, accept_seq)
        WHERE status IN ('pending', 'requeued')
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pending_chat_turns_dead_owner
        ON pending_chat_turns (claim_owner, accept_seq)
        WHERE status IN ('pending', 'requeued')
    `);
    await client.query(`
      CREATE TABLE IF NOT EXISTS pending_chat_runtime_leases (
        runtime_id TEXT PRIMARY KEY,
        heartbeat_at TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pending_chat_runtime_leases_heartbeat
        ON pending_chat_runtime_leases (heartbeat_at)
    `);
  }

  static async down(client: Pick<PoolClient, 'query'>): Promise<void> {
    await client.query('DROP TABLE IF EXISTS pending_chat_turns');
    await client.query('DROP TABLE IF EXISTS pending_chat_runtime_leases');
  }
}

export const up = RestartResumePendingChatTurnsMigration.up;
export const down = RestartResumePendingChatTurnsMigration.down;
