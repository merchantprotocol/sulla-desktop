// SPDX-License-Identifier: GPL-2.0-or-later
// Token insights: models/usage keeps answering when the new insights part fails.
import { tmpdir } from 'node:os';
import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => tmpdir(), getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));
vi.mock('../../../usage/providerUsage', () => ({
  getUsageSummary: vi.fn(async() => ({ providers: [], models: [], limits: {} })),
  getTokenInsights: vi.fn(async() => { throw new Error('turn facts table missing') }),
}));

import { ModelsUsageWorker } from '../../../tools/models/usage';

describe('models/usage insights', () => {
  // Story: the existing usage summary keeps working even when "where tokens went" cannot be computed
  // Asked: 2026-12-23 · Source: token-insights brief E ("append-only insights key never breaks the summary")
  // Catches: an insights failure turning the whole usage answer into an error
  it('returns the summary with an unavailable note instead of failing', async() => {
    const response = await (new ModelsUsageWorker() as any)._validatedCall({ hours: 24 });
    expect(response.successBoolean).toBe(true);
    const parsed = JSON.parse(response.responseString);
    expect(parsed.models).toEqual([]);
    expect(parsed.insights).toEqual({ unavailable: 'turn facts table missing' });
  });
});
