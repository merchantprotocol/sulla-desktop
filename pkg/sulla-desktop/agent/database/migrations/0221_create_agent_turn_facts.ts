// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PoolClient } from 'pg';

/**
 * One row per agent turn: why it ran (wake_reason) and whether it was empty
 * (no tool call and an empty or `[SILENT]` reply). agent_transcript_messages
 * holds one row per JSONL event, so the turn facts live in their own small
 * table keyed by the shared `turn_key` the usage ledger also uses.
 *
 * `terminal_message_id` points at the transcript row that ended the turn
 * (Codex `turn.completed`, Claude `result`, or `graph_completed`). It is not a
 * foreign key: the transcript retention trim deletes old transcript rows and
 * must never touch, or be blocked by, these facts.
 */
export class CreateAgentTurnFactsMigration {
  static async up(client: Pick<PoolClient, 'query'>): Promise<void> {
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_turn_facts (
        id                  BIGSERIAL PRIMARY KEY,
        turn_key            TEXT NOT NULL UNIQUE,
        thread_id           TEXT NOT NULL,
        agent_id            TEXT,
        job_id              TEXT,
        task_index          INTEGER,
        provider            TEXT,
        model               TEXT,
        cli_session_id      TEXT,
        event_at            TIMESTAMPTZ NOT NULL,
        wake_reason         TEXT NOT NULL CHECK (wake_reason IN (
          'human_message', 'heartbeat', 'peer_message', 'orchestrator_message',
          'wait_complete', 'child_result', 'reminder', 'other'
        )),
        empty_turn          BOOLEAN NOT NULL,
        terminal_message_id BIGINT NOT NULL,
        prompt_message_id   BIGINT,
        source              TEXT NOT NULL CHECK (source IN ('live', 'backfill')),
        created_at          TIMESTAMPTZ NOT NULL DEFAULT now()
      )
    `);
    // Every reader filters by a time window; INCLUDE keeps the aggregates index-only.
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_agent_turn_facts_event_at
        ON agent_turn_facts (event_at)
        INCLUDE (agent_id, job_id, task_index, thread_id, wake_reason, empty_turn)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_agent_turn_facts_wake_reason
        ON agent_turn_facts (wake_reason, event_at)
    `);
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_agent_turn_facts_empty
        ON agent_turn_facts (event_at)
        INCLUDE (agent_id, job_id, task_index, thread_id, wake_reason)
        WHERE empty_turn
    `);
    // Late job linking (a thread's rows predating its agent_job_tasks row) updates by thread.
    await client.query(`
      CREATE INDEX IF NOT EXISTS idx_agent_turn_facts_thread_unlinked
        ON agent_turn_facts (thread_id)
        WHERE job_id IS NULL
    `);
    // Resumable cursor for the one-time bounded backfill of existing transcript rows.
    await client.query(`
      CREATE TABLE IF NOT EXISTS agent_turn_facts_backfill_state (
        singleton_id SMALLINT PRIMARY KEY CHECK (singleton_id = 1),
        floor_id     BIGINT NOT NULL,
        ceiling_id   BIGINT NOT NULL,
        cursor_id    BIGINT NOT NULL,
        turns        BIGINT NOT NULL DEFAULT 0,
        started_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
        updated_at   TIMESTAMPTZ NOT NULL DEFAULT now(),
        completed_at TIMESTAMPTZ
      )
    `);
  }

  static async down(client: Pick<PoolClient, 'query'>): Promise<void> {
    await client.query('DROP TABLE IF EXISTS agent_turn_facts_backfill_state');
    await client.query('DROP TABLE IF EXISTS agent_turn_facts');
  }
}

export const up = CreateAgentTurnFactsMigration.up;
export const down = CreateAgentTurnFactsMigration.down;
