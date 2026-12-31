// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { RunawayAlarmThresholds } from '../../ValueObjects/RunawayAlarmThresholds';
import { RunawayAlarmExemptionPolicy } from './RunawayAlarmExemptionPolicy';
import type { RunawayAgentWindowCounts, RunawayCandidate, RunawayRule } from './RunawayAlarmTypes';

/**
 * Pure rule evaluation over one window's counts. No I/O, no clock: the live
 * tick and the dry-run replay feed it the same way, so they fire the same.
 */
export class RunawayDetector {
  static readonly WINDOW_MS = 60 * 60_000;
  /** An agent must stay under its limit this long before a new incident can fire for it. */
  static readonly QUIET_MS = 60 * 60_000;
  static readonly FLEET_KEY = 'fleet';
  static readonly FLEET_TOP_AGENTS = 5;

  constructor(private readonly exemptions: RunawayAlarmExemptionPolicy = new RunawayAlarmExemptionPolicy()) {}

  /** Every rule breach in the window ending at `windowEnd`. Disabled rules never fire. */
  detect(windowEnd: Date, counts: readonly RunawayAgentWindowCounts[], fleetTurns: number, thresholds: RunawayAlarmThresholds): RunawayCandidate[] {
    const windowStart = new Date(windowEnd.getTime() - RunawayDetector.WINDOW_MS);
    const candidates: RunawayCandidate[] = [];
    const perAgent = thresholds.values.emptyTurnsPerAgentHour;
    if (thresholds.perAgentActive && perAgent !== null) {
      for (const row of counts) {
        if (this.count(row.emptyTurns) <= perAgent || this.exemptions.isExempt(row)) continue;
        candidates.push({
          rule: 'agent_empty_turns', agentKey: this.agentKey(row), agentId: row.agentId ?? null, jobId: row.jobId ?? null,
          taskIndex: this.taskIndex(row.taskIndex),
          threadId: row.threadId ?? null, dominantWakeReason: row.dominantWakeReason ?? null,
          turns: this.count(row.turns), emptyTurns: this.count(row.emptyTurns), threshold: perAgent,
          windowStart, windowEnd, topAgents: [],
        });
      }
    }
    const fleetLimit = thresholds.values.fleetTurnsPerHour;
    if (thresholds.fleetActive && fleetLimit !== null && this.count(fleetTurns) > fleetLimit) {
      candidates.push({
        rule: 'fleet_turns', agentKey: RunawayDetector.FLEET_KEY, agentId: null, jobId: null, taskIndex: null, threadId: null,
        dominantWakeReason: this.fleetWakeReason(counts), turns: this.count(fleetTurns),
        emptyTurns: counts.reduce((sum, row) => sum + this.count(row.emptyTurns), 0), threshold: fleetLimit,
        windowStart, windowEnd, topAgents: this.topAgents(counts),
      });
    }
    return candidates;
  }

  /** Exempt agents (subconscious memory writers) over the per-agent limit: logged quietly, never an incident. */
  exemptBreaches(counts: readonly RunawayAgentWindowCounts[], thresholds: RunawayAlarmThresholds): RunawayAgentWindowCounts[] {
    const perAgent = thresholds.values.emptyTurnsPerAgentHour;
    if (!thresholds.perAgentActive || perAgent === null) return [];
    return counts.filter(row => this.count(row.emptyTurns) > perAgent && this.exemptions.isExempt(row));
  }

  /** True when this agent or incident is exempt from the per-agent rule (cards and stops included). */
  isExempt(agent: Pick<RunawayAgentWindowCounts, 'agentId' | 'jobId' | 'threadId'>): boolean {
    return this.exemptions.isExempt(agent);
  }

  /** Stable identity of the agent a row belongs to: its job task, else its chat thread, else its agent id. */
  agentKey(row: Pick<RunawayAgentWindowCounts, 'agentId' | 'jobId' | 'threadId' | 'taskIndex'>): string {
    const taskIndex = this.taskIndex(row.taskIndex);
    if (row.jobId && taskIndex !== null) return `job:${ row.jobId }#${ taskIndex }`;
    if (row.jobId) return `job:${ row.jobId }:${ row.agentId ?? '-' }`;
    if (row.threadId) return `thread:${ row.threadId }`;
    return `agent:${ row.agentId ?? 'unknown' }`;
  }

  /** Dedupe key: rule + agent + the hour the incident started (UTC hour, ISO). */
  incidentKey(rule: RunawayRule, agentKey: string, startedAt: Date): string {
    const hour = new Date(Math.floor(startedAt.getTime() / 3_600_000) * 3_600_000).toISOString();
    return `${ rule }:${ agentKey }:${ hour }`;
  }

  /** True when the agent has been under its limit for a full hour since its last breach (or never breached). */
  isNewEpisode(lastOverAt: Date | undefined, windowEnd: Date): boolean {
    return !lastOverAt || windowEnd.getTime() - lastOverAt.getTime() >= RunawayDetector.QUIET_MS;
  }

  private topAgents(counts: readonly RunawayAgentWindowCounts[]): RunawayAgentWindowCounts[] {
    return [...counts].sort((a, b) => this.count(b.turns) - this.count(a.turns) || this.count(b.emptyTurns) - this.count(a.emptyTurns))
      .slice(0, RunawayDetector.FLEET_TOP_AGENTS);
  }

  private fleetWakeReason(counts: readonly RunawayAgentWindowCounts[]): string | null {
    const byReason = new Map<string, number>();
    for (const row of counts) if (row.dominantWakeReason) byReason.set(row.dominantWakeReason, (byReason.get(row.dominantWakeReason) ?? 0) + this.count(row.turns));
    let best: string | null = null; let bestTurns = -1;
    for (const [reason, turns] of byReason) if (turns > bestTurns) { best = reason; bestTurns = turns }
    return best;
  }

  private taskIndex(value: unknown): number | null {
    return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : null;
  }

  private count(value: unknown): number {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
  }
}
