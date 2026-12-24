// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WakeReason } from '../../../services/telemetry/TelemetryTypes';
import { INSIGHT_WAKE_REASONS, type RunawayIncidentInsight } from './TokenInsightsTypes';

/** Maps story D's incident rows (camelCase or snake_case) into the dashboard's view shape. */
export class RunawayIncidentMapper {
  map(rows: readonly unknown[]): RunawayIncidentInsight[] {
    return rows
      .map((row, index) => this.one(row, index))
      .filter((row): row is RunawayIncidentInsight => row !== null)
      .sort((a, b) => Date.parse(b.firedAt ?? '') - Date.parse(a.firedAt ?? '') || 0);
  }

  private one(raw: unknown, index: number): RunawayIncidentInsight | null {
    if (!raw || typeof raw !== 'object') return null;
    const row = raw as Record<string, unknown>;
    const agentId = this.text(row.agentId ?? row.agent_id);
    const jobId = this.text(row.jobId ?? row.job_id);
    const threadId = this.text(row.threadId ?? row.thread_id);
    const kind = this.text(row.kind ?? row.type) ?? 'agent_empty_turns';
    const wake = this.text(row.wakeReason ?? row.wake_reason ?? row.dominantWakeReason ?? row.dominant_wake_reason);
    const firedAt = this.time(row.firedAt ?? row.fired_at ?? row.createdAt ?? row.created_at ?? row.windowEnd ?? row.window_end);
    const status = this.text(row.status ?? row.action);
    return {
      id: this.text(row.id ?? row.incidentId ?? row.incident_id ?? row.dedupeKey ?? row.dedupe_key) ?? `incident-${index}`,
      kind,
      label: this.text(row.label ?? row.agentLabel ?? row.agent_label) ?? jobId ?? agentId ?? threadId ?? (kind.startsWith('fleet') ? 'Whole fleet' : 'Unknown agent'),
      agentId,
      jobId,
      threadId,
      wakeReason: wake && (INSIGHT_WAKE_REASONS as readonly string[]).includes(wake) ? wake as WakeReason : null,
      tokens: this.num(row.tokens ?? row.tokensSpent ?? row.tokens_spent ?? row.totalTokens ?? row.total_tokens),
      emptyTurns: this.num(row.emptyTurns ?? row.empty_turns),
      turns: this.num(row.turns),
      firedAt,
      parked: row.parked === true || row.paused === true || status === 'parked' || status === 'paused',
    };
  }

  private text(value: unknown): string | null {
    return typeof value === 'string' && value.trim() ? value.trim() : null;
  }

  private num(value: unknown): number | null {
    const n = typeof value === 'string' ? Number(value) : value;
    return typeof n === 'number' && Number.isFinite(n) ? n : null;
  }

  private time(value: unknown): string | null {
    if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.toISOString() : null;
    if (typeof value === 'number' && Number.isFinite(value)) return new Date(value).toISOString();
    if (typeof value === 'string' && Number.isFinite(Date.parse(value))) return new Date(value).toISOString();
    return null;
  }
}
