// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { QuotaFreshness } from '../../../app/Services/ProviderUsage/QuotaFreshness';
import { HeartbeatQuotaReader } from '../../../services/heartbeat-pacing/HeartbeatQuotaReader';

describe('Heartbeat quota reader', () => {
  // Story: Jonathon's Heartbeat reads live quota and Budgeter pace for the provider it actually runs on
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, C1
  // Catches: pacing Claude work from Codex quota, ignoring Budgeter pace, or using a cached snapshot without refreshing it
  it('resolves the assigned agent provider, refreshes it, and returns its weekly/5-hour windows and pace', async() => {
    const refreshLimits = vi.fn(async() => undefined);
    const capturedAt = '2026-12-23T12:00:00.000Z';
    const reader = new HeartbeatQuotaReader({
      getModelDefaults: vi.fn(async() => ({ heartbeat: { kind: 'agent', agentId: 'heartbeat' } } as any)),
      resolveDefaultChoice: vi.fn(async() => ({ agent: { agentId: 'heartbeat' } } as any)),
      findAgentBySlug: vi.fn(async() => ({ provider: 'OpenAI Codex' } as any)),
      settings: { get: vi.fn(async(key: string) => key === 'codexLimitSnapshot' ? { providerId: 'codex', capturedAt, windows: [
        { id: 'primary_window', usedPercent: 12, resetsAt: '2026-12-23T16:00:00.000Z', windowMinutes: 300, capturedAt, source: 'live' },
        { id: 'secondary', usedPercent: 44, resetsAt: '2026-12-27T12:00:00.000Z', windowMinutes: 10_080, capturedAt, source: 'live' },
      ] } : null) },
      freshness: new QuotaFreshness(() => new Date(capturedAt)),
      budget: { read: vi.fn(async() => ({ providers: { codex: { pace: 'conserve' } } } as any)) },
      refreshLimits,
    });
    const result = await reader.read();
    expect(refreshLimits).toHaveBeenCalledWith('codex');
    expect(result).toMatchObject({ providerId: 'codex', dataState: 'fresh', budgetPace: 'conserve', weeklyWindow: { id: 'secondary', usedPercent: 44 }, fiveHourWindow: { id: 'primary_window', usedPercent: 12 } });
  });
});
