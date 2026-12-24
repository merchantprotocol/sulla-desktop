// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { PostgresConnection } from '@sulla/foundation/postgres';
import type {
  NewRunawayIncident,
  RunawayAgentWindowCounts,
  RunawayIncident,
  RunawayRule,
  RunawayStopOutcome,
} from '../Services/RunawayAlarm/RunawayAlarmTypes';

type Row = Record<string, unknown>;

/**
 * Durable runaway-alarm incidents (table `runaway_alarm_incidents`, migration
 * 0222). The primary key is the dedupe key (rule + agent + incident start
 * hour), so an INSERT that loses a race or repeats after a restart is a no-op
 * and the alarm acts at most once per incident.
 */
export class AlarmIncidentRepository {
  constructor(private readonly connection: Pick<PostgresConnection, 'select' | 'run'>) {}

  /** The newest incident for this agent under this rule, if any. */
  async latestForAgent(rule: RunawayRule, agentKey: string): Promise<{ id: string; lastOverAt: Date } | undefined> {
    const rows = await this.connection.select(`SELECT incident_key, last_over_at FROM runaway_alarm_incidents
      WHERE rule = $1 AND agent_key = $2 ORDER BY last_over_at DESC LIMIT 1`, [rule, agentKey]);
    const row = rows[0];
    return row ? { id: String(row.incident_key), lastOverAt: new Date(String(row.last_over_at)) } : undefined;
  }

  /** The agent is still over its limit inside the same incident: extend it, never re-fire. */
  async touch(id: string, lastOverAt: Date, turns: number, emptyTurns: number): Promise<void> {
    await this.connection.run(`UPDATE runaway_alarm_incidents
      SET last_over_at = GREATEST(last_over_at, $2::timestamptz), turns = GREATEST(turns, $3), empty_turns = GREATEST(empty_turns, $4)
      WHERE incident_key = $1`, [id, lastOverAt.toISOString(), turns, emptyTurns]);
  }

  /** Insert a new incident; false when one with the same dedupe key already exists. */
  async insert(incident: NewRunawayIncident): Promise<boolean> {
    const rows = await this.connection.select(`INSERT INTO runaway_alarm_incidents
      (incident_key, rule, agent_key, agent_id, agent_label, job_id, task_index, thread_id, dominant_wake_reason,
       turns, empty_turns, threshold, tokens_last_hour, window_start, window_end, fired_at, last_over_at, top_agents)
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14::timestamptz,$15::timestamptz,now(),$15::timestamptz,$16::jsonb)
      ON CONFLICT (incident_key) DO NOTHING RETURNING incident_key`,
    [incident.id, incident.rule, incident.agentKey, incident.agentId, incident.agentLabel, incident.jobId, incident.taskIndex,
      incident.threadId, incident.dominantWakeReason, incident.turns, incident.emptyTurns, incident.threshold,
      Math.max(0, Math.round(incident.tokensLastHour)), incident.windowStart.toISOString(), incident.windowEnd.toISOString(),
      JSON.stringify(incident.topAgents)]);
    return rows.length === 1;
  }

  async find(id: string): Promise<RunawayIncident | undefined> {
    const rows = await this.connection.select(`SELECT * FROM runaway_alarm_incidents WHERE incident_key = $1`, [id]);
    return rows[0] ? this.map(rows[0]) : undefined;
  }

  /** Incidents whose stop has not been applied yet (crash between insert and stop). */
  async pendingActions(limit = 50): Promise<RunawayIncident[]> {
    const rows = await this.connection.select(`SELECT * FROM runaway_alarm_incidents WHERE action_status = 'pending'
      ORDER BY fired_at LIMIT $1`, [limit]);
    return rows.map(row => this.map(row));
  }

  /** Record the stop once; a second call for the same incident changes nothing. */
  async recordStop(id: string, outcome: RunawayStopOutcome, managerNotified: boolean): Promise<boolean> {
    const rows = await this.connection.select(`UPDATE runaway_alarm_incidents SET stop_outcome = $2, manager_notified = $3, action_status = 'acted'
      WHERE incident_key = $1 AND action_status = 'pending' RETURNING incident_key`, [id, outcome, managerNotified]);
    return rows.length === 1;
  }

  /** Incidents whose human card is not delivered yet, bounded by attempts and age. */
  async undeliveredCards(maxAttempts: number, since: Date, limit = 20): Promise<RunawayIncident[]> {
    const rows = await this.connection.select(`SELECT * FROM runaway_alarm_incidents
      WHERE card_delivered_at IS NULL AND action_status = 'acted' AND card_attempts < $1 AND fired_at >= $2::timestamptz
      ORDER BY fired_at LIMIT $3`, [maxAttempts, since.toISOString(), limit]);
    return rows.map(row => this.map(row));
  }

  async markCardAttempt(id: string): Promise<void> {
    await this.connection.run(`UPDATE runaway_alarm_incidents SET card_attempts = card_attempts + 1 WHERE incident_key = $1 AND card_delivered_at IS NULL`, [id]);
  }

  async markCardDelivered(id: string, decisionId: string | null): Promise<void> {
    await this.connection.run(`UPDATE runaway_alarm_incidents SET card_delivered_at = now(), decision_id = $2
      WHERE incident_key = $1 AND card_delivered_at IS NULL`, [id, decisionId]);
  }

  /** Incidents fired since `since`, newest first (story E's alarm list). */
  async listSince(since: Date, limit = 200): Promise<RunawayIncident[]> {
    const rows = await this.connection.select(`SELECT * FROM runaway_alarm_incidents WHERE fired_at >= $1::timestamptz
      ORDER BY fired_at DESC LIMIT $2`, [since.toISOString(), Math.max(1, Math.min(1000, Math.floor(limit)))]);
    return rows.map(row => this.map(row));
  }

  private map(row: Row): RunawayIncident {
    const stopOutcome = row.stop_outcome == null ? null : String(row.stop_outcome) as RunawayStopOutcome;
    return {
      id:                 String(row.incident_key),
      rule:               String(row.rule) as RunawayRule,
      agentKey:           String(row.agent_key),
      agentId:            this.text(row.agent_id),
      agentLabel:         this.text(row.agent_label),
      jobId:              this.text(row.job_id),
      taskIndex:          row.task_index == null ? null : Number(row.task_index),
      threadId:           this.text(row.thread_id),
      dominantWakeReason: this.text(row.dominant_wake_reason),
      turns:              Number(row.turns ?? 0),
      emptyTurns:         Number(row.empty_turns ?? 0),
      threshold:          Number(row.threshold ?? 0),
      tokensLastHour:     Number(row.tokens_last_hour ?? 0),
      windowStart:        new Date(String(row.window_start)),
      windowEnd:          new Date(String(row.window_end)),
      firedAt:            new Date(String(row.fired_at)),
      lastOverAt:         new Date(String(row.last_over_at)),
      stopOutcome,
      parked:             stopOutcome === 'stopped' || stopOutcome === 'already-finished',
      managerNotified:    row.manager_notified === true,
      cardDeliveredAt:    row.card_delivered_at == null ? null : new Date(String(row.card_delivered_at)),
      topAgents:          this.topAgents(row.top_agents),
    };
  }

  private text(value: unknown): string | null { return value == null ? null : String(value) }

  private topAgents(value: unknown): RunawayAgentWindowCounts[] {
    let parsed = value;
    if (typeof parsed === 'string') { try { parsed = JSON.parse(parsed) } catch { parsed = [] } }
    return Array.isArray(parsed) ? parsed as RunawayAgentWindowCounts[] : [];
  }
}
