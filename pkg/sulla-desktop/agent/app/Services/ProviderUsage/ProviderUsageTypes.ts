// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface CliUsageRecord {
  ts: string;
  model?: string;
  input_tokens?: number;
  output_tokens?: number;
  total_tokens?: number;
  cached_input_tokens?: number;
  cache_creation_input_tokens?: number;
  cache_read_input_tokens?: number;
  cost_usd?: number;
  duration_ms?: number;
}
/**
 * Optional attribution and identity a live caller passes with a usage record.
 * Every field is null/absent for top-level chat when it isn't known.
 */
export interface UsageAttribution {
  agent_id?: string | null;
  job_id?: string | null;
  task_index?: number | null;
  thread_id?: string | null;
  cli_session_id?: string | null;
  /**
   * Stable per-turn identity shared by the live path and the transcript backfill
   * (see UsageTurnKey). Duplicate events carry the same key and are stored once.
   */
  turn_key?: string | null;
  /** Codex only: the cumulative session snapshot this delta was taken from (builds turn_key). */
  cumulative_input_tokens?: number | null;
  cumulative_output_tokens?: number | null;
  /** Claude only: the `result` event uuid (builds turn_key with cli_session_id). */
  result_uuid?: string | null;
}
export type LiveUsageRecord = Omit<CliUsageRecord, 'ts'> & { ts?: string } & UsageAttribution;

export type ProviderUsageRowSource = 'live' | 'backfill' | 'legacy_blob';
/**
 * One row of the `provider_usage_records` ledger. Column meanings are identical for
 * every provider (T3): uncachedInputTokens are input tokens NOT served from cache;
 * cacheReadTokens / cacheWriteTokens are cache hits / cache creation; outputTokens
 * include reasoning. total = uncached + cacheRead + cacheWrite + output.
 */
export interface ProviderUsageRow {
  ts: Date;
  providerId: string;
  model: string | null;
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  costUsd: number | null;
  agentId: string | null;
  jobId: string | null;
  taskIndex: number | null;
  threadId: string | null;
  cliSessionId: string | null;
  transcriptMessageId: string | null;
  source: ProviderUsageRowSource;
  dedupeKey: string;
}
export interface TokenTotals {
  uncachedInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
  totalTokens: number;
  estimatedCostUsd: number;
  records: number;
}
export interface ProviderTokenTotals extends TokenTotals {
  providerId: string;
}
export interface ProviderModelTokenTotals extends ProviderTokenTotals {
  model: string | null;
}
export interface DailyProviderTokenTotals extends ProviderModelTokenTotals {
  /** Calendar day (YYYY-MM-DD) in the requested time zone. */
  date: string;
}
export interface AgentTokenTotals extends TokenTotals {
  agentId: string | null;
  jobId: string | null;
  threadId: string | null;
  providerId: string;
}
export interface UsageLimitWindow {
  id: string;
  label: string;
  usedPercent: number;
  resetsAt: string | null;
  windowMinutes: number | null;
  capturedAt: string;
  source: 'live' | 'estimated';
}
export interface UsageLimitSnapshot {
  providerId: string;
  capturedAt: string;
  windows: UsageLimitWindow[];
}
/** Why a recorded limit window is not shown as live. */
export type UsageLimitStaleReason =
  | 'reset_passed'
  | 'captured_over_1h'
  | 'captured_before_window'
  | 'captured_in_future'
  | 'capture_time_unknown';
export type UsageLimitState = 'live' | 'stale' | 'not_reported';
export interface UsageLimitWindowReport extends UsageLimitWindow {
  state: 'live' | 'stale';
  staleReason: UsageLimitStaleReason | null;
}
/** A provider's limit windows as shown: live, stale (with reason), or not reported by the provider. */
export interface UsageLimitReport {
  providerId: string;
  state: UsageLimitState;
  staleReason: UsageLimitStaleReason | null;
  capturedAt: string | null;
  windows: UsageLimitWindowReport[];
}
export type UsageSource = { kind: 'settings'; key: string } | { kind: 'meterable'; providerId: string };
export interface UsageProviderDefinition {
  id: string;
  label: string;
  usageSource: UsageSource;
  limitSource?: { kind: 'settings'; key: string };
}
export interface UsageAggregate {
  /** uncached input + cache read + cache write + output; cached tokens are never counted twice. */
  totalTokens: number;
  /**
   * Input tokens NOT served from cache, for every provider (Codex input minus its
   * cached input; Claude input as reported). Same value as uncachedInputTokens.
   */
  inputTokens: number;
  uncachedInputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  estimatedCostUsd: number;
  cacheSavingsUsd: number;
  pricedTokens: number;
}
export interface ProviderUsageSummary extends UsageAggregate {
  id: string;
  label: string;
  records: number;
}
export interface ModelUsageSummary extends UsageAggregate {
  providerId: string;
  providerLabel: string;
  model: string;
  records: number;
  cacheHitRate: number;
  estimatedCostPerMillionTokens: number | null;
}
export interface DailyUsageSummary extends UsageAggregate {
  date: string;
  providers: Array<{ id: string; label: string; totalTokens: number }>;
}
export interface UnpricedModelUsage {
  providerId: string;
  model: string;
  totalTokens: number;
  requestCount: number;
}
export interface UsagePricingCoverage {
  catalogVersion: string;
  catalogHash: string;
  referenceTime: string;
  pricedTokens: number;
  unpricedTokens: number;
  totalTokens: number;
  pricingCoverageRatio: number;
  unpricedModels: UnpricedModelUsage[];
}
export interface UsageSummary {
  generatedAt: string;
  windowHours: number;
  profileId: string;
  totals: UsageAggregate;
  providers: ProviderUsageSummary[];
  models: ModelUsageSummary[];
  daily: DailyUsageSummary[];
  /** Providers with a limit source always report; others have no quota concept and stay null. */
  limits: Record<string, UsageLimitReport | null>;
  pricing: UsagePricingCoverage;
}
export interface NormalizedUsageRecord extends CliUsageRecord {
  providerId: string;
  providerLabel: string;
}
export interface MeterableUsageRow {
  quantity: number;
  source: string;
  metadata: Record<string, unknown>;
  created_at: string;
}
