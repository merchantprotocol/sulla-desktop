// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { WakeAdmission } from './WakeAdmission';
import type {
  WakeAdmissionMemoryReading, WakeAdmissionRequest, WakeAdmissionStartCallback, WakeAdmissionTimers,
} from './WakeAdmissionTypes';

class ManualTime {
  now = 0;
  private sequence = 0;
  private readonly pending = new Map<number, { at:number; callback:() => void }>();

  readonly timers:WakeAdmissionTimers = {
    setTimeout: (callback, milliseconds) => {
      const id = ++this.sequence;
      this.pending.set(id, { at: this.now + milliseconds, callback });
      return id as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: timer => { this.pending.delete(timer as unknown as number) },
  };

  async advance(milliseconds:number):Promise<void> {
    const target = this.now + milliseconds;
    while (true) {
      const next = [...this.pending.entries()].sort((left, right) => left[1].at - right[1].at || left[0] - right[0])[0];
      if (!next || next[1].at > target) break;
      this.now = next[1].at;
      this.pending.delete(next[0]);
      next[1].callback();
      await settle();
    }
    this.now = target;
    await settle();
  }
}

const MiB = 1024 * 1024;
const ready:WakeAdmissionMemoryReading = { hostAvailableBytes: 1_000 * MiB, guestAvailableBytes: 1_000 * MiB };

// #3998 takes a fresh memory probe before every launch, so admitting a batch needs more microtask turns.
async function settle():Promise<void> {
  for (let index = 0; index < 60; index++) await Promise.resolve();
}

/** The pre-epic launcher called runtime.start directly: every arrival started at once. */
class UngatedStartGate {
  admitStart<T>(_request:WakeAdmissionRequest, start:WakeAdmissionStartCallback<T>):Promise<T> {
    return Promise.resolve().then(() => start(new AbortController().signal));
  }
}

/**
 * Replays the Dec 14 wake: 17 agent-container start requests between the
 * recorder's first (01:59:46.000Z) and last (01:59:53.300Z) observed starts.
 * Per-container times between the two endpoints are evenly interpolated.
 * Each physical start holds its launch slot for 3 s, like a cold docker start.
 */
class WakeBurstReplay {
  static readonly FIRST_START_AT = Date.parse('2026-12-14T01:59:46.000Z');
  static readonly LAST_START_AT = Date.parse('2026-12-14T01:59:53.300Z');
  static readonly ARRIVALS = 17;
  static readonly LAUNCH_MS = 3_000;

  readonly starts:number[] = [];
  peakConcurrent = 0;
  private active = 0;

  constructor(private readonly gate:Pick<WakeAdmission, 'admitStart'>, private readonly time = new ManualTime()) {}

  static arrivalOffsetsMs():number[] {
    const span = WakeBurstReplay.LAST_START_AT - WakeBurstReplay.FIRST_START_AT;
    return Array.from({ length: WakeBurstReplay.ARRIVALS }, (_, index) => Math.round(index * span / (WakeBurstReplay.ARRIVALS - 1)));
  }

  async run():Promise<void> {
    const origin = this.time.now;
    const launches:Array<Promise<void>> = [];
    for (const offset of WakeBurstReplay.arrivalOffsetsMs()) {
      await this.time.advance(origin + offset - this.time.now);
      launches.push(this.gate.admitStart({ kind: 'container' }, () => this.launch()));
      await settle();
    }
    for (let window = 0; window < 12 && this.starts.length < WakeBurstReplay.ARRIVALS; window++) await this.time.advance(10_000);
    await this.time.advance(WakeBurstReplay.LAUNCH_MS);
    await Promise.all(launches);
  }

  maxStartsInWindow(windowMs:number):number {
    return Math.max(...this.starts.map(at => this.starts.filter(value => value >= at && value < at + windowMs).length));
  }

  private launch():Promise<void> {
    this.starts.push(this.time.now);
    this.active++;
    this.peakConcurrent = Math.max(this.peakConcurrent, this.active);
    return new Promise(resolve => this.time.timers.setTimeout(() => { this.active--; resolve() }, WakeBurstReplay.LAUNCH_MS));
  }
}

function harness(probe:() => Promise<WakeAdmissionMemoryReading> = async() => ready) {
  const time = new ManualTime();
  const admission = new WakeAdmission({ probe }, {
    hostMemoryFloorBytes: 500 * MiB,
    guestMemoryFloorBytes: 500 * MiB,
    maxPhysicalLaunches: 3,
    maxAutomaticContainerStartsPerWindow: 2,
    automaticContainerWindowMs: 10_000,
    startupProtectionMs: 60_000,
    wakeProtectionMs: 60_000,
    memoryProbeIntervalMs: 1_000,
    memorySampleMaxAgeMs: 1_000,
  }, { now: () => time.now }, time.timers);
  return { admission, time };
}

describe('WakeAdmission requested wake safety', () => {
  // Story: Jonathon can wake a Mac with 20 stopped agent containers without a restart burst that exhausts memory
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W1
  // Catches: more than two automatic container starts in a rolling ten-second window or more than three physical launches at once
  it('holds the rolling 2-per-10-second rate and the 3-launch concurrency ceiling', async() => {
    const rate = harness();
    const starts:number[] = [];
    const requests = Array.from({ length: 20 }, () => rate.admission.admitStart({ kind: 'container' }, async() => { starts.push(rate.time.now) }));
    await settle();
    for (let window = 0; window < 10 && starts.length < 20; window++) await rate.time.advance(10_000);
    expect(starts).toHaveLength(20);
    await Promise.all(requests);

    for (let index = 0; index < starts.length; index++) {
      expect(starts.filter(value => value >= starts[index]! && value < starts[index]! + 10_000).length).toBeLessThanOrEqual(2);
    }

    const concurrency = harness();
    // Past startup protection, so the ceiling is measured without the automatic wake-rate budget (review fix 2 rate-limits model CLIs there).
    await concurrency.time.advance(60_000);
    let active = 0;
    let peak = 0;
    const releases:Array<() => void> = [];
    const launches = Array.from({ length: 8 }, () => concurrency.admission.admitStart({ kind: 'model-cli' }, () => new Promise<void>(resolve => {
      active++;
      peak = Math.max(peak, active);
      releases.push(() => { active--; resolve() });
    })));
    await settle();
    expect(peak).toBe(3);
    while (releases.length) {
      releases.shift()!();
      await settle();
    }
    await Promise.all(launches);
    expect(peak).toBe(3);
  });

  // Story: Jonathon's wake backlog stays burst-safe without slowing fresh ordinary work after wake protection ends
  // Asked: 2026-12-14 · Source: draft epic #3854 W1/W5 regression follow-up
  // Catches: dropping the rolling limit for the protected backlog or globally rate-capping fresh post-window starts after that backlog drains
  it('keeps the protected backlog at 2 per 10 seconds, then admits three fresh starts together after it drains', async() => {
    const { admission, time } = harness();
    admission.onResume();
    const protectedStarts:number[] = [];
    const protectedBacklog = Array.from({ length: 16 }, () => admission.admitStart({ kind: 'container' }, async() => {
      protectedStarts.push(time.now);
    }));
    await settle();

    await time.advance(59_999);
    expect(protectedStarts).toHaveLength(12);
    await time.advance(1);
    expect(protectedStarts).toHaveLength(14);
    expect(admission.status()).toMatchObject({ waitingFor: 'wake-rate', queuedLaunches: 2 });
    await time.advance(10_000);
    expect(protectedStarts).toHaveLength(16);
    await Promise.all(protectedBacklog);
    for (const startedAt of protectedStarts) {
      expect(protectedStarts.filter(value => value >= startedAt && value < startedAt + 10_000)).toHaveLength(2);
    }

    let active = 0;
    let peak = 0;
    const freshStartedAt:number[] = [];
    const releases:Array<() => void> = [];
    const freshStarts = Array.from({ length: 3 }, () => admission.admitStart({ kind: 'container' }, () => new Promise<void>(resolve => {
      active++;
      peak = Math.max(peak, active);
      freshStartedAt.push(time.now);
      releases.push(() => { active--; resolve() });
    })));
    await settle();
    expect(peak).toBe(3);
    expect(freshStartedAt).toEqual([70_000, 70_000, 70_000]);
    expect(admission.status()).toMatchObject({ activeLaunches: 3, queuedLaunches: 0 });

    for (const release of releases) release();
    await Promise.all(freshStarts);
  });

  // Story: Jonathon's waiting agents do not start containers or model CLIs below either safe memory floor and resume fairly when memory recovers
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W2
  // Catches: a launch below the host or guest floor, an absent waiting reason, or reordering peers in the same priority
  it('blocks below either memory floor, reports memory waiting, then serves human and automatic queues fairly', async() => {
    let reading:WakeAdmissionMemoryReading = { hostAvailableBytes: 499 * MiB, guestAvailableBytes: 900 * MiB };
    const { admission, time } = harness(async() => reading);
    const order:string[] = [];
    const requests = [
      admission.admitStart({ kind: 'container' }, async() => { order.push('automatic-1') }),
      admission.admitStart({ kind: 'model-cli', priority: 'human' }, async() => { order.push('human-1') }),
      admission.admitStart({ kind: 'container' }, async() => { order.push('automatic-2') }),
      admission.admitStart({ kind: 'model-cli', priority: 'human' }, async() => { order.push('human-2') }),
    ];
    await settle();
    expect(order).toEqual([]);
    expect(admission.status()).toMatchObject({ waitingFor: 'memory', queuedLaunches: 4 });

    reading = { hostAvailableBytes: 900 * MiB, guestAvailableBytes: 499 * MiB };
    await time.advance(1_000);
    expect(order).toEqual([]);

    reading = ready;
    await time.advance(1_000);
    await Promise.all(requests);
    expect(order).toEqual(['human-1', 'human-2', 'automatic-1', 'automatic-2']);
  });

  // Story: Jonathon can message a queued agent during wake and have that human-requested start proceed promptly without consuming the automatic burst allowance
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md break-it charter
  // Catches: treating direct human demand as another automatic wake start or leaving it behind the rate-limited backlog
  it('admits fresh human demand ahead of a post-wake automatic backlog without charging the automatic window', async() => {
    const { admission, time } = harness();
    admission.onResume();
    const order:string[] = [];
    let thirdStartedAt:number | undefined;
    const automatic = [
      admission.admitStart({ kind: 'container' }, async() => { order.push('automatic-1') }),
      admission.admitStart({ kind: 'container' }, async() => { order.push('automatic-2') }),
      admission.admitStart({ kind: 'container' }, async() => { thirdStartedAt = time.now; order.push('automatic-3') }),
    ];
    await settle();
    expect(order).toEqual(['automatic-1', 'automatic-2']);
    expect(admission.status()).toMatchObject({ waitingFor: 'wake-rate', automaticStartsInWindow: 2 });

    await admission.admitStart({ kind: 'container', priority: 'human' }, async() => { order.push('human') });
    expect(order).toEqual(['automatic-1', 'automatic-2', 'human']);
    expect(admission.status().automaticStartsInWindow).toBe(2);
    expect(thirdStartedAt).toBeUndefined();

    await time.advance(10_000);
    expect(order).toEqual(['automatic-1', 'automatic-2', 'human', 'automatic-3']);
    expect(thirdStartedAt).toBe(10_000);
    await Promise.all(automatic);
  });

  // Story: Jonathon can replay the observed 17-start wake trace and see the old path burst while the fixed scheduler spreads it
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W5
  // Catches: the old ungated path no longer reproducing the 01:59:46-01:59:53 burst, or the fix admitting it unchanged after resume
  it('replays the 01:59:46.0Z-01:59:53.3Z wake trace: the ungated path starts all 17 inside it, the admission spreads them', async() => {
    const old = new WakeBurstReplay(new UngatedStartGate());
    await old.run();
    expect(old.starts).toHaveLength(17);
    expect(old.starts[16]! - old.starts[0]!).toBeLessThanOrEqual(7_300);
    expect(old.maxStartsInWindow(10_000)).toBe(17);
    expect(old.peakConcurrent).toBeGreaterThan(3);

    const { admission, time } = harness();
    const fixed = new WakeBurstReplay(admission, time);
    admission.onSuspend();
    admission.onDarkWake();
    admission.onResume();
    admission.onUnlock();
    await fixed.run();
    expect(fixed.starts).toHaveLength(17);
    expect(fixed.maxStartsInWindow(10_000)).toBeLessThanOrEqual(2);
    expect(fixed.peakConcurrent).toBeLessThanOrEqual(3);
    expect(fixed.starts.filter(value => value <= fixed.starts[0]! + 7_300)).toHaveLength(2);
    expect(fixed.starts[16]! - fixed.starts[0]!).toBeGreaterThanOrEqual(80_000);
  });

  // Story: Jonathon's wake gate rechecks current memory across DarkWake, resume, and unlock instead of launching from a stale generation
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W1-W3 generation boundary
  // Catches: an in-flight pre-wake memory result admitting work after a power-generation change
  it('discards stale probes at DarkWake, resume, and unlock boundaries', async() => {
    const probes:Array<(reading:WakeAdmissionMemoryReading) => void> = [];
    const { admission } = harness(() => new Promise(resolve => probes.push(resolve)));
    const started:string[] = [];
    const launch = admission.admitStart({ kind: 'model-cli' }, async() => { started.push('started') });
    await settle();
    expect(probes).toHaveLength(1);

    admission.onDarkWake();
    probes.shift()!(ready);
    await settle();
    expect(started).toEqual([]);

    admission.onResume();
    await settle();
    expect(probes).toHaveLength(1);
    admission.onUnlock();
    probes.shift()!(ready);
    await settle();
    expect(started).toEqual([]);
    expect(probes).toHaveLength(1);

    probes.shift()!(ready);
    await launch;
    expect(started).toEqual(['started']);
  });
});
