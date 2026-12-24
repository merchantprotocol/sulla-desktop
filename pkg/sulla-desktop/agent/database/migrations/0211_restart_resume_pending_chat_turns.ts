// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

/** Durable receipt ledger and process leases for startup-only chat recovery. */
export class RestartResumePendingChatTurnsMigration {
  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    // #4409's legacy table used message_id as its key and lacks send_id,
    // accept_seq and the recovery status constraint. Keep it intact under a
    // legacy name so the new durable receipt ledger can be created safely.
    await client.query(`
      DO $migration$
      BEGIN
        IF to_regclass('pending_chat_turns') IS NOT NULL
          AND NOT EXISTS (
            SELECT 1 FROM pg_attribute
            WHERE attrelid = to_regclass('pending_chat_turns')
              AND attname = 'send_id' AND attnum > 0 AND NOT attisdropped
          ) THEN
          IF to_regclass('pending_chat_turns_legacy_0209') IS NOT NULL THEN
            RAISE EXCEPTION 'Cannot preserve legacy pending_chat_turns: pending_chat_turns_legacy_0209 already exists';
          END IF;
          ALTER TABLE pending_chat_turns RENAME TO pending_chat_turns_legacy_0209;
        END IF;
      END
      $migration$
    `);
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
        CONSTRAINT pending_chat_turns_send_key PRIMARY KEY (channel_id, thread_id, send_id)
      )
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pending_chat_turns_resume_order_0211
        ON pending_chat_turns (channel_id, thread_id, accept_seq)
        WHERE status IN ('pending', 'requeued')
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_pending_chat_turns_dead_owner_0211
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
    await client.query(`
      DO $migration$
      BEGIN
        IF to_regclass('pending_chat_turns_legacy_0209') IS NOT NULL THEN
          DROP TABLE IF EXISTS pending_chat_turns;
          ALTER TABLE pending_chat_turns_legacy_0209 RENAME TO pending_chat_turns;
        ELSE
          DROP TABLE IF EXISTS pending_chat_turns;
        END IF;
        DROP TABLE IF EXISTS pending_chat_runtime_leases;
      END
      $migration$
    `);
  }
}

export const up = RestartResumePendingChatTurnsMigration.up;
export const down = RestartResumePendingChatTurnsMigration.down;
