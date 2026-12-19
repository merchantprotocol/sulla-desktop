// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import crypto from 'crypto';
import type { CliUsageRecord } from './ProviderUsageTypes';
import { UsageRecordCodec } from './UsageRecordCodec';

export type PricingRuleTier = 'published_list' | 'family_equivalent';
export type ResolvedPricingTier = PricingRuleTier | 'unpriced';

export interface ModelPrice {
  input: number;
  output: number;
  cacheRead?: number;
  cacheWrite?: number;
}

export interface PricingRuleDefinition {
  pricingRuleId: string;
  pattern: string;
  flags: string;
  pricingTier: PricingRuleTier;
  rates: ModelPrice;
}

export interface PricingCatalogSnapshot {
  version: string;
  hash: string;
  rules: PricingRuleDefinition[];
}

export interface ResolvedModelPricing {
  model: string;
  priced: boolean;
  pricingRuleId: string | null;
  pricingTier: ResolvedPricingTier;
  rates: ModelPrice | null;
  catalogVersion: string;
  catalogHash: string;
}

export interface CostEstimate {
  cost: number;
  cacheSavings: number;
  priced: boolean;
}

export interface DetailedCostEstimate extends CostEstimate {
  pricingRuleId: string | null;
  pricingTier: ResolvedPricingTier;
  catalogVersion: string;
  catalogHash: string;
}

export interface BillableTokenCounts {
  freshInputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  outputTokens: number;
}

interface CompiledPricingRule extends PricingRuleDefinition {
  regex: RegExp;
}

export interface PricingCatalogOptions {
  version?: string;
  rules?: ReadonlyArray<PricingRuleDefinition>;
}

export class PricingCatalog {
  private static readonly defaultVersion = '2026-12-16.1';

  private static readonly genericPlaceholderModels: Readonly<Record<string, true>> = Object.freeze({
    unknown: true,
    '(unknown model)': true,
    'claude-code': true,
    codex: true,
    antigravity: true,
    opencode: true,
    cursor: true,
    default: true,
    auto: true,
  });

  private static readonly defaultRules: ReadonlyArray<PricingRuleDefinition> = Object.freeze([
    {
      pricingRuleId: 'claude-opus',
      pattern: 'claude.*opus|(?:^|[/:])opus$',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    },
    {
      pricingRuleId: 'claude-fable',
      pattern: 'claude.*fable|(?:^|[/:])fable$',
      flags: 'i',
      pricingTier: 'family_equivalent',
      rates: { input: 5, output: 25, cacheRead: 0.5, cacheWrite: 6.25 },
    },
    {
      pricingRuleId: 'claude-sonnet',
      pattern: 'claude.*sonnet|(?:^|[/:])sonnet$',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
    },
    {
      pricingRuleId: 'claude-haiku',
      pattern: 'claude.*haiku|(?:^|[/:])haiku$',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 },
    },
    {
      pricingRuleId: 'gpt-6-astra',
      pattern: 'gpt-6[\\w.-]*astra|astra-6',
      flags: 'i',
      pricingTier: 'family_equivalent',
      rates: { input: 5, output: 25, cacheRead: 0.5 },
    },
    {
      pricingRuleId: 'gpt-6-sol',
      pattern: 'gpt-6[\\w.-]*sol',
      flags: 'i',
      pricingTier: 'family_equivalent',
      rates: { input: 2.5, output: 15, cacheRead: 0.25 },
    },
    {
      pricingRuleId: 'gpt-6-luna',
      pattern: 'gpt-6[\\w.-]*luna',
      flags: 'i',
      pricingTier: 'family_equivalent',
      rates: { input: 1.5, output: 10, cacheRead: 0.15 },
    },
    {
      pricingRuleId: 'gpt-6',
      pattern: 'gpt-6',
      flags: 'i',
      pricingTier: 'family_equivalent',
      rates: { input: 1.5, output: 10, cacheRead: 0.15 },
    },
    {
      pricingRuleId: 'gpt-5',
      pattern: 'gpt-5',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 1.25, output: 10, cacheRead: 0.125 },
    },
    {
      pricingRuleId: 'gpt-4.1',
      pattern: 'gpt-4\\.1',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 2, output: 8, cacheRead: 0.5 },
    },
    {
      pricingRuleId: 'gpt-4o',
      pattern: 'gpt-4o',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 2.5, output: 10, cacheRead: 1.25 },
    },
    {
      pricingRuleId: 'openai-o4-mini',
      pattern: '(?:^|[/:])o4-mini(?=$|[-_.])',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 1.1, output: 4.4, cacheRead: 0.275 },
    },
    {
      pricingRuleId: 'openai-o3-mini',
      pattern: '(?:^|[/:])o3-mini(?=$|[-_.])',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 1.1, output: 4.4, cacheRead: 0.55 },
    },
    {
      pricingRuleId: 'openai-o1-mini',
      pattern: '(?:^|[/:])o1-mini(?=$|[-_.])',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 1.1, output: 4.4, cacheRead: 0.55 },
    },
    {
      pricingRuleId: 'openai-o3',
      pattern: '(?:^|[/:])o3(?=$|[-_.])',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 2, output: 8, cacheRead: 0.5 },
    },
    {
      pricingRuleId: 'openai-o1',
      pattern: '(?:^|[/:])o1(?=$|[-_.])',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 15, output: 60, cacheRead: 7.5 },
    },
    {
      pricingRuleId: 'grok-code-fast',
      pattern: 'grok-code-fast',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 0.2, output: 1.5, cacheRead: 0.02 },
    },
    {
      pricingRuleId: 'grok-3-mini',
      pattern: 'grok-3-mini',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 0.3, output: 0.5, cacheRead: 0.075 },
    },
    {
      pricingRuleId: 'grok-fast',
      pattern: 'grok.*fast',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 0.2, output: 0.5, cacheRead: 0.05 },
    },
    {
      pricingRuleId: 'grok',
      pattern: 'grok',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 3, output: 15, cacheRead: 0.75 },
    },
    {
      pricingRuleId: 'gemini-pro-orchestrator-neon',
      pattern: 'gemini-pro-orchestrator-neon',
      flags: 'i',
      pricingTier: 'family_equivalent',
      rates: { input: 2.5, output: 15, cacheRead: 0.25 },
    },
    {
      pricingRuleId: 'gemini-4-neon',
      pattern: 'gemini-4[\\w.-]*neon',
      flags: 'i',
      pricingTier: 'family_equivalent',
      rates: { input: 1.25, output: 10, cacheRead: 0.125 },
    },
    {
      pricingRuleId: 'gemini-4-carbon',
      pattern: 'gemini-4[\\w.-]*carbon',
      flags: 'i',
      pricingTier: 'family_equivalent',
      rates: { input: 0.3, output: 2.5, cacheRead: 0.03 },
    },
    {
      pricingRuleId: 'gemini-4-hydrogen',
      pattern: 'gemini-4[\\w.-]*hydrogen',
      flags: 'i',
      pricingTier: 'family_equivalent',
      rates: { input: 0.1, output: 0.4, cacheRead: 0.01 },
    },
    {
      pricingRuleId: 'gemini-flash',
      pattern: 'gemini.*flash',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 0.3, output: 2.5, cacheRead: 0.03 },
    },
    {
      pricingRuleId: 'gemini-pro',
      pattern: 'gemini.*pro',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 1.25, output: 10, cacheRead: 0.125 },
    },
    {
      pricingRuleId: 'deepseek',
      pattern: 'deepseek',
      flags: 'i',
      pricingTier: 'published_list',
      rates: { input: 0.28, output: 0.42, cacheRead: 0.028 },
    },
  ]);

  readonly version: string;
  readonly hash: string;
  private readonly compiledRules: ReadonlyArray<CompiledPricingRule>;

  constructor(
    private readonly codec: UsageRecordCodec = new UsageRecordCodec(),
    options?: PricingCatalogOptions,
  ) {
    this.version = typeof options?.version === 'string' && options.version.trim()
      ? options.version.trim()
      : PricingCatalog.defaultVersion;
    const sourceRules = options?.rules ?? PricingCatalog.defaultRules;
    this.compiledRules = sourceRules.map((rule) => PricingCatalog.compileRule(rule));
    this.hash = PricingCatalog.computeHash(this.compiledRules);
  }

  static fromSnapshot(snapshot: PricingCatalogSnapshot, codec?: UsageRecordCodec): PricingCatalog {
    if (!snapshot || typeof snapshot !== 'object') {
      throw new Error('PricingCatalog snapshot must be an object');
    }
    if (typeof snapshot.version !== 'string' || !snapshot.version.trim()) {
      throw new Error('PricingCatalog snapshot requires a non-empty version');
    }
    if (!Array.isArray(snapshot.rules)) {
      throw new Error('PricingCatalog snapshot requires a rules array');
    }
    return new PricingCatalog(codec ?? new UsageRecordCodec(), {
      version: snapshot.version,
      rules: snapshot.rules,
    });
  }

  snapshot(): PricingCatalogSnapshot {
    return {
      version: this.version,
      hash: this.hash,
      rules: this.compiledRules.map((rule) => ({
        pricingRuleId: rule.pricingRuleId,
        pattern: rule.pattern,
        flags: rule.flags,
        pricingTier: rule.pricingTier,
        rates: PricingCatalog.cloneRates(rule.rates),
      })),
    };
  }

  resolvePricing(model?: string): ResolvedModelPricing {
    const normalizedModel = typeof model === 'string' ? model.trim() : '';
    if (!normalizedModel || normalizedModel.startsWith('<') || this.isGenericPlaceholder(normalizedModel)) {
      return {
        model: normalizedModel,
        priced: false,
        pricingRuleId: null,
        pricingTier: 'unpriced',
        rates: null,
        catalogVersion: this.version,
        catalogHash: this.hash,
      };
    }

    const matched = this.compiledRules.find((rule) => rule.regex.test(normalizedModel));
    if (!matched) {
      return {
        model: normalizedModel,
        priced: false,
        pricingRuleId: null,
        pricingTier: 'unpriced',
        rates: null,
        catalogVersion: this.version,
        catalogHash: this.hash,
      };
    }

    return {
      model: normalizedModel,
      priced: true,
      pricingRuleId: matched.pricingRuleId,
      pricingTier: matched.pricingTier,
      rates: PricingCatalog.cloneRates(matched.rates),
      catalogVersion: this.version,
      catalogHash: this.hash,
    };
  }

  /**
   * Price explicit billable buckets. Callers normalize provider semantics
   * first: Codex input includes cached input, while Claude's input is fresh
   * input; reasoning is intentionally absent because Codex output already
   * includes it.
   */
  estimateBillableTokens(model: string, counts: BillableTokenCounts): CostEstimate {
    const detailed = this.estimateBillableTokensWithMeta(model, counts);
    return {
      cost: detailed.cost,
      cacheSavings: detailed.cacheSavings,
      priced: detailed.priced,
    };
  }

  estimateBillableTokensWithMeta(model: string, counts: BillableTokenCounts): DetailedCostEstimate {
    const resolved = this.resolvePricing(model);
    if (!resolved.priced || !resolved.rates) {
      return {
        cost: 0,
        cacheSavings: 0,
        priced: false,
        pricingRuleId: null,
        pricingTier: 'unpriced',
        catalogVersion: this.version,
        catalogHash: this.hash,
      };
    }

    const price = resolved.rates;
    const freshInput = this.safeCount(counts.freshInputTokens);
    const cacheRead = this.safeCount(counts.cacheReadTokens);
    const cacheWrite = this.safeCount(counts.cacheWriteTokens);
    const output = this.safeCount(counts.outputTokens);
    const readRate = price.cacheRead ?? price.input;
    const writeRate = price.cacheWrite ?? price.input;
    return {
      cost: (freshInput * price.input + cacheRead * readRate + cacheWrite * writeRate + output * price.output) / 1_000_000,
      cacheSavings: (cacheRead * Math.max(0, price.input - readRate) + cacheWrite * Math.max(0, price.input - writeRate)) / 1_000_000,
      priced: true,
      pricingRuleId: resolved.pricingRuleId,
      pricingTier: resolved.pricingTier,
      catalogVersion: this.version,
      catalogHash: this.hash,
    };
  }

  estimate(
    record: CliUsageRecord,
    total: number,
    input: number,
    output: number,
    cacheRead: number,
    cacheWrite: number,
  ): CostEstimate {
    const detailed = this.estimateWithMeta(record, total, input, output, cacheRead, cacheWrite);
    return {
      cost: detailed.cost,
      cacheSavings: detailed.cacheSavings,
      priced: detailed.priced,
    };
  }

  estimateWithMeta(
    record: CliUsageRecord,
    total: number,
    input: number,
    output: number,
    cacheRead: number,
    cacheWrite: number,
  ): DetailedCostEstimate {
    const resolved = this.resolvePricing(record.model);
    if (!resolved.priced || !resolved.rates) {
      const recorded = this.codec.finite(record.cost_usd);
      return {
        cost: recorded,
        cacheSavings: 0,
        priced: recorded > 0,
        pricingRuleId: null,
        pricingTier: 'unpriced',
        catalogVersion: this.version,
        catalogHash: this.hash,
      };
    }

    const price = resolved.rates;
    const readRate = price.cacheRead ?? price.input;
    const writeRate = price.cacheWrite ?? price.input;
    const estimatedInput = input === 0 && output === 0 && cacheRead === 0 && cacheWrite === 0 ? total : input;
    return {
      cost:
        (estimatedInput * price.input + output * price.output + cacheRead * readRate + cacheWrite * writeRate) /
        1_000_000,
      cacheSavings: (cacheRead * Math.max(0, price.input - readRate)) / 1_000_000,
      priced: true,
      pricingRuleId: resolved.pricingRuleId,
      pricingTier: resolved.pricingTier,
      catalogVersion: this.version,
      catalogHash: this.hash,
    };
  }

  private isGenericPlaceholder(model: string): boolean {
    return Boolean(PricingCatalog.genericPlaceholderModels[model.toLowerCase()]);
  }

  private safeCount(value: number): number {
    return Number.isSafeInteger(value) && value >= 0 ? value : 0;
  }

  private static compileRule(rule: PricingRuleDefinition): CompiledPricingRule {
    if (!rule || typeof rule !== 'object') {
      throw new Error('PricingCatalog rule must be an object');
    }
    if (typeof rule.pricingRuleId !== 'string' || !rule.pricingRuleId.trim()) {
      throw new Error('PricingCatalog rule requires a non-empty pricingRuleId');
    }
    if (typeof rule.pattern !== 'string' || !rule.pattern) {
      throw new Error(`PricingCatalog rule ${rule.pricingRuleId} requires a non-empty pattern`);
    }
    if (rule.pricingTier !== 'published_list' && rule.pricingTier !== 'family_equivalent') {
      throw new Error(`PricingCatalog rule ${rule.pricingRuleId} has invalid pricingTier`);
    }
    const rates = PricingCatalog.validateRates(rule.pricingRuleId, rule.rates);
    const flags = typeof rule.flags === 'string' ? rule.flags : 'i';
    return {
      pricingRuleId: rule.pricingRuleId.trim(),
      pattern: rule.pattern,
      flags,
      pricingTier: rule.pricingTier,
      rates,
      regex: new RegExp(rule.pattern, flags),
    };
  }

  private static validateRates(ruleId: string, rates: ModelPrice): ModelPrice {
    if (!rates || typeof rates !== 'object') {
      throw new Error(`PricingCatalog rule ${ruleId} requires rates`);
    }
    const checkRate = (field: string, value: unknown, required: boolean): number | undefined => {
      if (value === undefined) {
        if (required) throw new Error(`PricingCatalog rule ${ruleId} requires finite non-negative ${field}`);
        return undefined;
      }
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
        throw new Error(`PricingCatalog rule ${ruleId} has invalid ${field} rate`);
      }
      return value;
    };
    return {
      input: checkRate('input', rates.input, true)!,
      output: checkRate('output', rates.output, true)!,
      cacheRead: checkRate('cacheRead', rates.cacheRead, false),
      cacheWrite: checkRate('cacheWrite', rates.cacheWrite, false),
    };
  }

  private static cloneRates(rates: ModelPrice): ModelPrice {
    const cloned: ModelPrice = {
      input: rates.input,
      output: rates.output,
    };
    if (rates.cacheRead !== undefined) cloned.cacheRead = rates.cacheRead;
    if (rates.cacheWrite !== undefined) cloned.cacheWrite = rates.cacheWrite;
    return cloned;
  }

  private static computeHash(rules: ReadonlyArray<PricingRuleDefinition>): string {
    const canonical = [...rules]
      .sort((left, right) => {
        if (left.pricingRuleId < right.pricingRuleId) return -1;
        if (left.pricingRuleId > right.pricingRuleId) return 1;
        return 0;
      })
      .map((rule) => ({
        pricingRuleId: rule.pricingRuleId,
        pattern: rule.pattern,
        flags: rule.flags,
        pricingTier: rule.pricingTier,
        rates: {
          input: rule.rates.input,
          output: rule.rates.output,
          cacheRead: rule.rates.cacheRead ?? null,
          cacheWrite: rule.rates.cacheWrite ?? null,
        },
      }));
    return crypto.createHash('sha256').update(JSON.stringify(canonical)).digest('hex');
  }
}
