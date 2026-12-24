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
  // Story: the existing usage summary is not slowed by the heavier insights query unless asked for
  // Asked: 2026-12-24 · Source: Coding Manager brief for token-insights review fixes (models/usage insights opt-in)
  // Catches: every models/usage call building fleet-wide insights, or view:'insights' returning none
  it('builds insights only for view:insights or include_insights', async() => {
    const { getTokenInsights } = await import('../../../usage/providerUsage');
    const spy = vi.mocked(getTokenInsights);
    spy.mockClear();
    spy.mockResolvedValue({ ok: true } as never);
    const call = async(input: object) => JSON.parse((await (new ModelsUsageWorker() as any)._validatedCall(input)).responseString);
    expect('insights' in await call({ hours: 24 })).toBe(false);
    expect(spy).not.toHaveBeenCalled();
    expect((await call({ hours: 24, view: 'insights' })).insights).toEqual({ ok: true });
    expect((await call({ hours: 24, include_insights: true })).insights).toEqual({ ok: true });
    spy.mockRejectedValue(new Error('turn facts table missing'));
  });

  // Story: the existing usage summary keeps working even when "where tokens went" cannot be computed
  // Asked: 2026-12-23 · Source: token-insights brief E ("append-only insights key never breaks the summary")
  // Catches: an insights failure turning the whole usage answer into an error
  it('returns the summary with an unavailable note instead of failing', async() => {
    const response = await (new ModelsUsageWorker() as any)._validatedCall({ hours: 24, view: 'insights' });
    expect(response.successBoolean).toBe(true);
    const parsed = JSON.parse(response.responseString);
    expect(parsed.models).toEqual([]);
    expect(parsed.insights).toEqual({ unavailable: 'turn facts table missing' });
  });
});
