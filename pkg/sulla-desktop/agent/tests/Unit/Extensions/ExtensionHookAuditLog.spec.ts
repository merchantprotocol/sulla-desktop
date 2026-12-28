// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story (A14 S5, live acceptance 2026-12-23): with agents running, a registered-but-ungranted
// hook emitted an identical permission_denied audit event on every tool/model call and the
// 500-event `extensionHookAuditEvents` settings row was read and rewritten every second, so
// settings lookups showed up in the slow-query log. Listeners must still get every event; routine
// repeats are folded; every other outcome is always kept; the trail stays capped; idle writes nothing.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExtensionHookAuditLog, type ExtensionHookAuditStorage, type PersistedHookAuditEvent } from '../../../extensions/ExtensionHookAuditLog';
import { HookRegistry, type HookAuditEvent } from '../../../extensions/HookRegistry';

/** In-memory durable trail that counts writes and can be told to fail or stall the next write. */
class MemoryAuditStorage implements ExtensionHookAuditStorage {
  events: PersistedHookAuditEvent[] = [];
  writes = 0;
  failNext = 0;
  private stall: Promise<void> | null = null;
  private releaseStall: (() => void) | null = null;

  async read(): Promise<HookAuditEvent[]> { return structuredClone(this.events) }

  async write(events: HookAuditEvent[]): Promise<void> {
    if (this.stall) await this.stall;
    if (this.failNext > 0) { this.failNext -= 1; throw new Error('settings write failed') }
    this.writes += 1;
    this.events = structuredClone(events);
  }

  stallNextWrite(): void { this.stall = new Promise((resolve) => { this.releaseStall = resolve }) }
  release(): void { this.releaseStall?.(); this.stall = null }
}

class ManualClock {
  at = 1_000_000;
  readonly now = (): number => this.at;
}

class AuditHarness {
  readonly storage = new MemoryAuditStorage();
  readonly clock = new ManualClock();
  readonly heard: HookAuditEvent[] = [];
  readonly log: ExtensionHookAuditLog;

  constructor(options: { limit?: number } = {}) {
    this.log = new ExtensionHookAuditLog(this.storage, { flushDelayMs: 1_000, repeatWindowMs: 60_000, now: this.clock.now, ...options });
    this.log.subscribe(event => this.heard.push(event));
  }

  event(outcome: HookAuditEvent['outcome'], extra: Partial<HookAuditEvent> = {}): HookAuditEvent {
    return { extensionId: 'function:demo', hook: 'before_tool_call', outcome, durationMs: 1, timestamp: this.clock.at, detail: 'Hook was not granted by the user', ...extra };
  }

  record(outcome: HookAuditEvent['outcome'], times = 1, extra: Partial<HookAuditEvent> = {}): void {
    for (let i = 0; i < times; i++) {
      this.clock.at += 1;
      this.log.record(this.event(outcome, extra));
    }
  }

  /** Fire the batching timer and let the write chain finish. */
  async flush(): Promise<void> {
    await vi.advanceTimersByTimeAsync(1_000);
    for (let i = 0; i < 5; i++) await Promise.resolve();
  }
}

describe('ExtensionHookAuditLog (A14 S5 audit trail writes)', () => {
  beforeEach(() => { vi.useFakeTimers() });
  afterEach(() => { vi.useRealTimers() });

  it('delivers every event to live listeners while persisting an identical permission_denied stream once', async() => {
    // risk: A14 slow-query regression + audit visibility — the UI still sees every call, settings are written once
    const harness = new AuditHarness();
    harness.record('permission_denied', 200);
    await harness.flush();
    expect(harness.heard).toHaveLength(200);
    expect(harness.storage.writes).toBe(1);
    expect(harness.storage.events.map(e => e.outcome)).toEqual(['permission_denied']);
  });

  it('writes nothing more while the stream stays idle or keeps repeating inside the window', async() => {
    // risk: A14 slow-query regression — an unchanged stream must not rewrite the 500-event settings row every second
    const harness = new AuditHarness();
    harness.record('permission_denied');
    await harness.flush();
    const writes = harness.storage.writes;
    for (let second = 0; second < 30; second++) {
      harness.clock.at += 1_000;
      harness.record('permission_denied');
      await harness.flush();
    }
    await vi.advanceTimersByTimeAsync(120_000);
    expect(harness.storage.writes).toBe(writes);
    expect(harness.heard).toHaveLength(31);
  });

  it('always persists every non-routine outcome, even when identical', async() => {
    // risk: security audit loss — errors, timeouts and denials must each be recorded, never folded
    const harness = new AuditHarness();
    harness.record('error', 3, { detail: 'boom' });
    harness.record('timeout', 2, { detail: 'Exceeded 1000ms' });
    harness.record('denied', 2, { detail: undefined });
    harness.record('schema_denied', 1);
    await harness.flush();
    expect(harness.storage.events.map(e => e.outcome)).toEqual(['error', 'error', 'error', 'timeout', 'timeout', 'denied', 'denied', 'schema_denied']);
  });

  it('keeps distinct routine events apart (extension, hook, outcome and detail all matter)', async() => {
    // risk: audit accuracy — one extension's events must never be folded into another's
    const harness = new AuditHarness();
    harness.record('permission_denied', 3);
    harness.record('permission_denied', 3, { extensionId: 'function:other' });
    harness.record('permission_denied', 3, { hook: 'after_tool_call' });
    harness.record('ok', 3, { detail: undefined });
    await harness.flush();
    expect(harness.storage.events.map(e => [e.extensionId, e.hook, e.outcome])).toEqual([
      ['function:demo', 'before_tool_call', 'permission_denied'],
      ['function:other', 'before_tool_call', 'permission_denied'],
      ['function:demo', 'after_tool_call', 'permission_denied'],
      ['function:demo', 'before_tool_call', 'ok'],
    ]);
  });

  it('carries the folded repeat volume onto the kept event and persists it again after the window', async() => {
    // risk: audit accuracy — folding must not hide how often a hook was refused
    const harness = new AuditHarness();
    harness.record('permission_denied', 10);
    await harness.flush();
    expect(harness.storage.events[0]).toMatchObject({ outcome: 'permission_denied', repeatCount: 9 });

    harness.record('permission_denied', 4);
    const lastRepeatAt = harness.clock.at;
    harness.record('error', 1, { detail: 'boom' }); // the next write carries the pending tally
    await harness.flush();
    expect(harness.storage.events[0]).toMatchObject({ repeatCount: 13, lastAt: lastRepeatAt });

    harness.clock.at += 60_000;
    harness.record('permission_denied');
    await harness.flush();
    expect(harness.storage.events.filter(e => e.outcome === 'permission_denied')).toHaveLength(2);
  });

  it('caps the durable trail at the newest 500 events', async() => {
    // risk: unbounded settings row growth — the trail is a fixed-size ring
    const harness = new AuditHarness();
    for (let i = 0; i < 620; i++) harness.record('error', 1, { detail: `failure ${ i }` });
    await harness.flush();
    expect(harness.storage.events).toHaveLength(500);
    expect(harness.storage.events[0].detail).toBe('failure 120');
    expect(harness.storage.events[499].detail).toBe('failure 619');
  });

  it('requeues the next occurrence after a failed write instead of suppressing it', async() => {
    // risk: audit loss — a failed settings write must not start a 60 s blackout for that event
    const harness = new AuditHarness();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    harness.storage.failNext = 1;
    harness.record('permission_denied');
    await harness.flush();
    expect(harness.storage.events).toHaveLength(0);
    harness.record('permission_denied');
    await harness.flush();
    expect(harness.storage.events.map(e => e.outcome)).toEqual(['permission_denied']);
  });

  it('starts the repeat window when the write succeeds, not when the event was queued', async() => {
    // risk: audit accuracy — a slow write must not shorten the window and cause an extra rewrite
    const harness = new AuditHarness();
    harness.storage.stallNextWrite();
    harness.record('permission_denied');
    await vi.advanceTimersByTimeAsync(1_000);
    harness.clock.at += 50_000; // the write is still stalled 50 s later
    harness.storage.release();
    for (let i = 0; i < 5; i++) await Promise.resolve();
    expect(harness.storage.writes).toBe(1);
    harness.clock.at += 30_000; // 80 s after queueing, 30 s after the write
    harness.record('permission_denied');
    await harness.flush();
    expect(harness.storage.writes).toBe(1);
  });
});

describe('HookRegistry audit wiring with ExtensionHookAuditLog (A14 S5)', () => {
  beforeEach(() => { vi.useFakeTimers() });
  afterEach(() => { vi.useRealTimers() });

  it('an ungranted hook called on every tool call notifies listeners each time but writes the trail once', async() => {
    // risk: A14 slow-query regression through the real registry path (permission check → audit → storage)
    const storage = new MemoryAuditStorage();
    const log = new ExtensionHookAuditLog(storage);
    const heard: HookAuditEvent[] = [];
    log.subscribe(event => heard.push(event));
    const handler = vi.fn();
    const registry = new HookRegistry({ granted: () => false, audit: event => log.record(event) });
    registry.register({ extensionId: 'function:demo', hook: 'before_tool_call', handler });

    for (let call = 0; call < 50; call++) await registry.runFilter('before_tool_call', { tool: 'exec' });
    await vi.advanceTimersByTimeAsync(1_000);
    for (let i = 0; i < 5; i++) await Promise.resolve();

    expect(handler).not.toHaveBeenCalled();
    expect(heard).toHaveLength(50);
    expect(heard.every(event => event.outcome === 'permission_denied')).toBe(true);
    expect(storage.writes).toBe(1);
    expect(storage.events).toEqual([expect.objectContaining({ extensionId: 'function:demo', outcome: 'permission_denied', repeatCount: 49 })]);
  });
});
