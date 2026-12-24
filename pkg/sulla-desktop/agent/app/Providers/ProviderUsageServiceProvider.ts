// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DesktopPostgresConnection } from '../Database/DesktopPostgresConnection';
import { ProviderUsageRepository } from '../Repositories/ProviderUsageRepository';
import { ProviderUsageRecordRepository } from '../Repositories/ProviderUsageRecordRepository';
import {
  ProviderLimitNormalizerRegistry,
  ClaudeLimitNormalizer,
  CodexLimitNormalizer,
} from '../Services/ProviderUsage/ProviderLimitNormalizers';
import { ProviderUsageService } from '../Services/ProviderUsage/ProviderUsageService';
import type { UsageProviderDefinition } from '../Services/ProviderUsage/ProviderUsageTypes';
import { LazyCodexRateLimitProbe } from '../Services/ProviderUsage/LazyCodexRateLimitProbe';
import { PricingCatalog } from '../Services/ProviderUsage/PricingCatalog';
import { UsageRecordCodec } from '../Services/ProviderUsage/UsageRecordCodec';
import { MeterableUsageNormalizer, UsageSourceNormalizerRegistry } from '../Services/ProviderUsage/UsageSourceStrategies';
import { ProviderUsageRowFactory } from '../Services/ProviderUsage/ProviderUsageRowFactory';
import { UsageTokenSplit } from '../Services/ProviderUsage/UsageTokenSplit';
import { UsageTurnKey } from '../Services/ProviderUsage/UsageTurnKey';
import { UsageWriteQueue } from '../Services/ProviderUsage/UsageWriteQueue';
import { UsageAggregator } from '../Services/ProviderUsage/UsageAggregator';
import { UsageSummaryBuilder } from '../Services/ProviderUsage/UsageSummaryBuilder';
import {
  AgentThreadTokenUsageService,
  SettingsAgentThreadTokenUsageRepository,
} from '../Services/ProviderUsage/AgentThreadTokenUsageService';
import { postgresClient } from '../../database/PostgresClient';
import { AgentJobRepository } from '../Repositories/AgentJobRepository';
import { ConversationTitleRepository } from '../Repositories/ConversationTitleRepository';
import { TokenInsightsRepository } from '../Repositories/TokenInsightsRepository';
import { TurnInsightsRepository } from '../Repositories/TurnInsightsRepository';
import { AgentJobLabelSource } from '../Services/ProviderUsage/AgentJobLabelSource';
import { LazyRunawayIncidents } from '../Services/ProviderUsage/LazyRunawayIncidents';
import { QuotaFreshness } from '../Services/ProviderUsage/QuotaFreshness';
import { QuotaInsightProjector } from '../Services/ProviderUsage/QuotaInsightProjector';
import { RunawayIncidentMapper } from '../Services/ProviderUsage/RunawayIncidentMapper';
import { TokenInsightsNarrator } from '../Services/ProviderUsage/TokenInsightsNarrator';
import { TokenInsightsService } from '../Services/ProviderUsage/TokenInsightsService';
import type { RunawayIncidentSource } from '../Services/ProviderUsage/TokenInsightsTypes';
import { ZonedDayWindows } from '../Services/ProviderUsage/ZonedDayWindows';

export const USAGE_PROVIDER_REGISTRY: Readonly<Record<string, UsageProviderDefinition>> = {
  'claude-code': {
    id: 'claude-code',
    label: 'Claude Code',
    usageSource: { kind: 'settings', key: 'claudeCodeUsage' },
    limitSource: { kind: 'settings', key: 'claudeCodeLimitSnapshot' },
  },
  codex: {
    id: 'codex',
    label: 'Codex',
    usageSource: { kind: 'settings', key: 'codexUsage' },
    limitSource: { kind: 'settings', key: 'codexLimitSnapshot' },
  },
  opencode: { id: 'opencode', label: 'OpenCode', usageSource: { kind: 'settings', key: 'opencodeUsage' } },
  antigravity: { id: 'antigravity', label: 'Google Antigravity', usageSource: { kind: 'settings', key: 'antigravityUsage' } },
  cursor: { id: 'cursor', label: 'Cursor', usageSource: { kind: 'settings', key: 'cursorUsage' } },
  grok: { id: 'grok', label: 'Grok', usageSource: { kind: 'meterable', providerId: 'grok' } },
  anthropic: { id: 'anthropic', label: 'Anthropic API', usageSource: { kind: 'meterable', providerId: 'anthropic' } },
  openai: { id: 'openai', label: 'OpenAI API', usageSource: { kind: 'meterable', providerId: 'openai' } },
  google: { id: 'google', label: 'Google API', usageSource: { kind: 'meterable', providerId: 'google' } },
  kimi: { id: 'kimi', label: 'Kimi API', usageSource: { kind: 'meterable', providerId: 'kimi' } },
  nvidia: { id: 'nvidia', label: 'NVIDIA API', usageSource: { kind: 'meterable', providerId: 'nvidia' } },
  alibaba: { id: 'alibaba', label: 'Alibaba API', usageSource: { kind: 'meterable', providerId: 'alibaba' } },
  cohere: { id: 'cohere', label: 'Cohere API', usageSource: { kind: 'meterable', providerId: 'cohere' } },
  deepseek: { id: 'deepseek', label: 'DeepSeek API', usageSource: { kind: 'meterable', providerId: 'deepseek' } },
  arcee: { id: 'arcee', label: 'Arcee API', usageSource: { kind: 'meterable', providerId: 'arcee' } },
  custom: { id: 'custom', label: 'Custom API', usageSource: { kind: 'meterable', providerId: 'custom' } },
};
export class ProviderUsageServiceProvider {
  readonly queue = new UsageWriteQueue();
  readonly usage: ProviderUsageService;
  /** Per-thread display totals for the worker chart only; fleet/agent numbers come from the ledger. */
  readonly agentThreadUsage: AgentThreadTokenUsageService;
  /** The provider usage ledger (`provider_usage_records`) for consumers outside the summary. */
  readonly ledger: ProviderUsageRecordRepository;
  readonly limits: ProviderLimitNormalizerRegistry;
  readonly insights: TokenInsightsService;
  constructor(incidents: RunawayIncidentSource = new LazyRunawayIncidents(ProviderUsageServiceProvider.loadRunawayAlarms)) {
    const now = () => new Date();
    const codec = new UsageRecordCodec(now);
    const connection = new DesktopPostgresConnection(postgresClient);
    const repository = new ProviderUsageRepository(connection);
    const ledger = new ProviderUsageRecordRepository(connection);
    this.ledger = ledger;
    const meterable = new MeterableUsageNormalizer(codec);
    const pricing = new PricingCatalog(codec);
    const split = new UsageTokenSplit(codec);
    const turnKeys = new UsageTurnKey();
    const rows = new ProviderUsageRowFactory(split, pricing, codec, turnKeys, now);
    const aggregator = new UsageAggregator(pricing, codec, now, split);
    // The settings-blob usage keys are retired (imported once by migration 0211);
    // only meterable API rows are still normalized from their own table.
    const sources = new UsageSourceNormalizerRegistry([meterable]);
    const summaryBuilder = new UsageSummaryBuilder(
      repository,
      ledger,
      sources,
      meterable,
      aggregator,
      codec,
      USAGE_PROVIDER_REGISTRY,
      now,
    );
    this.queue.start();
    const claudeLimits = new ClaudeLimitNormalizer(codec, now);
    const codexLimits = new CodexLimitNormalizer(codec, now);
    this.limits = new ProviderLimitNormalizerRegistry([claudeLimits, codexLimits]);
    const codexProbe = new LazyCodexRateLimitProbe(codexLimits, now);
    this.usage = new ProviderUsageService(
      repository,
      ledger,
      rows,
      turnKeys,
      this.queue,
      summaryBuilder,
      codec,
      USAGE_PROVIDER_REGISTRY,
      now,
      { codex: codexProbe },
    );
    this.agentThreadUsage = new AgentThreadTokenUsageService(
      new SettingsAgentThreadTokenUsageRepository(repository),
      this.queue,
      pricing,
    );
    this.insights = new TokenInsightsService({
      ledger,
      turns: new TurnInsightsRepository(connection),
      turnTokens: new TokenInsightsRepository(connection),
      incidents,
      threadTitles: new ConversationTitleRepository(connection),
      jobLabels: new AgentJobLabelSource(new AgentJobRepository(connection)),
      limits: this.usage,
      providers: USAGE_PROVIDER_REGISTRY,
      days: new ZonedDayWindows('America/Los_Angeles'),
      quotas: new QuotaInsightProjector(new QuotaFreshness(now)),
      incidentMapper: new RunawayIncidentMapper(),
      narrator: new TokenInsightsNarrator(),
      now,
    });
  }

  /** Story D's RunawayAlarmService, resolved on first use; null when it isn't registered. */
  private static async loadRunawayAlarms(): Promise<{ listIncidents(since: Date): Promise<unknown[]> } | null> {
    const module: Record<string, unknown> = await import('../Services/RunawayAlarm/RunawayAlarmService');
    const service = module.runawayAlarmService;
    return service && typeof (service as { listIncidents?: unknown }).listIncidents === 'function'
      ? service as { listIncidents(since: Date): Promise<unknown[]> }
      : null;
  }

  dispose(): Promise<void> {
    return this.queue.dispose();
  }
}
export const providerUsageProvider = new ProviderUsageServiceProvider();
