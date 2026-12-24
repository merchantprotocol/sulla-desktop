// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WakeReason } from '../../../services/telemetry/TelemetryTypes';
import type { RunawayIncident } from '../RunawayAlarm/RunawayAlarmTypes';
import { INSIGHT_WAKE_REASONS, type RunawayIncidentInsight } from './TokenInsightsTypes';

/** Maps story D's stored incidents (`RunawayAlarmService.listIncidents`) into the dashboard's view shape, newest first. */
export class RunawayIncidentMapper {
  map(rows: readonly RunawayIncident[]): RunawayIncidentInsight[] {
    return rows
      .map(row => this.one(row))
      .sort((a, b) => Date.parse(b.firedAt ?? '') - Date.parse(a.firedAt ?? '') || 0);
  }

  private one(row: RunawayIncident): RunawayIncidentInsight {
    const wake = row.dominantWakeReason;
    return {
      id:         row.id,
      kind:       row.rule,
      label:      row.agentLabel ?? row.jobId ?? row.agentId ?? row.threadId ?? (row.rule === 'fleet_turns' ? 'Whole fleet' : 'Unknown agent'),
      agentId:    row.agentId,
      jobId:      row.jobId,
      threadId:   row.threadId,
      wakeReason: wake && (INSIGHT_WAKE_REASONS as readonly string[]).includes(wake) ? wake as WakeReason : null,
      tokens:     Number.isFinite(row.tokensLastHour) ? row.tokensLastHour : null,
      emptyTurns: row.emptyTurns,
      turns:      row.turns,
      firedAt:    this.time(row.firedAt),
      parked:     row.parked,
    };
  }

  private time(value: Date | string | null): string | null {
    if (!value) return null;
    const time = value instanceof Date ? value : new Date(value);
    return Number.isFinite(time.getTime()) ? time.toISOString() : null;
  }
}
