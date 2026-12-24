// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it, vi } from 'vitest';
import { BridgeQuotaRecorder } from '../../../app/Services/ProviderUsage/BridgeQuotaRecorder';
import { ClaudeLimitNormalizer, CodexLimitNormalizer, ProviderLimitNormalizerRegistry } from '../../../app/Services/ProviderUsage/ProviderLimitNormalizers';
import { ProviderUsageService } from '../../../app/Services/ProviderUsage/ProviderUsageService';
import { UsageRecordCodec } from '../../../app/Services/ProviderUsage/UsageRecordCodec';
import { ProviderBridgeActivity } from '../../../../vault-broker/ProviderBridgeActivity';

const NOW = new Date('2026-12-24T04:00:00.000Z');
const now = () => NOW;
const epoch = (iso: string) => String(Date.parse(iso) / 1000);
const codexHeaders = (usedPercent = '100') => ({
  'x-codex-primary-used-percent': usedPercent,
  'x-codex-primary-window-minutes': '300',
  'x-codex-primary-reset-at': epoch('2026-12-24T06:00:00Z'),
  'x-codex-secondary-used-percent': '100',
  'x-codex-secondary-window-minutes': '10080',
  'x-codex-secondary-reset-at': epoch('2026-12-28T17:00:00Z'),
});

describe('Codex live quota from bridge headers', () => {
  // Story: budget/status shows a live Codex quota (even an exhausted 100% one) instead of "missing".
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C5, live acceptance round 3
  // Catches: Codex quota headers being ignored so Codex stays "missing" while the account is in use.
  it('turns x-codex headers into the 5-hour and weekly windows', () => {
    const snapshot = new CodexLimitNormalizer(new UsageRecordCodec(), now).normalize({ headers: codexHeaders() });
    expect(snapshot?.windows).toMatchObject([
      { id: 'primary', usedPercent: 100, windowMinutes: 300 },
      { id: 'secondary', usedPercent: 100, windowMinutes: 10_080, resetsAt: '2026-12-28T17:00:00.000Z' },
    ]);
  });

  // Story: A Codex reading that arrives on a bridged response is stored once, without credentials, and refreshed when it changes.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C5, live acceptance round 3
  // Catches: the auth header being forwarded into quota capture, a write per response, or a changed percent not being stored.
  it('records bridged headers once per unchanged reading and again when usage changes', () => {
    const activity = new ProviderBridgeActivity();
    const recordLimit = vi.fn(async() => undefined);
    const registry = new ProviderLimitNormalizerRegistry([new CodexLimitNormalizer(new UsageRecordCodec(), now)]);
    const normalize = vi.spyOn(registry, 'normalize');
    new BridgeQuotaRecorder(activity, registry, { recordLimit }, now).start();
    const publish = (usedPercent: string) => activity.publishQuotaHeaders('codex', new Headers({ ...codexHeaders(usedPercent), authorization: 'Bearer x' }));

    publish('100');
    publish('100');
    expect(recordLimit).toHaveBeenCalledTimes(1);
    expect(JSON.stringify(normalize.mock.calls)).not.toContain('Bearer');
    publish('90');
    expect(recordLimit).toHaveBeenCalledTimes(2);
  });
});

describe('Claude quota windows keep one stable id each', () => {
  const normalizer = () => new ClaudeLimitNormalizer(new UsageRecordCodec(), now);
  const resetsAt = Math.floor(Date.parse('2026-12-24T06:00:00Z') / 1000);

  // Story: Claude Code's 5-hour window updates in place however the CLI names it, so Heartbeat pacing sees the live number.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C5, live acceptance round 3
  // Catches: the same window stored under two ids so the old reading never gets replaced.
  it('stores five_hour and primary under five_hour, and weekly under seven_day', () => {
    const idOf = (info: Record<string, unknown>) => normalizer().normalize({ type: 'rate_limit_event', rate_limit_info: info })?.windows.map(w => w.id);
    expect(idOf({ rateLimitType: 'five_hour', utilization: 0.42, resetsAt })).toEqual(['five_hour']);
    expect(idOf({ primary: { utilization: 0.42, resetsAt } })).toEqual(['five_hour']);
    expect(idOf({ weekly: { utilization: 0.42, resetsAt } })).toEqual(['seven_day']);
  });

  // Story: A Claude event that names no window never creates a made-up reading Heartbeat would later pace on.
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C5, live acceptance round 3
  // Catches: an unnamed rejected-status event being saved as a permanent "current" window.
  it('ignores an event with no window name', () => {
    expect(normalizer().normalize({ type: 'rate_limit_event', rate_limit_info: { status: 'rejected', resetsAt } })).toBeNull();
  });
});

describe('Stored quota snapshot', () => {
  const service = (stored: unknown) => {
    const key = 'claudeCodeLimitSnapshot';
    const settings = new Map<string, unknown>([[key, stored]]);
    const repository = { setting: vi.fn(async(key: string, fallback: unknown) => settings.get(key) ?? fallback), saveSetting: vi.fn(async(key: string, value: string) => { settings.set(key, JSON.parse(value)) }) };
    const queue = { enqueue: async(_key: string, task: () => Promise<void>) => task() };
    const usage = new ProviderUsageService(repository as any, {} as any, {} as any, {} as any, queue as any, {} as any, new UsageRecordCodec(), { 'claude-code': { limitSource: { kind: 'settings', key } } } as any, now);
    return { usage, read: () => settings.get('claudeCodeLimitSnapshot') as { windows: Array<{ id: string; capturedAt: string }> } };
  };
  const window = (id: string, windowMinutes: number | null, capturedAt = NOW.toISOString()) =>
    ({ id, label: id, usedPercent: 30, resetsAt: '2026-12-29T00:00:00.000Z', windowMinutes, capturedAt, source: 'live' as const });

  // Story: Claude Code's 5-hour window updates (it is not left frozen beside an old orphan reading).
  // Asked: 2026-12-23 · Source: Heartbeat Autopilot ACCEPTANCE.md C5, live acceptance round 3
  // Catches: a durationless 'current' window left behind forever, and a second five_hour reading adding a duplicate instead of replacing.
  it('drops a stored window with no duration and replaces a window with its newer reading', async() => {
    const { usage, read } = service({ providerId: 'claude-code', capturedAt: '2026-12-16T00:00:00.000Z', windows: [
      window('current', null, '2026-12-16T00:00:00.000Z'), window('seven_day', 10_080, '2026-12-23T00:00:00.000Z'),
    ] });
    await usage.recordLimit('claude-code', { providerId: 'claude-code', capturedAt: NOW.toISOString(), windows: [window('five_hour', 300)] });
    expect(read().windows.map(w => w.id).sort()).toEqual(['five_hour', 'seven_day']);

    const later = new Date(NOW.getTime() + 60_000).toISOString();
    await usage.recordLimit('claude-code', { providerId: 'claude-code', capturedAt: later, windows: [window('five_hour', 300, later)] });
    expect(read().windows.filter(w => w.id === 'five_hour')).toMatchObject([{ capturedAt: later }]);
  });
});
