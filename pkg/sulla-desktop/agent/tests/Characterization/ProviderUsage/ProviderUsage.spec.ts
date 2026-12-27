// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ProviderUsageRecordsMigration } from '../../../database/migrations/0220_provider_usage_records';

const settings = new Map<string, unknown>();
const meterableRecords: Array<Record<string, any>> = [];

/** The provider_usage_records ledger lives in Postgres; an in-process PGlite stands in for the Desktop pool. */
const ledgerDatabase = vi.hoisted(() => new class {
  database: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[]; affectedRows?: number }> } | undefined;

  async queryWithResult(sql: string, params: unknown[] = []) {
    if (!this.database) throw new Error('ledger database is not open');
    const result = await this.database.query(sql, params);
    return { rows: result.rows, rowCount: result.affectedRows ?? result.rows.length };
  }
}());

vi.mock('../../../database/PostgresClient', () => ({ postgresClient: ledgerDatabase }));

vi.mock('../../../database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: {
    get: vi.fn(async(key: string, fallback: unknown) => settings.has(key) ? settings.get(key) : fallback),
    set: vi.fn(async(key: string, value: unknown) => { settings.set(key, value) }),
  },
}));

vi.mock('../../../database/models/MeterableUsageModel', () => ({
  MeterableUsageModel: { records: vi.fn(async() => meterableRecords) },
}));

import {
  getUsageSummary,
  normalizeClaudeLimitSnapshot,
  normalizeCodexLimitSnapshot,
  recordCliUsage,
} from '../../../usage/providerUsage';

describe('provider usage characterization', () => {
  let pglite: PGlite | undefined;

  beforeEach(async() => {
    // Only the clock is faked: PGlite needs real timers.
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2026-11-04T06:00:00.000Z'));
    settings.clear();
    meterableRecords.length = 0;
    pglite = new PGlite();
    await pglite.exec(ProviderUsageRecordsMigration.up);
    ledgerDatabase.database = pglite;
  });

  afterEach(async() => {
    vi.useRealTimers();
    ledgerDatabase.database = undefined;
    await pglite?.close();
    pglite = undefined;
  });

  it('pins Claude and Codex limit normalization golden outputs', () => {
    // risk: provider payload changes silently corrupt displayed quota windows
    expect(normalizeClaudeLimitSnapshot({
      type: 'rate_limit_update',
      rate_limit: {
        five_hour: { utilization: 0.42, reset_time: 1_794_000_000, limit_window_seconds: 18_000 },
        seven_day_sonnet: { used_percentage: 87, resets_at: '2026-11-09T00:00:00Z' },
      },
    })).toEqual({
      providerId: 'claude-code',
      capturedAt: '2026-11-04T06:00:00.000Z',
      windows: [
        { id: 'five_hour', label: '5-hour', usedPercent: 42, resetsAt: '2026-11-06T21:20:00.000Z', windowMinutes: 300, capturedAt: '2026-11-04T06:00:00.000Z', source: 'live' },
        { id: 'seven_day_sonnet', label: 'Weekly · Sonnet', usedPercent: 87, resetsAt: '2026-11-09T00:00:00.000Z', windowMinutes: 10_080, capturedAt: '2026-11-04T06:00:00.000Z', source: 'live' },
      ],
    });
    expect(normalizeCodexLimitSnapshot({ msg: { info: { rate_limits: {
      primary_window: { used_percent: 25, reset_at: '2026-11-04T10:00:00Z' },
      secondary: { percent_used: 60, window_minutes: 10_080 },
    } } } })).toEqual({
      providerId: 'codex',
      capturedAt: '2026-11-04T06:00:00.000Z',
      windows: [
        { id: 'primary_window', label: '5-hour', usedPercent: 25, resetsAt: '2026-11-04T10:00:00.000Z', windowMinutes: 300, capturedAt: '2026-11-04T06:00:00.000Z', source: 'live' },
        { id: 'secondary', label: 'Weekly', usedPercent: 60, resetsAt: null, windowMinutes: 10_080, capturedAt: '2026-11-04T06:00:00.000Z', source: 'live' },
      ],
    });
  });

  it('pins mixed settings and ledger aggregation golden output', async() => {
    // risk: usage totals and estimated spend become inaccurate during extraction
    // CLI usage is written to the provider_usage_records ledger through the live write path (the
    // settings-blob usage keys were retired by 14688ace); a record outside the window must not count.
    await recordCliUsage('claude-code', { ts: '2026-11-04T05:00:00.000Z', model: 'claude-sonnet-4', input_tokens: 1_000_000, output_tokens: 100_000, cache_read_input_tokens: 200_000, cli_session_id: 'session-1', result_uuid: 'result-1' } as never);
    await recordCliUsage('claude-code', { ts: '2026-11-02T05:00:00.000Z', model: 'old', input_tokens: 999, cli_session_id: 'session-0', result_uuid: 'result-0' } as never);
    meterableRecords.push({
      created_at: '2026-11-04T04:00:00.000Z', quantity: 500_000, source: 'model:openai',
      metadata: { provider: 'openai', model: 'gpt-5-mini', input_tokens: 400_000, output_tokens: 100_000, cached_input_tokens: 50_000 },
    }, {
      created_at: '2026-11-04T03:00:00.000Z', quantity: 10, source: 'model:acme',
      metadata: { provider: 'acme', model: 'custom-v1', cost_usd: 0.25 },
    });

    const summary = await getUsageSummary(24, 'profile-1');
    expect({
      windowHours: summary.windowHours,
      profileId: summary.profileId,
      totals: summary.totals,
      providers: summary.providers.filter(provider => provider.records > 0),
      models: summary.models,
      daily: summary.daily,
    }).toEqual({
      windowHours: 24,
      profileId: 'profile-1',
      // T3 token columns (bc1fc513 / 14688ace): total = uncached input + cache read + cache write + output,
      // for every provider. Claude and meterable APIs report input excluding cache (UsageTokenSplit), and a
      // row with only a total counts it as uncached input. Costs and cache savings are unchanged.
      totals: { totalTokens: 1_850_010, inputTokens: 1_400_010, uncachedInputTokens: 1_400_010, outputTokens: 200_000, cacheReadTokens: 250_000, cacheWriteTokens: 0, estimatedCostUsd: 6.06625, cacheSavingsUsd: 0.5962500000000001, pricedTokens: 1_850_000 },
      providers: [
        { id: 'claude-code', label: 'Claude Code', records: 1, totalTokens: 1_300_000, inputTokens: 1_000_000, uncachedInputTokens: 1_000_000, outputTokens: 100_000, cacheReadTokens: 200_000, cacheWriteTokens: 0, estimatedCostUsd: 4.56, cacheSavingsUsd: 0.54, pricedTokens: 1_300_000 },
        { id: 'openai', label: 'OpenAI API', records: 1, totalTokens: 550_000, inputTokens: 400_000, uncachedInputTokens: 400_000, outputTokens: 100_000, cacheReadTokens: 50_000, cacheWriteTokens: 0, estimatedCostUsd: 1.50625, cacheSavingsUsd: 0.05625, pricedTokens: 550_000 },
        { id: 'acme', label: 'Acme', records: 1, totalTokens: 10, inputTokens: 10, uncachedInputTokens: 10, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, estimatedCostUsd: 0, cacheSavingsUsd: 0, pricedTokens: 0 },
      ],
      models: expect.any(Array),
      daily: expect.any(Array),
    });
    expect(summary.models.map(model => [model.providerId, model.model, model.totalTokens])).toEqual([
      ['claude-code', 'claude-sonnet-4', 1_300_000], ['openai', 'gpt-5-mini', 550_000], ['acme', 'custom-v1', 10],
    ]);
    expect(summary.daily.at(-1)?.totalTokens).toBe(1_850_010);
  });
});
