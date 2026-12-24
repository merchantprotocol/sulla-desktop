// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../languagemodels/ProviderExecutionTransport', () => ({
  requireBrokeredContainerAuth: (context: { providerConfig?: unknown }) => context.providerConfig,
}));
vi.mock('../../../languagemodels/ModelCliStartAdmission', () => ({
  ModelCliStartAdmission: class {},
}));

import { HeartbeatQuotaPacer } from '../../../services/heartbeat-pacing/HeartbeatQuotaPacer';
import { HeartbeatQuotaReader } from '../../../services/heartbeat-pacing/HeartbeatQuotaReader';
import { QuotaFreshness } from '../../../app/Services/ProviderUsage/QuotaFreshness';

const now = '2026-12-23T12:00:00.000Z';

async function decide(usedPercent: number, resetsAt: string) {
  const reader = new HeartbeatQuotaReader({
    getModelDefaults: vi.fn(async() => ({ heartbeat: { kind: 'agent', agentId: 'heartbeat' } } as any)),
    resolveDefaultChoice: vi.fn(async() => ({ agent: { agentId: 'heartbeat' } } as any)),
    findAgentBySlug: vi.fn(async() => ({ provider: 'Claude Code' } as any)),
    settings: { get: vi.fn(async(key: string) => key === 'claudeCodeLimitSnapshot' ? {
      providerId: 'claude-code',
      capturedAt: now,
      windows: [{
        id: 'seven_day',
        usedPercent,
        resetsAt,
        windowMinutes: 10_080,
        capturedAt: now,
        source: 'live',
      }],
    } : null) },
    freshness: new QuotaFreshness(() => new Date(now)),
    budget: { read: vi.fn(async() => ({ providers: { 'claude-code': { pace: 'steady' } } } as any)) },
    refreshLimits: vi.fn(async() => undefined),
  });
  const readout = await reader.read();
  const decision = new HeartbeatQuotaPacer(() => Date.parse(now)).decide({
    ...readout,
    baseIntervalMinutes: 15,
    currentIntervalMinutes: 15,
    currentWorkSize: 1,
    previousBurnEstimate: null,
    previousSnapshot: null,
    pauseUntil: null,
    holdUntil: null,
    lastRunStartedAtMs: null,
  });
  return { readout, decision };
}

describe('Heartbeat weekly-only quota pacing', () => {
  // Story: Jonathon's Heartbeat pauses when a live weekly-only snapshot has used at least 95% with more than a day left
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, Opus must-fix
  // Catches: a missing 5-hour window making Heartbeat run despite a nearly exhausted weekly quota
  it('pauses at 96% with three days left', async() => {
    const { readout, decision } = await decide(96, '2026-12-26T12:00:00.000Z');

    expect(readout).toMatchObject({ dataState: 'fresh', fiveHourWindow: null, weeklyWindow: { id: 'seven_day', usedPercent: 96 } });
    expect(decision).toMatchObject({ mode: 'pause', workSize: 0, dataState: 'fresh' });
  });

  // Story: Jonathon's Heartbeat holds when a live weekly-only snapshot reaches its weekly target near reset
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, Opus must-fix
  // Catches: a missing 5-hour window allowing more work above the weekly target
  it('holds at 94% with twenty hours left', async() => {
    const { readout, decision } = await decide(94, '2026-12-24T08:00:00.000Z');

    expect(readout).toMatchObject({ dataState: 'fresh', fiveHourWindow: null, weeklyWindow: { id: 'seven_day', usedPercent: 94 } });
    expect(decision).toMatchObject({ mode: 'hold', workSize: 0, dataState: 'fresh' });
  });

  // Story: Jonathon's Heartbeat keeps working when a live weekly-only snapshot is safely below its guards
  // Asked: 2026-12-22 · Source: Epic C Feature Brief, Opus must-fix
  // Catches: treating every absent 5-hour window as a reason to stop useful Heartbeat work
  it('runs steadily at 40% with three days left', async() => {
    const { readout, decision } = await decide(40, '2026-12-26T12:00:00.000Z');

    expect(readout).toMatchObject({ dataState: 'fresh', fiveHourWindow: null, weeklyWindow: { id: 'seven_day', usedPercent: 40 } });
    expect(decision).toMatchObject({ mode: 'steady', workSize: 1, dataState: 'fresh' });
  });
});
