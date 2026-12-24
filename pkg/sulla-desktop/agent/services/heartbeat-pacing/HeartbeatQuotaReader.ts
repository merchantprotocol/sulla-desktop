// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { SullaSettingsModel } from '../../database/models/SullaSettingsModel';
import { HeartbeatRunAuditModel } from '../../database/models/HeartbeatRunAuditModel';
import { agentDefinitionService } from '../AgentDefinitionService';
import { budgetPolicyService, type BudgetPolicyService, type ProviderPace } from '../BudgetPolicyService';
import { getModelDefaults, resolveDefaultChoice } from '../../languagemodels/modelDefaults';
import { MeterableUsageNormalizer } from '../../app/Services/ProviderUsage/UsageSourceStrategies';
import { QuotaFreshness } from '../../app/Services/ProviderUsage/QuotaFreshness';
import { UsageRecordCodec } from '../../app/Services/ProviderUsage/UsageRecordCodec';
import type { UsageLimitSnapshot, UsageLimitWindow } from '../../app/Services/ProviderUsage/ProviderUsageTypes';

export interface HeartbeatQuotaReadout {
  providerId: string | null;
  weeklyWindow: UsageLimitWindow | null;
  fiveHourWindow: UsageLimitWindow | null;
  dataState: 'fresh' | 'stale' | 'missing';
  budgetPace: ProviderPace | null;
}

interface HeartbeatQuotaReaderDependencies {
  settings?: Pick<typeof SullaSettingsModel, 'get'>;
  budget?: Pick<BudgetPolicyService, 'read'>;
  codec?: UsageRecordCodec;
  freshness?: QuotaFreshness;
  canonicalizer?: Pick<MeterableUsageNormalizer, 'canonicalProviderId'>;
  getModelDefaults?: typeof getModelDefaults;
  resolveDefaultChoice?: typeof resolveDefaultChoice;
  findAgentBySlug?: typeof agentDefinitionService.findBySlug;
  lastActualProvider?: () => Promise<string | null>;
  refreshLimits?: (providerId: string) => Promise<void>;
}

/** Resolves only defensible provider/quota evidence; unknown providers stay missing. */
export class HeartbeatQuotaReader {
  private readonly settings: Pick<typeof SullaSettingsModel, 'get'>;
  private readonly budget: Pick<BudgetPolicyService, 'read'>;
  private readonly codec: UsageRecordCodec;
  private readonly freshness: QuotaFreshness;
  private readonly canonicalizer: Pick<MeterableUsageNormalizer, 'canonicalProviderId'>;
  private readonly getModelDefaults: typeof getModelDefaults;
  private readonly resolveDefaultChoice: typeof resolveDefaultChoice;
  private readonly findAgentBySlug: typeof agentDefinitionService.findBySlug;
  private readonly lastActualProvider: () => Promise<string | null>;
  private readonly refreshLimits: (providerId: string) => Promise<void>;

  constructor(dependencies: HeartbeatQuotaReaderDependencies = {}) {
    this.settings = dependencies.settings ?? SullaSettingsModel;
    this.budget = dependencies.budget ?? budgetPolicyService;
    this.codec = dependencies.codec ?? new UsageRecordCodec();
    this.freshness = dependencies.freshness ?? new QuotaFreshness();
    this.canonicalizer = dependencies.canonicalizer ?? new MeterableUsageNormalizer(this.codec);
    this.getModelDefaults = dependencies.getModelDefaults ?? getModelDefaults;
    this.resolveDefaultChoice = dependencies.resolveDefaultChoice ?? resolveDefaultChoice;
    this.findAgentBySlug = dependencies.findAgentBySlug ?? agentDefinitionService.findBySlug;
    this.lastActualProvider = dependencies.lastActualProvider ?? (() => HeartbeatRunAuditModel.lastActualProvider());
    this.refreshLimits = dependencies.refreshLimits ?? (providerId => this.refreshProviderLimits(providerId));
  }

  async read(): Promise<HeartbeatQuotaReadout> {
    const providerId = await this.resolveProviderId();
    if (!providerId) return { providerId: null, weeklyWindow: null, fiveHourWindow: null, dataState: 'missing', budgetPace: null };

    const key = this.limitSnapshotKey(providerId);
    if (!key) return { providerId, weeklyWindow: null, fiveHourWindow: null, dataState: 'missing', budgetPace: await this.budgetPace(providerId) };
    // ProviderUsageService throttles this live probe; do not aggregate usage summaries in the tick loop.
    await this.refreshLimits(providerId).catch(() => undefined);
    const raw = await this.settings.get(key, null);
    const snapshot = this.codec.snapshot(raw);
    if (!snapshot) return { providerId, weeklyWindow: null, fiveHourWindow: null, dataState: 'missing', budgetPace: await this.budgetPace(providerId) };
    const snapshotProviderId = this.canonical(snapshot.providerId);
    if (snapshotProviderId && snapshotProviderId !== providerId) {
      return { providerId, weeklyWindow: null, fiveHourWindow: null, dataState: 'missing', budgetPace: await this.budgetPace(providerId) };
    }

    const weeklyWindow = this.weeklyWindow(snapshot);
    const fiveHourWindow = this.fiveHourWindow(snapshot);
    const weeklyState = weeklyWindow ? this.freshness.classify(weeklyWindow) : 'missing';
    const fiveHourState = fiveHourWindow ? this.freshness.classify(fiveHourWindow) : 'missing';
    const dataState = weeklyState === 'missing' || fiveHourState === 'missing'
      ? 'missing'
      : weeklyState === 'stale' || fiveHourState === 'stale' ? 'stale' : 'fresh';

    return { providerId, weeklyWindow, fiveHourWindow, dataState, budgetPace: await this.budgetPace(providerId) };
  }

  canonicalProviderId(raw: string): string {
    return this.canonicalizer.canonicalProviderId(raw);
  }

  private async resolveProviderId(): Promise<string | null> {
    try {
      const defaults = await this.getModelDefaults(true);
      const choice = defaults.heartbeat;
      if (choice.kind === 'model' && choice.choice.mode === 'pin') return this.canonical(choice.choice.provider);
      if (choice.kind === 'model') return this.canonical(await this.lastActualProvider().catch(() => null));

      // Only agent mode consults the agent definition; its own model wins over any saved fallback.
      const resolved = await this.resolveDefaultChoice(choice);
      const definition = await this.findAgentBySlug(resolved.agent.agentId).catch(() => null);
      if (definition?.model_choice?.mode === 'pin') return this.canonical(definition.model_choice.provider);
      if (typeof definition?.provider === 'string' && definition.provider.trim()) return this.canonical(definition.provider);
      if (choice.modelChoice?.mode === 'pin') return this.canonical(choice.modelChoice.provider);
    } catch {
      // If current routing settings cannot be resolved, use only the last recorded actual provider.
    }
    return this.canonical(await this.lastActualProvider().catch(() => null));
  }

  private async budgetPace(providerId: string): Promise<ProviderPace | null> {
    const policy = await this.budget.read();
    if (!policy?.providers) return null;
    for (const [rawProviderId, provider] of Object.entries(policy.providers)) {
      if (this.canonical(rawProviderId) === providerId && provider.pace) return provider.pace;
    }
    return null;
  }

  private weeklyWindow(snapshot: UsageLimitSnapshot): UsageLimitWindow | null {
    return snapshot.windows
      .filter(window => /week|seven.?day|secondary/i.test(window.id) || (window.windowMinutes ?? 0) >= 24 * 60)
      .sort((left, right) => this.trustOrder(left, right))[0] ?? null;
  }

  private fiveHourWindow(snapshot: UsageLimitSnapshot): UsageLimitWindow | null {
    return snapshot.windows
      .filter(window => /five.?hour|5.?hour|primary/i.test(window.id) || ((window.windowMinutes ?? 0) >= 240 && (window.windowMinutes ?? 0) <= 360))
      .sort((left, right) => this.trustOrder(left, right))[0] ?? null;
  }

  /**
   * A fresh window always outranks a stale one, so a rolled or old sample can
   * never stand in for a live reading; among equals the most-used window wins.
   */
  private trustOrder(left: UsageLimitWindow, right: UsageLimitWindow): number {
    const fresh = (window: UsageLimitWindow) => (this.freshness.classify(window) === 'fresh' ? 1 : 0);
    return fresh(right) - fresh(left) || right.usedPercent - left.usedPercent;
  }

  private limitSnapshotKey(providerId: string): string | null {
    if (providerId === 'claude-code') return 'claudeCodeLimitSnapshot';
    if (providerId === 'codex') return 'codexLimitSnapshot';
    return null;
  }

  private async refreshProviderLimits(providerId: string): Promise<void> {
    const { providerUsageProvider } = await import('../../app/Providers/ProviderUsageServiceProvider');
    await providerUsageProvider.usage.refreshLimits(providerId);
  }

  private canonical(raw: string | null | undefined): string | null {
    if (typeof raw !== 'string') return null;
    const canonical = this.canonicalizer.canonicalProviderId(raw);
    return canonical || null;
  }
}
