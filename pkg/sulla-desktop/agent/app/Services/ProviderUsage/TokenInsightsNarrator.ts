// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  InsightsPeriod,
  ProviderPeriodInsight,
  ProviderQuotaInsight,
  RunawayIncidentInsight,
} from './TokenInsightsTypes';
import type { WakeReason } from '../../../services/telemetry/TelemetryTypes';

const WAKE_LABELS: Readonly<Record<WakeReason, string>> = {
  human_message: 'Human message',
  heartbeat: 'Heartbeat',
  peer_message: 'Peer message',
  orchestrator_message: 'Orchestrator message',
  wait_complete: 'Wait complete',
  child_result: 'Child result',
  reminder: 'Reminder',
  other: 'Other',
};

/** Writes the "Where tokens went" plain-word sentences from already-computed facts. Never estimates. */
export class TokenInsightsNarrator {
  wakeLabel(reason: WakeReason): string {
    return WAKE_LABELS[reason] ?? 'Other';
  }

  headlines(
    today: InsightsPeriod,
    yesterday: InsightsPeriod,
    quotas: readonly ProviderQuotaInsight[],
    incidents: readonly RunawayIncidentInsight[],
    incidentWindowLabel: string,
  ): string[] {
    const lines: string[] = [];
    if (!today.totals.totalTokens && !today.turns) {
      lines.push('No tokens or agent turns recorded today yet.');
    } else {
      for (const provider of today.providers.filter((row) => row.totalTokens > 0).slice(0, 3)) {
        lines.push(this.providerLine(provider));
      }
      lines.push(this.dayOverDay(today, yesterday));
      if (today.turns) {
        lines.push(`${this.percent(today.emptyTurnShare)} of today's ${this.count(today.turns)} turns were empty (no tool call, and an empty or [SILENT] reply).`);
      }
      const top = today.topAgents[0];
      if (top && top.totalTokens > 0) {
        const woke = top.topWakeReason ? `, mostly woken by ${this.wakeLabel(top.topWakeReason).toLowerCase()}` : '';
        lines.push(`${top.label} used the most today: ${this.compact(top.totalTokens)} tokens over ${this.count(top.turns)} turns${woke}.`);
      }
      const wake = [...today.wakeReasons].sort((a, b) => b.turns - a.turns)[0];
      if (wake && wake.turns > 0) {
        lines.push(`${wake.label} woke agents most often today: ${this.count(wake.turns)} turns (${this.percent(wake.turnShare)}), ${this.percent(wake.emptyTurnShare)} of them empty.`);
      }
    }
    lines.push(this.incidentLine(incidents, incidentWindowLabel));
    for (const quota of quotas) {
      if (quota.state === 'stale') {
        const seen = quota.capturedAt ? ` (last seen ${this.date(quota.capturedAt)})` : '';
        lines.push(`${quota.providerLabel} ${quota.windowLabel.toLowerCase()} quota is stale${seen}; it may be out of date.`);
      }
    }
    return lines;
  }

  private providerLine(provider: ProviderPeriodInsight): string {
    const input = provider.uncachedInputTokens + provider.cacheReadTokens + provider.cacheWriteTokens;
    const base = `${provider.label} used ${this.compact(input)} input tokens today (${this.compact(provider.uncachedInputTokens)} not cached) and ${this.compact(provider.outputTokens)} output`;
    if (provider.emptyTurnTokenShare === null) return `${base}; the share spent on empty turns isn't known because its usage records don't link to turns.`;
    return `${base}, ${this.percent(provider.emptyTurnTokenShare)} on empty turns.`;
  }

  private dayOverDay(today: InsightsPeriod, yesterday: InsightsPeriod): string {
    const now = today.totals.totalTokens;
    const before = yesterday.totals.totalTokens;
    if (!before) return `Today so far: ${this.compact(now)} tokens; none were recorded yesterday.`;
    const change = (now - before) / before;
    const direction = change >= 0 ? `${this.percent(change)} more` : `${this.percent(-change)} less`;
    return `Today so far: ${this.compact(now)} tokens, ${direction} than all of yesterday (${this.compact(before)}).`;
  }

  private incidentLine(incidents: readonly RunawayIncidentInsight[], windowLabel: string): string {
    if (!incidents.length) return `No runaway alarms in the ${windowLabel}.`;
    const latest = incidents[0];
    const what = latest.emptyTurns !== null ? ` after ${this.count(latest.emptyTurns)} empty turns` : '';
    const action = latest.parked ? 'was paused' : 'raised an alarm';
    const plural = incidents.length === 1 ? 'alarm' : 'alarms';
    return `${incidents.length} runaway ${plural} in the ${windowLabel}; latest: ${latest.label} ${action}${what}.`;
  }

  compact(value: number): string {
    const abs = Math.abs(value);
    const units: Array<[number, string]> = [[1e12, 'T'], [1e9, 'B'], [1e6, 'M'], [1e3, 'K']];
    for (const [size, suffix] of units) {
      if (abs >= size) return `${(value / size).toFixed(1).replace(/\.0$/, '')}${suffix}`;
    }
    return String(Math.round(value));
  }

  count(value: number): string {
    return Math.round(value).toLocaleString('en-US');
  }

  percent(ratio: number): string {
    return `${Math.round(ratio * 100)}%`;
  }

  private date(iso: string): string {
    const time = new Date(iso);
    return Number.isFinite(time.getTime())
      ? time.toLocaleDateString('en-US', { timeZone: 'America/Los_Angeles', month: 'short', day: 'numeric' })
      : 'unknown';
  }
}
