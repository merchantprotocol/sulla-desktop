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
  totalTokens: number;
  inputTokens: number;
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
