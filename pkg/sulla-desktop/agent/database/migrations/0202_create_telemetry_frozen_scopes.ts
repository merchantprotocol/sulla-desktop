// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

/**
 * Creates the immutable `telemetry_frozen_scopes` table for Epic C named
 * analysis scopes, freezing resolved thread/job IDs, microsecond/sequence
 * watermarks, full pricing catalog snapshots, outcome inventories, and
 * un-transcripted settings fallbacks.
 */
export class CreateTelemetryFrozenScopesMigration {
  private static readonly LOCK_KEY_HIGH = 0x53554c4c; // 'SULL'
  private static readonly LOCK_KEY_LOW = 202;

  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    await new CreateTelemetryFrozenScopesMigration(client).applyUp();
  }

  static async down(client: Pick<PoolClient, 'query'>): Promise<void> {
    await new CreateTelemetryFrozenScopesMigration(client).applyDown();
  }

  private constructor(private readonly client: Pick<PoolClient, 'query'>) {}

  private async applyUp(): Promise<void> {
    await this.client.query(
      'SELECT pg_advisory_xact_lock($1::integer, $2::integer)',
      [CreateTelemetryFrozenScopesMigration.LOCK_KEY_HIGH, CreateTelemetryFrozenScopesMigration.LOCK_KEY_LOW],
    );

    await this.client.query(`
      CREATE TABLE IF NOT EXISTS telemetry_frozen_scopes (
        scope_name VARCHAR(128) PRIMARY KEY,
        schema_version INTEGER NOT NULL DEFAULT 1,
        created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
        through_at TIMESTAMPTZ NOT NULL,
        through_iso VARCHAR(64) NOT NULL,
        through_transcript_id BIGINT NOT NULL DEFAULT 0,
        through_chat_seq BIGINT NOT NULL DEFAULT 0,
        seed_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        resolved_thread_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        resolved_job_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        canonical_thread_map JSONB NOT NULL DEFAULT '{}'::jsonb,
        tree_nodes JSONB NOT NULL DEFAULT '[]'::jsonb,
        pricing_context JSONB NOT NULL,
        outcome_inventory JSONB NULL,
        outcome_source_hash VARCHAR(128) NULL,
        frozen_settings_fallback JSONB NOT NULL DEFAULT '[]'::jsonb,
        coverage JSONB NOT NULL DEFAULT '{}'::jsonb,
        manifest_digest VARCHAR(128) NOT NULL
      )
    `);

    await this.client.query(`
      CREATE INDEX IF NOT EXISTS idx_telemetry_frozen_scopes_created_at
      ON telemetry_frozen_scopes (created_at DESC, scope_name ASC)
    `);
  }

  private async applyDown(): Promise<void> {
    await this.client.query(
      'SELECT pg_advisory_xact_lock($1::integer, $2::integer)',
      [CreateTelemetryFrozenScopesMigration.LOCK_KEY_HIGH, CreateTelemetryFrozenScopesMigration.LOCK_KEY_LOW],
    );

    await this.client.query('DROP TABLE IF EXISTS telemetry_frozen_scopes;');
  }
}

export const up = CreateTelemetryFrozenScopesMigration.up;
export const down = CreateTelemetryFrozenScopesMigration.down;
