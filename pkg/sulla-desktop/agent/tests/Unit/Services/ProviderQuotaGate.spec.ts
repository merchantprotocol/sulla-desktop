// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  FileQuotaGateStore, InMemoryQuotaGateStore, ProviderQuotaGate, QuotaBackoffPolicy,
} from '../../../languagemodels/quota';

import type { Clock, QuotaGateStore, QuotaGateTimer } from '../../../languagemodels/quota';
import type { QuotaGateEvent } from '../../../languagemodels/quota';

class FakeTime implements Clock, QuotaGateTimer {
  constructor(public time: number) {}
  now(): number { return this.time; }
  set(callback: () => void, delayMs: number): object { return { callback, delayMs }; }
  clear(): void {}
  advance(ms: number): void { this.time += ms; }
}

const tempDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirectories.splice(0).map(directory => fs.rm(directory, { recursive: true, force: true })));
});

const quota429 = (resetAfterSeconds?: number) => ({
  cli: 'codex', phase: 'provider', outcome: 'failed', reason: 'quota_usage', status: 429,
  code: 'usage_limit_reached', ...(resetAfterSeconds === undefined ? {} : { resetAfterSeconds }),
});
const rate429 = (retryAfterSeconds?: number) => ({
  reason: 'request_rate', status: 429, code: 'rate_limit_exceeded',
  ...(retryAfterSeconds === undefined ? {} : { retryAfterSeconds }),
});

function gateAt(clock: FakeTime, store: QuotaGateStore = new InMemoryQuotaGateStore()): ProviderQuotaGate {
  return new ProviderQuotaGate({ clock, timer: clock, store, logger: { warn() {} } });
}

describe('provider quota wait business rules', () => {
  // Story: Jonathon's agents wait until the provider's named quota reset instead of retrying and crashing his Mac
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q1
  // Catches: a reset being ignored, rounded incorrectly, or replaced by a guessed backoff
  it('honors the provider reset exactly, including the observed four-day Codex reset', () => {
    const clock = new FakeTime(Date.UTC(2026, 11, 14, 23, 31));
    const gate = gateAt(clock);

    const decision = gate.recordFailure('codex', 'account-a', quota429(364_001));

    expect(decision).toMatchObject({ blocked: true, kind: 'quota', untilMs: clock.time + 364_001_000 });
  });

  // Story: Jonathon's agents share a bounded exponential wait when a quota response omits a reset
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q2
  // Catches: callers maintaining separate retry loops, waiting under a minute, or backing off without a 30-minute cap
  it('shares a 60-second doubling backoff across callers and caps it at 30 minutes', () => {
    const clock = new FakeTime(1_000_000);
    const gate = gateAt(clock);
    const waits: number[] = [];

    for (let attempt = 0; attempt < 7; attempt += 1) {
      const decision = gate.recordFailure('codex', 'shared-account', quota429());
      expect(decision.blocked).toBe(true);
      if (decision.blocked) waits.push(decision.untilMs - clock.time);
      expect(gate.check('codex', 'shared-account')).toEqual(decision);
      clock.advance(waits.at(-1)!);
      gate.sweep();
    }

    expect(waits).toEqual([60_000, 120_000, 240_000, 480_000, 960_000, 1_800_000, 1_800_000]);
  });

  // Story: Jonathon's quota waits survive restart without duplicate blocked notices or leaking account identifiers
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q6
  // Catches: restart forgetting a live wait, restoring an expired wait, notice storms, or persisting a raw account key
  it('restores only live waits from disk once and persists no raw account key', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sulla-quota-gate-'));
    tempDirectories.push(directory);
    const clock = new FakeTime(2_000_000);
    const first = gateAt(clock, new FileQuotaGateStore(directory));
    first.recordFailure('codex', 'private-account@example.test', quota429(120));
    await first.flush();
    first.dispose();

    const raw = await fs.readFile(path.join(directory, FileQuotaGateStore.FILE_NAME), 'utf8');
    expect(raw).not.toContain('private-account@example.test');

    const restored = gateAt(clock, new FileQuotaGateStore(directory));
    const events: QuotaGateEvent[] = [];
    restored.onChange(event => events.push(event));
    await restored.init();
    await restored.init();
    expect(restored.check('codex', 'private-account@example.test')).toMatchObject({ blocked: true, untilMs: 2_120_000 });
    expect(events.filter(event => event.type === 'blocked')).toHaveLength(1);

    clock.advance(120_000);
    restored.sweep();
    expect(restored.check('codex', 'private-account@example.test')).toEqual({ blocked: false });
    expect(events.filter(event => event.type === 'cleared')).toEqual([
      expect.objectContaining({ type: 'cleared', cause: 'expired' }),
    ]);
    await restored.flush();

    const afterExpiry = gateAt(clock, new FileQuotaGateStore(directory));
    const restartEvents: QuotaGateEvent[] = [];
    afterExpiry.onChange(event => restartEvents.push(event));
    await afterExpiry.init();
    expect(afterExpiry.check('codex', 'private-account@example.test')).toEqual({ blocked: false });
    expect(restartEvents).toEqual([]);
  });

  // Story: Jonathon can use healthy accounts and providers while only the exhausted scope is parked
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q7 and break-it cases
  // Catches: one account blocking another, or a provider-wide limit failing to cover every account
  it('keeps account waits independent and applies provider-wide waits to every account', () => {
    const clock = new FakeTime(3_000_000);
    const gate = gateAt(clock);
    gate.recordFailure('codex', 'account-a', quota429(300));

    expect(gate.check('codex', 'account-a')).toMatchObject({ blocked: true });
    expect(gate.check('codex', 'account-b')).toEqual({ blocked: false });
    expect(gate.check('claude-code', 'account-a')).toEqual({ blocked: false });

    gate.recordFailure('codex', undefined, quota429(600));
    expect(gate.check('codex', 'account-a')).toMatchObject({ blocked: true, untilMs: 3_600_000 });
    expect(gate.check('codex', 'account-b')).toMatchObject({ blocked: true, untilMs: 3_600_000 });
    expect(gate.check('claude-code', 'account-a')).toEqual({ blocked: false });
  });

  // Story: Jonathon's agents use safe waits for malformed and mixed limit responses without shortening a real quota wait
  // Asked: 2026-12-14 · Source: quota-wait epic brief break-it cases
  // Catches: zero/negative waits causing a hot loop, unbounded waits, or a short rate limit replacing a quota reset
  it('backs off invalid resets, clamps huge resets, and never lets a rate limit shorten a quota wait', () => {
    const clock = new FakeTime(4_000_000);
    for (const resetAfterSeconds of [undefined, 0, -5]) {
      const gate = gateAt(clock);
      expect(gate.recordFailure('codex', `account-${ resetAfterSeconds }`, quota429(resetAfterSeconds))).toMatchObject({
        blocked: true, kind: 'quota', untilMs: clock.time + QuotaBackoffPolicy.QUOTA_BASE_MS,
      });
    }

    const huge = gateAt(clock);
    expect(huge.recordFailure('codex', 'huge', quota429(Number.MAX_SAFE_INTEGER))).toMatchObject({
      blocked: true, untilMs: clock.time + 30 * 24 * 60 * 60_000,
    });

    const mixed = gateAt(clock);
    mixed.recordFailure('codex', 'mixed', quota429(3_600));
    mixed.recordFailure('codex', 'mixed', rate429(10));
    expect(mixed.check('codex', 'mixed')).toMatchObject({ blocked: true, kind: 'quota', untilMs: clock.time + 3_600_000 });

    const short = gateAt(clock);
    expect(short.recordFailure('codex', 'short', rate429())).toMatchObject({
      blocked: true, kind: 'rate_limit', untilMs: clock.time + QuotaBackoffPolicy.RATE_BASE_MS,
    });
  });

  // Story: Jonathon receives one blocked transition for a quota episode and one clear transition when it ends
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q6 and break-it cases
  // Catches: repeated in-flight 429s creating a notice storm, or a sleep/clock jump leaving the gate stuck
  it('emits one blocked event for fifteen failures and clears once after a clock jump past expiry', () => {
    const clock = new FakeTime(5_000_000);
    const gate = gateAt(clock);
    const events: QuotaGateEvent[] = [];
    gate.onChange(event => events.push(event));

    for (let run = 0; run < 15; run += 1) gate.recordFailure('codex', 'shared-account', quota429(300));
    expect(events.filter(event => event.type === 'blocked')).toHaveLength(1);
    expect(events.filter(event => event.type === 'updated')).toHaveLength(0);

    clock.advance(86_400_000);
    gate.sweep();
    gate.sweep();
    expect(events.filter(event => event.type === 'cleared')).toEqual([
      expect.objectContaining({ type: 'cleared', cause: 'expired' }),
    ]);
    expect(gate.check('codex', 'shared-account')).toEqual({ blocked: false });
  });

  // Story: Only Electron's main process persists provider quota state so renderer instances cannot race or corrupt the shared gate
  // Asked: 2026-12-14 · Source: quota-wait epic brief Q6 and break-it acceptance
  // Catches: a renderer writing the shared quota-state file and becoming a second persistence authority
  it('refuses to persist gate state from a renderer process', async () => {
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'sulla-quota-renderer-'));
    tempDirectories.push(directory);
    const descriptor = Object.getOwnPropertyDescriptor(process, 'type');
    Object.defineProperty(process, 'type', { value: 'renderer', configurable: true });
    try {
      const store = new FileQuotaGateStore(directory);
      await expect(store.save([{
        providerId: 'codex', kind: 'quota', untilMs: 2_000, attempts: 1, sinceMs: 1_000, providerReset: false,
      }])).rejects.toThrow('only be persisted from the Electron main process');
      await expect(fs.stat(path.join(directory, FileQuotaGateStore.FILE_NAME))).rejects.toMatchObject({ code: 'ENOENT' });
    } finally {
      if (descriptor) Object.defineProperty(process, 'type', descriptor);
      else Reflect.deleteProperty(process, 'type');
    }
  });

});
