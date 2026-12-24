// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../../database/PostgresClient';
import { WAKE_REASONS, type WakeReason } from '../../services/telemetry/TelemetryTypes';

/**
 * Turns per agent. A delegated agent is grouped by (agentId, jobId) with
 * threadId null; a top-level chat turn (no job id) is grouped by
 * (agentId, threadId) with jobId null.
 */
export interface AgentTurnCounts {
  agentId: string | null;
  jobId: string | null;
  threadId: string | null;
  turns: number;
  emptyTurns: number;
  topWakeReason: WakeReason;
}

export interface WakeReasonCounts {
  wakeReason: WakeReason;
  turns: number;
  emptyTurns: number;
}

/**
 * One alarm candidate: a delegated task grouped by (agentId, jobId, taskIndex)
 * so the alarm can stop exactly one task, or a top-level chat grouped by
 * (agentId, threadId) with jobId and taskIndex null. The dominant reason is
 * taken over the group's empty turns (all turns when none are empty).
 */
export interface AgentWindowCounts {
  agentId: string | null;
  jobId: string | null;
  taskIndex: number | null;
  threadId: string | null;
  turns: number;
  emptyTurns: number;
  dominantWakeReason: WakeReason;
}

interface AgentTurnRow {
  agent_id: string | null;
  job_id: string | null;
  task_index?: number | null;
  thread_id: string | null;
  turns: string;
  empty_turns: string;
  wake_reason: string | null;
}

/**
 * Read-side aggregates over agent_turn_facts (one row per stored turn). Every
 * query is bounded by [from, to) on event_at and is answered from the
 * (event_at) INCLUDE(agent_id, job_id, task_index, thread_id, wake_reason, empty_turn)
 * index, so a 7-day window over >100k turns stays an index-only scan plus a
 * hash aggregate.
 */
export class TurnInsightsRepository {
  /** Group key: (agent, job) for delegated work, (agent, thread) for top-level chats. */
  private static readonly groupSql = `
    agent_id,
    job_id,
    CASE WHEN job_id IS NULL THEN thread_id END AS thread_id
  `;

  constructor(private readonly database: Pick<PostgresClient, 'query'> = postgresClient) {}

  async turnsByAgent(from: Date, to: Date): Promise<AgentTurnCounts[]> {
    const rows = await this.database.query<AgentTurnRow>(`
      SELECT ${ TurnInsightsRepository.groupSql },
             count(*)::text AS turns,
             count(*) FILTER (WHERE empty_turn)::text AS empty_turns,
             mode() WITHIN GROUP (ORDER BY wake_reason) AS wake_reason
      FROM agent_turn_facts
      WHERE event_at >= $1 AND event_at < $2
      GROUP BY 1, 2, 3
      ORDER BY count(*) DESC, agent_id NULLS LAST, job_id NULLS LAST, 3 NULLS LAST
    `, [from, to]);
    return rows.map(row => ({
      agentId:       row.agent_id,
      jobId:         row.job_id,
      threadId:      row.thread_id,
      turns:         Number(row.turns),
      emptyTurns:    Number(row.empty_turns),
      topWakeReason: this.wakeReason(row.wake_reason),
    }));
  }

  async turnsByWakeReason(from: Date, to: Date): Promise<WakeReasonCounts[]> {
    const rows = await this.database.query<{ wake_reason: string; turns: string; empty_turns: string }>(`
      SELECT wake_reason,
             count(*)::text AS turns,
             count(*) FILTER (WHERE empty_turn)::text AS empty_turns
      FROM agent_turn_facts
      WHERE event_at >= $1 AND event_at < $2
      GROUP BY wake_reason
      ORDER BY count(*) DESC, wake_reason
    `, [from, to]);
    return rows.map(row => ({
      wakeReason: this.wakeReason(row.wake_reason),
      turns:      Number(row.turns),
      emptyTurns: Number(row.empty_turns),
    }));
  }

  /** Per-agent turns and empty turns in one window, most empty turns first (the runaway alarm's input). */
  async emptyTurnsPerAgentInWindow(from: Date, to: Date): Promise<AgentWindowCounts[]> {
    const rows = await this.database.query<AgentTurnRow>(`
      SELECT agent_id,
             job_id,
             CASE WHEN job_id IS NOT NULL THEN task_index END AS task_index,
             CASE WHEN job_id IS NULL THEN thread_id END AS thread_id,
             count(*)::text AS turns,
             count(*) FILTER (WHERE empty_turn)::text AS empty_turns,
             COALESCE(
               mode() WITHIN GROUP (ORDER BY CASE WHEN empty_turn THEN wake_reason END),
               mode() WITHIN GROUP (ORDER BY wake_reason)
             ) AS wake_reason
      FROM agent_turn_facts
      WHERE event_at >= $1 AND event_at < $2
      GROUP BY 1, 2, 3, 4
      ORDER BY count(*) FILTER (WHERE empty_turn) DESC, count(*) DESC, agent_id NULLS LAST, job_id NULLS LAST, 3 NULLS LAST, 4 NULLS LAST
    `, [from, to]);
    return rows.map(row => ({
      agentId:            row.agent_id,
      jobId:              row.job_id,
      taskIndex:          row.task_index ?? null,
      threadId:           row.thread_id,
      turns:              Number(row.turns),
      emptyTurns:         Number(row.empty_turns),
      dominantWakeReason: this.wakeReason(row.wake_reason),
    }));
  }

  async fleetTurns(from: Date, to: Date): Promise<number> {
    const rows = await this.database.query<{ turns: string }>(`
      SELECT count(*)::text AS turns
      FROM agent_turn_facts
      WHERE event_at >= $1 AND event_at < $2
    `, [from, to]);
    return Number(rows[0]?.turns ?? 0);
  }

  private wakeReason(value: string | null): WakeReason {
    return (WAKE_REASONS as readonly string[]).includes(value ?? '') ? value as WakeReason : 'other';
  }
}
