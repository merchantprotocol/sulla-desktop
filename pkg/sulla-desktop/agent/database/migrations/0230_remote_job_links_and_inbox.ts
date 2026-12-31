// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

/** Durable parent/executor mapping and inbox for the Epic B jobs-channel protocol. */
export class RemoteJobLinksAndInboxMigration {
  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_job_remote_links (
        local_job_id TEXT NOT NULL,
        local_task_index INTEGER NOT NULL CHECK (local_task_index >= 0),
        role TEXT NOT NULL CHECK (role IN ('mirror', 'executor')),
        peer_device_id TEXT NOT NULL,
        peer_device_name TEXT NOT NULL,
        remote_job_id TEXT,
        remote_task_index INTEGER CHECK (remote_task_index IS NULL OR remote_task_index >= 0),
        request_id TEXT NOT NULL,
        request_fingerprint TEXT,
        parent_thread_id TEXT NOT NULL,
        peer_epoch TEXT,
        peer_key_fingerprint TEXT,
        peer_paired_at BIGINT,
        link_state TEXT NOT NULL DEFAULT 'down' CHECK (link_state IN ('direct', 'cloud', 'down')),
        last_checkin_at TIMESTAMPTZ,
        stop_id TEXT,
        stop_sent_at TIMESTAMPTZ,
        stop_receipt JSONB,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        PRIMARY KEY (local_job_id, local_task_index),
        CONSTRAINT agent_job_remote_links_peer_request_key UNIQUE (peer_device_id, request_id)
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_agent_job_remote_links_remote_job_0230 ON agent_job_remote_links (peer_device_id, remote_job_id) WHERE remote_job_id IS NOT NULL`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_agent_job_remote_links_device_state_0230 ON agent_job_remote_links (peer_device_id, link_state, created_at)`);
    await client.query(`ALTER TABLE agent_job_checkins ADD COLUMN IF NOT EXISTS remote_peer_device_id TEXT`);
    await client.query(`ALTER TABLE agent_job_checkins ADD COLUMN IF NOT EXISTS remote_checkin_id TEXT`);
    await client.query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_job_checkins_remote_id_0230 ON agent_job_checkins (remote_peer_device_id, remote_checkin_id) WHERE remote_peer_device_id IS NOT NULL AND remote_checkin_id IS NOT NULL`);
    await client.query(`
      CREATE TABLE IF NOT EXISTS remote_job_inbox (
        envelope_id TEXT PRIMARY KEY,
        peer_device_id TEXT NOT NULL,
        peer_epoch TEXT,
        peer_key_fingerprint TEXT,
        peer_paired_at BIGINT,
        sequence_no BIGINT NOT NULL,
        type TEXT NOT NULL,
        body JSONB NOT NULL,
        received_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        processed_at TIMESTAMPTZ,
        attempts INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
        error TEXT
      )
    `);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_remote_job_inbox_normal_0230 ON remote_job_inbox (peer_device_id, sequence_no, received_at) WHERE processed_at IS NULL AND type NOT IN ('job.stop','job.stopped')`);
    await client.query(`CREATE INDEX IF NOT EXISTS idx_remote_job_inbox_urgent_0230 ON remote_job_inbox (peer_device_id, sequence_no, received_at) WHERE processed_at IS NULL AND type IN ('job.stop','job.stopped')`);
  }

  static async down(client: Pick<PoolClient, 'query'>): Promise<void> {
    await client.query('DROP TABLE IF EXISTS remote_job_inbox');
    await client.query('DROP TABLE IF EXISTS agent_job_remote_links');
    await client.query('DROP INDEX IF EXISTS idx_agent_job_checkins_remote_id_0230');
    await client.query('ALTER TABLE IF EXISTS agent_job_checkins DROP COLUMN IF EXISTS remote_checkin_id');
    await client.query('ALTER TABLE IF EXISTS agent_job_checkins DROP COLUMN IF EXISTS remote_peer_device_id');
  }
}

export const up = RemoteJobLinksAndInboxMigration.up;
export const down = RemoteJobLinksAndInboxMigration.down;
