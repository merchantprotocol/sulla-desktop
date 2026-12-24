// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { Service } from '@sulla/foundation';
import type { WakeReason } from '../../../services/telemetry/TelemetryTypes';
import type { AgentTokenTotals, UsageProviderDefinition } from './ProviderUsageTypes';
import type { QuotaInsightProjector } from './QuotaInsightProjector';
import type { RunawayIncidentMapper } from './RunawayIncidentMapper';
import type { TokenInsightsNarrator } from './TokenInsightsNarrator';
import {
  INSIGHT_WAKE_REASONS,
  type AgentInsight,
  type AgentTokenTotalsSource,
  type AgentTurnCountsRow,
  type EmptyTurnTokensSource,
  type HistoryHorizonSource,
  type InsightTokenTotals,
  type InsightsPeriod,
  type JobLabelSource,
  type ProviderPeriodInsight,
  type RunawayIncidentSource,
  type ThreadTitleSource,
  type TokenInsights,
  type TokenInsightsOptions,
  type TurnCountsSource,
  type UsageSummaryLimitsSource,
  type WakeReasonInsight,
  type WakeReasonTokensSource,
} from './TokenInsightsTypes';
import type { ZonedDayRange, ZonedDayWindows } from './ZonedDayWindows';

export interface TokenInsightsDependencies {
  ledger: AgentTokenTotalsSource;
  turns: TurnCountsSource;
  turnTokens: EmptyTurnTokensSource & WakeReasonTokensSource & HistoryHorizonSource;
  incidents: RunawayIncidentSource;
  threadTitles: ThreadTitleSource;
  jobLabels: JobLabelSource;
  limits: UsageSummaryLimitsSource;
  providers: Readonly<Record<string, UsageProviderDefinition>>;
  days: ZonedDayWindows;
  quotas: QuotaInsightProjector;
  incidentMapper: RunawayIncidentMapper;
  narrator: TokenInsightsNarrator;
  now: () => Date;
}

/** Below this share of usage records linked to a stored turn, token-on-empty-turn shares are reported as unknown. */
const MIN_TURN_LINK_COVERAGE = 0.9;
const MAX_WINDOW_HOURS = 24 * 31;
const AGENT_ROW_LIMIT = 500;
const INCIDENT_LOOKBACK_MS = 7 * 24 * 60 * 60 * 1000;

interface MergedAgent {
  key: string;
  agentId: string | null;
  jobId: string | null;
  threadId: string | null;
  totals: InsightTokenTotals;
  providerTokens: Map<string, number>;
  turns: number;
  emptyTurns: number;
  topWakeReason: WakeReason | null;
}

/**
 * "Where tokens went": composes ledger aggregates (story A), stored turn facts (story C),
 * existing limit snapshots (story B adds state) and runaway incidents (story D).
 * Every number comes from a SQL aggregate; nothing is estimated at read time.
 */
export class TokenInsightsService extends Service {
  constructor(private readonly deps: TokenInsightsDependencies) {
    super();
  }

  async build(options: TokenInsightsOptions = {}): Promise<TokenInsights> {
    const now = this.deps.now();
    const windowHours = Number.isFinite(options.windowHours) && (options.windowHours ?? 0) > 0
      ? Math.min(options.windowHours as number, MAX_WINDOW_HOURS)
      : 24 * 7;
    const topN = Math.max(1, Math.min(options.topAgents ?? 5, 25));
    const incidentsSince = new Date(now.getTime() - INCIDENT_LOOKBACK_MS);
    const windowRange: ZonedDayRange = { from: new Date(now.getTime() - windowHours * 60 * 60 * 1000), to: now };

    const [today, yesterday, window, summary, incidentRows, horizon] = await Promise.all([
      this.period('today', 'Today', this.deps.days.today(now), topN),
      this.period('yesterday', 'Yesterday', this.deps.days.yesterday(now), topN),
      this.period('window', this.windowLabel(windowHours), windowRange, topN),
      this.deps.limits.summary(1, options.profileId ?? 'default'),
      this.deps.incidents.listIncidents(incidentsSince).catch(() => [] as unknown[]),
      this.deps.turnTokens.horizon().catch(() => ({ ledgerSince: null, turnFactsSince: null })),
    ]);
    const quotas = this.deps.quotas.project(summary.limits, summary.providers);
    const incidents = this.deps.incidentMapper.map(incidentRows);
    const ledgerSince = horizon.ledgerSince ? Date.parse(horizon.ledgerSince) : Number.NaN;
    return {
      generatedAt: now.toISOString(),
      timeZone: this.deps.days.timeZone,
      today,
      yesterday,
      window,
      quotas,
      incidents,
      incidentsSince: incidentsSince.toISOString(),
      horizon: {
        ...horizon,
        windowIncomplete: !Number.isFinite(ledgerSince) || ledgerSince > windowRange.from.getTime(),
      },
      headlines: this.deps.narrator.headlines(today, yesterday, quotas, incidents, 'last 7 days'),
    };
  }

  private async period(id: InsightsPeriod['id'], label: string, range: ZonedDayRange, topN: number): Promise<InsightsPeriod> {
    const { from, to } = range;
    const [providerRows, agentRows, turnRows, wakeRows, emptyTokenRows, wakeTokenRows] = await Promise.all([
      this.deps.ledger.aggregateByProvider(from, to),
      this.deps.ledger.aggregateByAgent(from, to, AGENT_ROW_LIMIT),
      this.deps.turns.turnsByAgent(from, to),
      this.deps.turns.turnsByWakeReason(from, to),
      this.deps.turnTokens.emptyTurnTokensByProvider(from, to),
      this.deps.turnTokens.tokensByWakeReason(from, to),
    ]);

    const emptyByProvider = new Map(emptyTokenRows.map((row) => [row.providerId, row]));
    const providers: ProviderPeriodInsight[] = providerRows
      .map((row) => {
        const link = emptyByProvider.get(row.providerId);
        const coverage = link && link.records > 0 ? link.linkedRecords / link.records : 0;
        const known = coverage >= MIN_TURN_LINK_COVERAGE;
        return {
          providerId: row.providerId,
          label: this.providerLabel(row.providerId),
          records: row.records,
          ...this.totals(row),
          turnLinkCoverage: coverage,
          emptyTurnTokenShare: known && link ? this.ratio(link.emptyTurnTokens, link.linkedTokens) : null,
          emptyTurnInputShare: known && link ? this.ratio(link.emptyTurnUncachedInputTokens, link.linkedUncachedInputTokens) : null,
        };
      })
      .sort((a, b) => b.totalTokens - a.totalTokens);

    const totals = providers.reduce<InsightTokenTotals>((sum, row) => this.add(sum, row), this.zero());
    const turns = turnRows.reduce((sum, row) => sum + row.turns, 0);
    const emptyTurns = turnRows.reduce((sum, row) => sum + row.emptyTurns, 0);
    return {
      id,
      label,
      from: from.toISOString(),
      to: to.toISOString(),
      totals,
      providers,
      turns,
      emptyTurns,
      emptyTurnShare: this.ratio(emptyTurns, turns),
      topAgents: await this.topAgents(agentRows, turnRows, topN),
      wakeReasons: this.wakeReasons(wakeRows, wakeTokenRows),
    };
  }

  private async topAgents(tokenRows: AgentTokenTotals[], turnRows: AgentTurnCountsRow[], topN: number): Promise<AgentInsight[]> {
    const merged = new Map<string, MergedAgent>();
    for (const row of tokenRows) {
      const key = this.agentKey(row);
      const entry = merged.get(key) ?? this.emptyAgent(key, row);
      entry.totals = this.add(entry.totals, this.totals(row));
      entry.providerTokens.set(row.providerId, (entry.providerTokens.get(row.providerId) ?? 0) + row.totalTokens);
      merged.set(key, entry);
    }
    for (const row of turnRows) {
      const entry = merged.get(this.agentKey(row)) ?? this.byJob(merged, row.jobId);
      if (!entry) continue; // turns that spent no recorded tokens can't rank by tokens
      entry.turns += row.turns;
      entry.emptyTurns += row.emptyTurns;
      entry.topWakeReason = entry.topWakeReason ?? row.topWakeReason;
    }
    const top = [...merged.values()].sort((a, b) => b.totals.totalTokens - a.totals.totalTokens).slice(0, topN);
    const jobRefs = top.filter((row) => row.jobId).map((row) => ({ jobId: row.jobId as string, threadId: row.threadId }));
    const threadIds = top.filter((row) => !row.jobId && row.threadId).map((row) => row.threadId as string);
    const [jobLabels, titles] = await Promise.all([
      jobRefs.length ? this.deps.jobLabels.labelsForJobs(jobRefs).catch(() => ({} as Record<string, string | null>)) : {},
      threadIds.length ? this.deps.threadTitles.titlesForThreadIds(threadIds).catch(() => ({} as Record<string, string | null>)) : {},
    ]);
    return top.map((row) => {
      const providerId = [...row.providerTokens.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? 'unknown';
      const kind: AgentInsight['kind'] = row.jobId ? 'job' : row.threadId ? 'chat' : row.agentId ? 'agent' : 'unattributed';
      return {
        key: row.key,
        kind,
        label: this.agentLabel(row, kind, jobLabels, titles),
        agentId: row.agentId,
        jobId: row.jobId,
        threadId: row.threadId,
        providerId,
        providerLabel: this.providerLabel(providerId),
        ...row.totals,
        turns: row.turns,
        emptyTurns: row.emptyTurns,
        emptyTurnShare: this.ratio(row.emptyTurns, row.turns),
        topWakeReason: row.topWakeReason,
      };
    });
  }

  private agentLabel(
    row: MergedAgent,
    kind: AgentInsight['kind'],
    jobLabels: Record<string, string | null>,
    titles: Record<string, string | null>,
  ): string {
    if (kind === 'job') return jobLabels[`${row.jobId}|${row.threadId ?? ''}`] ?? (row.jobId as string);
    if (kind === 'chat') {
      const title = titles[row.threadId as string];
      if (title) return row.agentId ? `${title} · ${row.agentId}` : title;
      return row.agentId ? `${row.agentId} chat` : (row.threadId as string);
    }
    if (kind === 'agent') return row.agentId as string;
    return 'Unattributed usage';
  }

  private wakeReasons(
    rows: Array<{ wakeReason: WakeReason; turns: number; emptyTurns: number }>,
    tokenRows: Array<{ wakeReason: string; tokens: number }>,
  ): WakeReasonInsight[] {
    const totalTurns = rows.reduce((sum, row) => sum + row.turns, 0);
    const totalTokens = tokenRows.reduce((sum, row) => sum + row.tokens, 0);
    return INSIGHT_WAKE_REASONS.map((reason) => {
      const turnsRow = rows.filter((row) => row.wakeReason === reason);
      const turns = turnsRow.reduce((sum, row) => sum + row.turns, 0);
      const emptyTurns = turnsRow.reduce((sum, row) => sum + row.emptyTurns, 0);
      const tokens = tokenRows.filter((row) => row.wakeReason === reason).reduce((sum, row) => sum + row.tokens, 0);
      return {
        wakeReason: reason,
        label: this.deps.narrator.wakeLabel(reason),
        turns,
        emptyTurns,
        turnShare: this.ratio(turns, totalTurns),
        emptyTurnShare: this.ratio(emptyTurns, turns),
        tokens,
        tokenShare: this.ratio(tokens, totalTokens),
      };
    });
  }

  private agentKey(row: { agentId: string | null; jobId: string | null; threadId: string | null }): string {
    if (row.jobId) return `job:${row.jobId}|${row.threadId ?? ''}`;
    if (row.threadId) return `thread:${row.threadId}`;
    if (row.agentId) return `agent:${row.agentId}`;
    return 'unattributed';
  }

  /** A turn row whose thread id is missing on one side still belongs to its job when the job has one token row. */
  private byJob(merged: Map<string, MergedAgent>, jobId: string | null): MergedAgent | undefined {
    if (!jobId) return undefined;
    const matches = [...merged.values()].filter((row) => row.jobId === jobId);
    return matches.length === 1 ? matches[0] : undefined;
  }

  private emptyAgent(key: string, row: AgentTokenTotals): MergedAgent {
    return {
      key,
      agentId: row.agentId,
      jobId: row.jobId,
      threadId: row.threadId,
      totals: this.zero(),
      providerTokens: new Map(),
      turns: 0,
      emptyTurns: 0,
      topWakeReason: null,
    };
  }

  private totals(row: Partial<InsightTokenTotals>): InsightTokenTotals {
    return {
      uncachedInputTokens: Number(row.uncachedInputTokens) || 0,
      cacheReadTokens: Number(row.cacheReadTokens) || 0,
      cacheWriteTokens: Number(row.cacheWriteTokens) || 0,
      outputTokens: Number(row.outputTokens) || 0,
      totalTokens: Number(row.totalTokens) || 0,
      estimatedCostUsd: Number(row.estimatedCostUsd) || 0,
    };
  }

  private add(a: InsightTokenTotals, b: InsightTokenTotals): InsightTokenTotals {
    return {
      uncachedInputTokens: a.uncachedInputTokens + b.uncachedInputTokens,
      cacheReadTokens: a.cacheReadTokens + b.cacheReadTokens,
      cacheWriteTokens: a.cacheWriteTokens + b.cacheWriteTokens,
      outputTokens: a.outputTokens + b.outputTokens,
      totalTokens: a.totalTokens + b.totalTokens,
      estimatedCostUsd: a.estimatedCostUsd + b.estimatedCostUsd,
    };
  }

  private zero(): InsightTokenTotals {
    return { uncachedInputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0, estimatedCostUsd: 0 };
  }

  private ratio(part: number, whole: number): number {
    return whole > 0 ? Math.max(0, Math.min(1, part / whole)) : 0;
  }

  private providerLabel(providerId: string): string {
    return this.deps.providers[providerId]?.label
      ?? providerId.split(/[-_]/).filter(Boolean).map((part) => part[0].toUpperCase() + part.slice(1)).join(' ');
  }

  private windowLabel(hours: number): string {
    return hours % 24 === 0 ? `Last ${hours / 24} day${hours === 24 ? '' : 's'}` : `Last ${hours} hours`;
  }
}
