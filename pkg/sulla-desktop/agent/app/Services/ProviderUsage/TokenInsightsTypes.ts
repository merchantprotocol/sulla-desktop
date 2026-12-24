// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { WakeReason } from '../../../services/telemetry/TelemetryTypes';
import type { AgentTokenTotals, ProviderTokenTotals, UsageLimitStaleReason } from './ProviderUsageTypes';
import type { RunawayIncident } from '../RunawayAlarm/RunawayAlarmTypes';

/** The eight stored wake reasons, in display order. Classified at write time (story C). */
export const INSIGHT_WAKE_REASONS: readonly WakeReason[] = [
  'human_message',
  'heartbeat',
  'peer_message',
  'orchestrator_message',
  'wait_complete',
  'child_result',
  'reminder',
  'other',
];

// ── Ports this service consumes (implemented by stories A, C, D and existing repositories) ──

export interface AgentTokenTotalsSource {
  aggregateByProvider(from: Date, to: Date): Promise<ProviderTokenTotals[]>;
  aggregateByAgent(from: Date, to: Date, limit?: number): Promise<AgentTokenTotals[]>;
}

export interface AgentTurnCountsRow {
  agentId: string | null;
  jobId: string | null;
  threadId: string | null;
  turns: number;
  emptyTurns: number;
  topWakeReason: WakeReason | null;
}

export interface WakeReasonCountsRow {
  wakeReason: WakeReason;
  turns: number;
  emptyTurns: number;
}

export interface TurnCountsSource {
  turnsByAgent(from: Date, to: Date): Promise<AgentTurnCountsRow[]>;
  turnsByWakeReason(from: Date, to: Date): Promise<WakeReasonCountsRow[]>;
}

/** Ledger tokens joined to agent_turn_facts on turn_key (read-only SQL aggregate). */
export interface ProviderEmptyTurnTokensRow {
  providerId: string;
  records: number;
  linkedRecords: number;
  linkedTokens: number;
  emptyTurnTokens: number;
  linkedUncachedInputTokens: number;
  emptyTurnUncachedInputTokens: number;
}

export interface EmptyTurnTokensSource {
  emptyTurnTokensByProvider(from: Date, to: Date): Promise<ProviderEmptyTurnTokensRow[]>;
}

export interface WakeReasonTokensRow {
  wakeReason: string;
  tokens: number;
  uncachedInputTokens: number;
}

export interface WakeReasonTokensSource {
  tokensByWakeReason(from: Date, to: Date): Promise<WakeReasonTokensRow[]>;
}

/** How far back the retained history actually goes, so the view never implies more. */
export interface RetainedHistoryHorizon {
  /** Earliest usage record in the ledger. */
  ledgerSince: string | null;
  /** Earliest stored turn fact (wake reason / empty turn). */
  turnFactsSince: string | null;
}

export interface HistoryHorizonSource {
  horizon(): Promise<RetainedHistoryHorizon>;
}

/** Story D's incident reader (`RunawayAlarmService.listIncidents`). */
export interface RunawayIncidentSource {
  listIncidents(since: Date, limit?: number): Promise<RunawayIncident[]>;
}

export interface ThreadTitleSource {
  titlesForThreadIds(threadIds: string[]): Promise<Record<string, string | null>>;
}

export interface JobLabelSource {
  /** Label of the job task that owns `threadId` (or the first task) — null when unknown. */
  labelsForJobs(refs: ReadonlyArray<{ jobId: string; threadId: string | null }>): Promise<Record<string, string | null>>;
}

export interface UsageSummaryLimitsSource {
  summary(hours: number, profileId: string): Promise<import('./ProviderUsageTypes').UsageSummary>;
}

// ── Payload ──

export interface InsightTokenTotals {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
}

export interface ProviderPeriodInsight extends InsightTokenTotals {
  providerId: string;
  label: string;
  records: number;
  /** Share of this provider's total tokens spent on empty turns; null when too few records link to a turn. */
  emptyTurnTokenShare: number | null;
  /** Same share for uncached input tokens; null when unknown. */
  emptyTurnInputShare: number | null;
  /** Share of this provider's usage records that link to a stored turn (0..1). */
  turnLinkCoverage: number;
}

export type InsightAgentKind = 'job' | 'chat' | 'agent' | 'unattributed';

export interface AgentInsight extends InsightTokenTotals {
  key: string;
  kind: InsightAgentKind;
  label: string;
  agentId: string | null;
  jobId: string | null;
  threadId: string | null;
  /** Provider that spent the most tokens for this agent. */
  providerId: string;
  providerLabel: string;
  turns: number;
  emptyTurns: number;
  emptyTurnShare: number;
  topWakeReason: WakeReason | null;
}

export interface WakeReasonInsight {
  wakeReason: WakeReason;
  label: string;
  turns: number;
  emptyTurns: number;
  turnShare: number;
  emptyTurnShare: number;
  /** Tokens spent on turns with this wake reason (only usage records linked to a turn). */
  tokens: number;
  tokenShare: number;
}

export interface InsightsPeriod {
  id: 'today' | 'yesterday' | 'window';
  label: string;
  from: string;
  to: string;
  totals: InsightTokenTotals;
  providers: ProviderPeriodInsight[];
  turns: number;
  emptyTurns: number;
  emptyTurnShare: number;
  topAgents: AgentInsight[];
  wakeReasons: WakeReasonInsight[];
}

export type QuotaState = 'live' | 'stale' | 'not_reported';

export interface ProviderQuotaInsight {
  key: string;
  providerId: string;
  providerLabel: string;
  windowId: string | null;
  windowLabel: string;
  usedPercent: number | null;
  resetsAt: string | null;
  capturedAt: string | null;
  state: QuotaState;
  /** Why a window isn't live (from ProviderUsageService.limits()); null when live or not reported. */
  staleReason: UsageLimitStaleReason | null;
}

export interface RunawayIncidentInsight {
  id: string;
  kind: string;
  label: string;
  agentId: string | null;
  jobId: string | null;
  threadId: string | null;
  wakeReason: WakeReason | null;
  tokens: number | null;
  emptyTurns: number | null;
  turns: number | null;
  firedAt: string | null;
  parked: boolean;
}

export interface TokenInsights {
  generatedAt: string;
  timeZone: string;
  today: InsightsPeriod;
  yesterday: InsightsPeriod;
  /** The caller's lookback window (e.g. the dashboard's 7-day range). */
  window: InsightsPeriod;
  quotas: ProviderQuotaInsight[];
  incidents: RunawayIncidentInsight[];
  incidentsSince: string;
  /** Retained-history horizon: windows reaching before these dates are incomplete. */
  horizon: RetainedHistoryHorizon & { windowIncomplete: boolean };
  /** Plain-word sentences, e.g. "Codex used 14.4B input tokens today, 74% on empty turns." */
  headlines: string[];
}

export interface TokenInsightsOptions {
  windowHours?: number;
  profileId?: string;
  topAgents?: number;
}
