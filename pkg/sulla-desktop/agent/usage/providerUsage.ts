// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { providerUsageProvider, USAGE_PROVIDER_REGISTRY } from '../app/Providers/ProviderUsageServiceProvider';
import type { LiveUsageRecord, UsageLimitSnapshot } from '../app/Services/ProviderUsage/ProviderUsageTypes';
import type { AgentThreadTokenUsageSummary, AgentTokenUsageSample } from '@pkg/shared/agentThreadTokenUsage';
import type { TokenInsights, TokenInsightsOptions } from '../app/Services/ProviderUsage/TokenInsightsTypes';

export { USAGE_PROVIDER_REGISTRY };
export { QuotaFreshness } from '../app/Services/ProviderUsage/QuotaFreshness';
export type { QuotaFreshnessState } from '../app/Services/ProviderUsage/QuotaFreshness';
export type {
  AgentTokenTotals,
  CliUsageRecord,
  LiveUsageRecord,
  ProviderTokenTotals,
  TokenTotals,
  UsageAttribution,
  DailyUsageSummary,
  ModelUsageSummary,
  ProviderUsageSummary,
  UsageAggregate,
  UsageLimitReport,
  UsageLimitSnapshot,
  UsageLimitStaleReason,
  UsageLimitState,
  UsageLimitWindow,
  UsageLimitWindowReport,
  UsageProviderDefinition,
  UsageSummary,
} from '../app/Services/ProviderUsage/ProviderUsageTypes';
export type { AgentThreadTokenUsageSummary, AgentTokenUsageSample } from '@pkg/shared/agentThreadTokenUsage';
export type {
  AgentInsight,
  InsightsPeriod,
  ProviderPeriodInsight,
  ProviderQuotaInsight,
  RunawayIncidentInsight,
  TokenInsights,
  TokenInsightsOptions,
  WakeReasonInsight,
} from '../app/Services/ProviderUsage/TokenInsightsTypes';

export function recordCliUsage(
  providerId: string,
  record: LiveUsageRecord,
): Promise<void> {
  return providerUsageProvider.usage.record(providerId, record).then(() => undefined);
}
export function recordAgentThreadTokenUsage(sample: AgentTokenUsageSample): Promise<void> {
  return providerUsageProvider.agentThreadUsage.record(sample);
}
export function recordCliLimitSnapshot(providerId: string, snapshot: UsageLimitSnapshot): Promise<void> {
  return providerUsageProvider.usage.recordLimit(providerId, snapshot);
}
export function refreshProviderLimits(providerId: string): Promise<void> {
  return providerUsageProvider.usage.refreshLimits(providerId);
}
export function getHeartbeatPaceDecision(): Promise<Record<string, unknown> | null> {
  return providerUsageProvider.usage.heartbeatPaceDecision();
}
export function normalizeClaudeLimitSnapshot(event: unknown): UsageLimitSnapshot | null {
  return providerUsageProvider.limits.normalize('claude-code', event);
}
export function normalizeCodexLimitSnapshot(event: unknown): UsageLimitSnapshot | null {
  return providerUsageProvider.limits.normalize('codex', event);
}
export function getUsageSummary(hours = 24, profileId = 'default', providerFilter?: string) {
  return providerUsageProvider.usage.summary(hours, profileId, providerFilter);
}
export function getTokenInsights(options: TokenInsightsOptions = {}): Promise<TokenInsights> {
  return providerUsageProvider.insights.build(options);
}
export function getAgentThreadTokenUsageSummary(threadId: string): Promise<AgentThreadTokenUsageSummary> {
  return providerUsageProvider.agentThreadUsage.summary(threadId);
}
