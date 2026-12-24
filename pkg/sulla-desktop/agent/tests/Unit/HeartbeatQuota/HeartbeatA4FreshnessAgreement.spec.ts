// Sulla Desktop · https://sulladesktop.com
// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { HeartbeatQuotaReader } from '../../../services/heartbeat-pacing/HeartbeatQuotaReader';
import { HeartbeatQuotaPacer } from '../../../services/heartbeat-pacing/HeartbeatQuotaPacer';
import { BudgetStatusWorker } from '../../../tools/budget/status';

const { usageSummary } = vi.hoisted(() => ({ usageSummary: vi.fn() }));
vi.mock('../../../services/BudgetPolicyService', () => ({ budgetPolicyService: { read: vi.fn(async() => ({ machine: { max_concurrent_workers: 3 }, providers: { codex: { pace: 'steady' } } })) } }));
vi.mock('../../../tools/agents/jobRegistry', () => ({ getRunningWorkerCount: vi.fn(async() => 0) }));
vi.mock('../../../usage/providerUsage', () => ({ getUsageSummary: usageSummary, getHeartbeatPaceDecision: vi.fn(async() => ({ providerId: 'codex' })), refreshProviderLimits: vi.fn(async() => undefined) }));

const NOW = Date.parse('2026-12-23T12:00:00.000Z');
const capturedAt = new Date(NOW - 31_000).toISOString();
const windows = [
  { id: 'primary', label: '5-hour', usedPercent: 10, resetsAt: new Date(NOW + 4 * 3_600_000).toISOString(), windowMinutes: 300, capturedAt, source: 'live' as const },
  { id: 'secondary', label: 'Weekly', usedPercent: 20, resetsAt: new Date(NOW + 84 * 3_600_000).toISOString(), windowMinutes: 10_080, capturedAt, source: 'live' as const },
];

describe('Pacer and budget/status share one freshness rule', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(NOW); });
  afterEach(() => vi.useRealTimers());

  // Story: A quota reading taken 31 seconds ago is fresh for both Heartbeat pacing and budget/status, and the fair share is computed.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C1/C2, live acceptance round 3
  // Catches: pacing calling a 31 s old reading stale (no fairSharePct) while budget/status calls it fresh, or the reverse.
  it('treats a 31 s old reading as fresh in the pacer and in budget/status', async() => {
    const snapshot = { providerId: 'codex', capturedAt, windows };
    const reader = new HeartbeatQuotaReader({
      getModelDefaults: vi.fn(async() => ({ heartbeat: { kind: 'model', choice: { mode: 'pin', provider: 'codex', model: 'm' } } } as any)),
      settings: { get: vi.fn(async(key: string) => (key === 'codexLimitSnapshot' ? snapshot : null)) },
      budget: { read: vi.fn(async() => ({ providers: { codex: { pace: 'steady' } } } as any)) },
      refreshLimits: vi.fn(async() => undefined),
    });
    const readout = await reader.read();
    const decision = new HeartbeatQuotaPacer(() => NOW).decide({
      ...readout, baseIntervalMinutes: 30, currentIntervalMinutes: 30, currentWorkSize: 1,
      budgetPace: readout.budgetPace ?? 'steady', previousBurnEstimate: null, previousSnapshot: null, pauseUntil: null, holdUntil: null, lastRunStartedAtMs: NOW,
    } as any);

    usageSummary.mockResolvedValue({ limits: { codex: { providerId: 'codex', capturedAt, windows } } });
    const worker = new BudgetStatusWorker({ count: vi.fn(async() => ({ running: 0, queued: 0 })) } as any, undefined, { providerInfo: vi.fn(async() => [{ id: 'codex', connected: true, status: 'connected' }]) } as any);
    const status = (await (worker as any)._validatedCall()).result.providerLimits.codex;

    expect(readout.dataState).toBe('fresh');
    expect(decision.dataState).toBe('fresh');
    expect(typeof decision.fairSharePercent).toBe('number');
    expect(status.state).toBe('fresh');
    expect(status.windows.map((w: any) => w.state)).toEqual(['fresh', 'fresh']);
  });

  // Story: Claude Code pacing works from a 31 s old weekly-only reading; the pacer and budget/status both call it fresh.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C2/C5, live acceptance round 3
  // Catches: a missing 5-hour window turning a live weekly reading into "missing"/stale (no fair share) in the pacer while budget/status says fresh.
  it('treats a seven_day-only Claude reading 31 s old as fresh everywhere, with a numeric fair share', async() => {
    const weekly = { id: 'seven_day', label: 'Weekly', usedPercent: 35, resetsAt: new Date(NOW + 5 * 86_400_000).toISOString(), windowMinutes: 10_080, capturedAt, source: 'live' as const };
    const snapshot = { providerId: 'claude-code', capturedAt, windows: [weekly] };
    const reader = new HeartbeatQuotaReader({
      getModelDefaults: vi.fn(async() => ({ heartbeat: { kind: 'model', choice: { mode: 'pin', provider: 'claude-code', model: 'm' } } } as any)),
      settings: { get: vi.fn(async(key: string) => (key === 'claudeCodeLimitSnapshot' ? snapshot : null)) },
      budget: { read: vi.fn(async() => ({ providers: { 'claude-code': { pace: 'steady' } } } as any)) },
      refreshLimits: vi.fn(async() => undefined),
    });
    const readout = await reader.read();
    const decision = new HeartbeatQuotaPacer(() => NOW).decide({
      ...readout, baseIntervalMinutes: 30, currentIntervalMinutes: 30, currentWorkSize: 1,
      budgetPace: readout.budgetPace ?? 'steady', previousBurnEstimate: null, previousSnapshot: null, pauseUntil: null, holdUntil: null, lastRunStartedAtMs: NOW,
    } as any);
    usageSummary.mockResolvedValue({ limits: { 'claude-code': snapshot } });
    const worker = new BudgetStatusWorker({ count: vi.fn(async() => ({ running: 0, queued: 0 })) } as any, undefined, { providerInfo: vi.fn(async() => [{ id: 'claude-code', connected: true, status: 'connected' }]) } as any);
    const status = (await (worker as any)._validatedCall()).result.providerLimits['claude-code'];

    expect(readout.dataState).toBe('fresh');
    expect(decision.dataState).toBe('fresh');
    expect(typeof decision.fairSharePercent).toBe('number');
    expect(status.state).toBe('fresh');
  });
});
