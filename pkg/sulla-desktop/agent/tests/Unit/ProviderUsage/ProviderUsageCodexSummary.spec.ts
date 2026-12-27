// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProviderUsageRecordRepository } from '../../../app/Repositories/ProviderUsageRecordRepository';
import { getUsageSummary } from '../../../usage/providerUsage';

const settings = new Map<string, unknown>();
const meterableRecords: Record<string, any>[] = [];

vi.mock('../../../database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: {
    get: vi.fn((key: string, fallback: unknown) => Promise.resolve(settings.has(key) ? settings.get(key) : fallback)),
    set: vi.fn((key: string, value: unknown) => {
      settings.set(key, value);
      return Promise.resolve();
    }),
  },
}));

vi.mock('../../../database/models/MeterableUsageModel', () => ({
  MeterableUsageModel: { records: vi.fn(() => Promise.resolve(meterableRecords)) },
}));

describe('Codex provider usage summary', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-11-04T06:00:00.000Z'));
    settings.clear();
    meterableRecords.length = 0;
    // models/usage reads Codex tokens from the provider_usage_records ledger (token insights #4591).
    const codexTurn = { providerId: 'codex', model: 'gpt-5.5', uncachedInputTokens: 10, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, estimatedCostUsd: 0, records: 1 };
    vi.spyOn(ProviderUsageRecordRepository.prototype, 'aggregateByProviderModel').mockResolvedValue([codexTurn] as never);
    vi.spyOn(ProviderUsageRecordRepository.prototype, 'aggregateByDay').mockResolvedValue([{ ...codexTurn, date: '2026-11-03' }] as never);
  });

  afterEach(() => { vi.useRealTimers(); vi.restoreAllMocks() });

  it('does not add a second Codex provider when a meterable row aliases the ledger-backed Codex source', async() => {
    // risk: double counting — a Codex meterable row must not duplicate the ledger's Codex usage in the all-provider summary.
    meterableRecords.push({
      created_at: '2026-11-04T05:30:00.000Z',
      quantity: 12,
      source: 'model:OpenAI Codex',
      metadata: { provider: 'OpenAI Codex', model: 'gpt-5.5', input_tokens: 10, output_tokens: 2 },
    });

    const summary = await getUsageSummary(24, 'profile-1');
    const codexProviders = summary.providers.filter(provider => provider.id === 'codex');

    expect(codexProviders).toHaveLength(1);
    expect(codexProviders[0]).toMatchObject({ id: 'codex', records: 1, totalTokens: 12, inputTokens: 10, outputTokens: 2 });
    expect(summary.totals.totalTokens).toBe(12);
    expect(summary.models.filter(model => model.providerId === 'codex')).toHaveLength(1);
  });
});
