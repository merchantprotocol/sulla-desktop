// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

/**
 * Runaway alarm incidents (token-insights story D). One row per incident:
 * `incident_key` = rule + agent key + incident start hour, so the alarm fires
 * at most once per agent per incident even across restarts and races.
 */
export class CreateRunawayAlarmIncidentsMigration {
  static readonly up = `
    CREATE TABLE IF NOT EXISTS runaway_alarm_incidents (
      incident_key TEXT PRIMARY KEY,
      rule TEXT NOT NULL CHECK (rule IN ('agent_empty_turns', 'fleet_turns')),
      agent_key TEXT NOT NULL,
      agent_id TEXT,
      agent_label TEXT,
      job_id TEXT,
      task_index INTEGER,
      thread_id TEXT,
      dominant_wake_reason TEXT,
      turns INTEGER NOT NULL DEFAULT 0,
      empty_turns INTEGER NOT NULL DEFAULT 0,
      threshold INTEGER NOT NULL,
      tokens_last_hour BIGINT NOT NULL DEFAULT 0,
      window_start TIMESTAMPTZ NOT NULL,
      window_end TIMESTAMPTZ NOT NULL,
      fired_at TIMESTAMPTZ NOT NULL DEFAULT now(),
      last_over_at TIMESTAMPTZ NOT NULL,
      stop_outcome TEXT,
      manager_notified BOOLEAN NOT NULL DEFAULT false,
      action_status TEXT NOT NULL DEFAULT 'pending' CHECK (action_status IN ('pending', 'acted')),
      card_attempts INTEGER NOT NULL DEFAULT 0,
      card_delivered_at TIMESTAMPTZ,
      decision_id TEXT,
      top_agents JSONB NOT NULL DEFAULT '[]'::jsonb
    );
    CREATE INDEX IF NOT EXISTS idx_runaway_alarm_incidents_agent
      ON runaway_alarm_incidents (rule, agent_key, last_over_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runaway_alarm_incidents_fired
      ON runaway_alarm_incidents (fired_at DESC);
    CREATE INDEX IF NOT EXISTS idx_runaway_alarm_incidents_open_card
      ON runaway_alarm_incidents (fired_at) WHERE card_delivered_at IS NULL;
  `;

  static readonly down = `DROP TABLE IF EXISTS runaway_alarm_incidents;`;
}
