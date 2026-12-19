// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ProviderUsageStore } from '../../Repositories/ProviderUsageRepository';
import type {
  MeterableUsageRow,
  NormalizedUsageRecord,
  UsageProviderDefinition,
  UsageSource,
} from './ProviderUsageTypes';
import { UsageRecordCodec } from './UsageRecordCodec';

export interface UsageSourceContext {
  since: Date;
  meterable: MeterableUsageRow[];
}
export interface UsageSourceNormalizer {
  supports(source: UsageSource): boolean;
  normalize(provider: UsageProviderDefinition, context: UsageSourceContext): Promise<NormalizedUsageRecord[]>;
}
export class SettingsUsageNormalizer implements UsageSourceNormalizer {
  constructor(
    private readonly repository: ProviderUsageStore,
    private readonly codec: UsageRecordCodec,
  ) {}
  supports(source: UsageSource): boolean {
    return source.kind === 'settings';
  }
  async normalize(provider: UsageProviderDefinition, context: UsageSourceContext): Promise<NormalizedUsageRecord[]> {
    const source = provider.usageSource as Extract<UsageSource, { kind: 'settings' }>;
    const records = this.codec.records(await this.repository.setting(source.key, '[]'));
    return records
      .filter((record) => Date.parse(record.ts) >= context.since.getTime())
      .map((record) => ({ ...record, providerId: provider.id, providerLabel: provider.label }));
  }
}
export class MeterableUsageNormalizer implements UsageSourceNormalizer {
  private static readonly providerAliases: Readonly<Record<string, string>> = Object.freeze({
    'claude code': 'claude-code',
    claudecode: 'claude-code',
    'claude-code': 'claude-code',
    'openai codex': 'codex',
    codex: 'codex',
    'google antigravity': 'antigravity',
    antigravity: 'antigravity',
    opencode: 'opencode',
    'open code': 'opencode',
    'cursor agent': 'cursor',
    cursor: 'cursor',
    grok: 'grok',
    'grok (xai)': 'grok',
    xai: 'grok',
    openai: 'openai',
    'openai api': 'openai',
    anthropic: 'anthropic',
    'anthropic api': 'anthropic',
    google: 'google',
    'google ai': 'google',
    'google api': 'google',
    kimi: 'kimi',
    'kimi api': 'kimi',
    nvidia: 'nvidia',
    'nvidia api': 'nvidia',
    alibaba: 'alibaba',
    'alibaba api': 'alibaba',
    cohere: 'cohere',
    'cohere api': 'cohere',
    deepseek: 'deepseek',
    'deepseek api': 'deepseek',
    arcee: 'arcee',
    'arcee api': 'arcee',
    custom: 'custom',
    'custom api': 'custom',
  });

  constructor(private readonly codec: UsageRecordCodec) {}
  supports(source: UsageSource): boolean {
    return source.kind === 'meterable';
  }
  async normalize(provider: UsageProviderDefinition, context: UsageSourceContext): Promise<NormalizedUsageRecord[]> {
    const source = provider.usageSource as Extract<UsageSource, { kind: 'meterable' }>;
    const canonicalSourceId = this.canonicalProviderId(source.providerId);
    return context.meterable
      .filter((record) => this.providerId(record) === canonicalSourceId)
      .map((record) => this.convert(record, provider));
  }
  canonicalProviderId(raw: string): string {
    const trimmed = raw.trim();
    if (!trimmed) return '';
    const normalized = trimmed.toLowerCase().replace(/\s+/g, ' ');
    return MeterableUsageNormalizer.providerAliases[normalized] ?? normalized;
  }
  providerId(record: MeterableUsageRow): string {
    const metadata = record.metadata ?? {};
    const raw = typeof metadata.provider === 'string' && metadata.provider.trim()
      ? metadata.provider
      : record.source.replace(/^model:/, '');
    return this.canonicalProviderId(raw);
  }
  convert(record: MeterableUsageRow, provider: UsageProviderDefinition): NormalizedUsageRecord {
    const metadata = record.metadata ?? {};
    const input = this.codec.finite(metadata.input_tokens ?? metadata.prompt_tokens);
    const output = this.codec.finite(metadata.output_tokens ?? metadata.completion_tokens);
    return {
      ...this.codec.sanitize({
        ts: record.created_at,
        model: typeof metadata.model === 'string' ? metadata.model : undefined,
        input_tokens: input || undefined,
        output_tokens: output || undefined,
        total_tokens: Number(record.quantity),
        cached_input_tokens: this.codec.finite(metadata.cached_input_tokens) || undefined,
        cache_read_input_tokens: this.codec.finite(metadata.cache_read_input_tokens) || undefined,
        cache_creation_input_tokens: this.codec.finite(metadata.cache_creation_input_tokens) || undefined,
      }),
      providerId: provider.id,
      providerLabel: provider.label,
    };
  }
}
export class UsageSourceNormalizerRegistry {
  constructor(private readonly strategies: UsageSourceNormalizer[]) {}
  normalize(provider: UsageProviderDefinition, context: UsageSourceContext): Promise<NormalizedUsageRecord[]> {
    const strategy = this.strategies.find((candidate) => candidate.supports(provider.usageSource));
    if (!strategy) throw new Error(`No usage normalizer for ${provider.usageSource.kind}`);
    return strategy.normalize(provider, context);
  }
}
