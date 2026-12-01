// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { InboundWakeHold, type InboundWakeTimers } from '@pkg/main/power/InboundWakeHold';
import { SleepPreventionService } from '@pkg/main/SleepPreventionService';

class FakeClock implements InboundWakeTimers {
  time = 0;
  private nextId = 1;
  private readonly pending = new Map<number, { at: number; callback: () => void }>();
  now = (): number => this.time;
  setTimeout(callback: () => void, ms: number): unknown {
    const id = this.nextId++;
    this.pending.set(id, { at: this.time + ms, callback });
    return id;
  }
  clearTimeout(handle: unknown): void { this.pending.delete(handle as number) }
  advance(ms: number): void {
    const until = this.time + ms;
    for (;;) {
      const due = [...this.pending.entries()].filter(([, t]) => t.at <= until).sort((a, b) => a[1].at - b[1].at)[0];
      if (!due) break;
      this.pending.delete(due[0]);
      this.time = due[1].at;
      due[1].callback();
    }
    this.time = until;
  }
}

class FakePower { battery = false; isOnBatteryPower(): boolean { return this.battery } }

/** Real SleepPreventionService with a fake caffeinate process, so label ref-counting is the production code. */
class CaffeinateHarness {
  readonly spawned: Array<{ killed: boolean }> = [];
  readonly service = new SleepPreventionService(
    { start: () => 1, stop: () => true, isStarted: () => false },
    'darwin',
    (() => {
      const proc = { pid: 4242, killed: false, unref() {}, kill() { proc.killed = true; return true } };
      this.spawned.push(proc);
      return proc;
    }) as any,
  );
  readonly assertion = { acquire: (label: string) => this.service.startCaffeinate(label), release: (label: string) => this.service.stopCaffeinate(label) };
  get running(): boolean { return this.spawned.some(proc => !proc.killed) }
}

function setup(options: { maxHoldMs?: number; releaseGraceMs?: number } = {}) {
  const clock = new FakeClock();
  const power = new FakePower();
  const caffeinate = new CaffeinateHarness();
  const hold = new InboundWakeHold(power, caffeinate.assertion, clock, clock.now, { log: () => undefined }, options);
  return { clock, power, caffeinate, hold };
}

describe('InboundWakeHold', () => {
  it('takes the system-sleep hold the moment an inbound arrives and releases it after the run ends', () => {
    // risk: irreversible side effect — a DM to a sleeping Mac waits out a ~2 min sleep window; a leaked hold drains power.
    const { clock, caffeinate, hold } = setup();
    hold.hold('sulla-desktop|thread-1', 'inbound Agent DM');
    expect(caffeinate.running).toBe(true);
    expect(caffeinate.service.getActiveHolders().has(InboundWakeHold.HOLD_LABEL)).toBe(true);

    clock.advance(60_000); // turn accepted and running: still held
    expect(caffeinate.running).toBe(true);

    hold.release('sulla-desktop|thread-1');
    clock.advance(InboundWakeHold.DEFAULT_RELEASE_GRACE_MS);
    expect(hold.holding).toBe(false);
    expect(caffeinate.running).toBe(false);
  });

  it('releases on its own after the max hold when the run never starts or fails without releasing', () => {
    // risk: power — an error path that skips release must not keep the Mac awake forever.
    const { clock, caffeinate, hold } = setup();
    hold.hold('mobile-relay|thread-9', 'inbound mobile relay message');
    clock.advance(InboundWakeHold.DEFAULT_MAX_HOLD_MS - 1);
    expect(caffeinate.running).toBe(true);
    clock.advance(1);
    expect(hold.holding).toBe(false);
    expect(caffeinate.running).toBe(false);
  });

  it('caps a caller-supplied hold at the max hold', () => {
    // risk: power — no caller can extend a single inbound hold past ~3 min.
    const { clock, hold } = setup({ maxHoldMs: 1_000 });
    hold.hold('k', 'test', 60_000);
    clock.advance(1_000);
    expect(hold.holding).toBe(false);
  });

  it('keeps the hold while another inbound is still running when the first run ends', () => {
    // risk: availability — overlapping inbound turns must not release each other early.
    const { clock, caffeinate, hold } = setup();
    hold.hold('sulla-desktop|thread-1', 'dm one');
    hold.hold('sulla-desktop|thread-2', 'dm two');
    hold.release('sulla-desktop|thread-1');
    clock.advance(60_000);
    expect(hold.heldKeys()).toEqual(['sulla-desktop|thread-2']);
    expect(caffeinate.running).toBe(true);

    hold.release('sulla-desktop|thread-2');
    clock.advance(InboundWakeHold.DEFAULT_RELEASE_GRACE_MS);
    expect(caffeinate.running).toBe(false);
  });

  it('extends, not shortens, a hold when a second message reaches the same thread', () => {
    // risk: availability — a follow-up DM restarts the window instead of inheriting the first one's expiry.
    const { clock, hold } = setup();
    hold.hold('t', 'first');
    clock.advance(InboundWakeHold.DEFAULT_MAX_HOLD_MS - 10_000);
    hold.hold('t', 'second');
    clock.advance(60_000);
    expect(hold.holding).toBe(true);
  });

  it('does not release the opt-in keep-awake caffeinate when the inbound hold ends', () => {
    // risk: availability — the two holders share one caffeinate process; neither may kill it for the other.
    const { clock, caffeinate, hold } = setup();
    caffeinate.service.startCaffeinate('remote-access-keep-awake');
    hold.hold('t', 'dm');
    hold.release('t');
    clock.advance(InboundWakeHold.DEFAULT_RELEASE_GRACE_MS);
    expect(hold.holding).toBe(false);
    expect(caffeinate.running).toBe(true);
    expect(caffeinate.spawned).toHaveLength(1);
  });

  it('takes no hold on battery power', () => {
    // risk: power — a laptop on battery must never be kept awake by an inbound message.
    const { caffeinate, hold, power } = setup();
    power.battery = true;
    hold.hold('t', 'dm');
    expect(hold.holding).toBe(false);
    expect(caffeinate.spawned).toHaveLength(0);
  });

  it('takes no hold when the power source cannot be read', () => {
    // risk: power — unknown power state falls back to not holding, and never throws into delivery.
    const clock = new FakeClock();
    const caffeinate = new CaffeinateHarness();
    const hold = new InboundWakeHold({ isOnBatteryPower: () => { throw new Error('no powerMonitor') } }, caffeinate.assertion, clock, clock.now, { log: () => undefined });
    expect(() => hold.hold('t', 'dm')).not.toThrow();
    expect(caffeinate.spawned).toHaveLength(0);
  });
});
