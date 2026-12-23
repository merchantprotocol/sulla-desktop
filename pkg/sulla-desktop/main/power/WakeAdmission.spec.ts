// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentContainerStartAdmission } from '../../agent/services/AgentContainerStartAdmission';
import { WakeAdmission } from './WakeAdmission';
import type {
  WakeAdmissionLogger, WakeAdmissionMemoryReadResult, WakeAdmissionRequest, WakeAdmissionStartCallback, WakeAdmissionTimers,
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

function harness() {
  const time = new ManualTime();
  const admission = new WakeAdmission({
    maxPhysicalLaunches: 3,
    maxAutomaticContainerStartsPerWindow: 2,
    automaticContainerWindowMs: 10_000,
    startupProtectionMs: 60_000,
    wakeProtectionMs: 60_000,
  }, { now: () => time.now }, time.timers);
  return { admission, time };
}

function memoryHarness(
  read:(signal?:AbortSignal) => Promise<WakeAdmissionMemoryReadResult>,
  logger:WakeAdmissionLogger = { warn: () => undefined },
) {
  const time = new ManualTime();
  const admission = new WakeAdmission({
    maxPhysicalLaunches: 3,
    maxAutomaticContainerStartsPerWindow: 2,
    automaticContainerWindowMs: 10_000,
    startupProtectionMs: 60_000,
    wakeProtectionMs: 60_000,
  }, { now: () => time.now }, time.timers, logger, { read });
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

  // Story: W7-hung-start — a physical container start that honors cancellation releases its slot at the 60-second boundary
  // Asked: 2026-12-23 · Source: Product Owner addition for W7 / #4012 hung starts
  // Catches: omitting the physical-start timeout, aborting early, retaining its admission slot, or failing to pump the next start
  it('W7-hung-start aborts a signal-aware physical start at 60 seconds and begins the next start', async() => {
    vi.useFakeTimers();
    try {
      const timeoutSpy = vi.spyOn(AbortSignal, 'timeout').mockImplementation(milliseconds => {
        const controller = new AbortController();
        setTimeout(() => controller.abort(new DOMException('The operation timed out.', 'TimeoutError')), milliseconds);
        return controller.signal;
      });
      const admission = new WakeAdmission({
        maxPhysicalLaunches: 1,
        startupProtectionMs: 1,
        wakeProtectionMs: 1,
      });
      const gate = new AgentContainerStartAdmission(admission);
      const state = { metadata: {}, messages: [] } as never;
      const starts:string[] = [];
      const stuck = gate.admit('standalone', state, undefined, signal => new Promise<void>((_resolve, reject) => {
        starts.push('stuck');
        signal.addEventListener('abort', () => reject(signal.reason), { once: true });
      }));
      void stuck.catch(() => undefined);
      const next = gate.admit('standalone', state, undefined, async() => { starts.push('next') });
      await settle();

      expect(starts).toEqual(['stuck']);
      expect(timeoutSpy).toHaveBeenCalledWith(60_000);
      expect(admission.status()).toMatchObject({ activeLaunches: 1, queuedLaunches: 1 });

      await vi.advanceTimersByTimeAsync(59_999);
      expect(starts).toEqual(['stuck']);
      expect(admission.status()).toMatchObject({ activeLaunches: 1, queuedLaunches: 1 });

      await vi.advanceTimersByTimeAsync(1);
      await expect(stuck).rejects.toBeDefined();
      await next;
      expect(starts).toEqual(['stuck', 'next']);
      expect(admission.status()).toMatchObject({ activeLaunches: 0, queuedLaunches: 0 });
    } finally {
      vi.restoreAllMocks();
      vi.useRealTimers();
    }
  });

  // Story: W7-hung-start — an uncooperative start cannot hold an admission slot forever
  // Asked: 2026-12-23 · Source: Product Owner addition for W7 / #4012 hung starts
  // Catches: conflating the 60-second physical abort with the 90-second admission backstop, or failing to pump the next start
  it('W7-hung-start reclaims an abort-ignoring start at 90 seconds and begins the next start', async() => {
    const time = new ManualTime();
    const warnings:string[] = [];
    const admission = new WakeAdmission({
      maxPhysicalLaunches: 1,
      startupProtectionMs: 1,
      wakeProtectionMs: 1,
    }, { now: () => time.now }, time.timers, { warn: message => warnings.push(message) });
    const starts:string[] = [];
    void admission.admitStart({ kind: 'container' }, () => {
      starts.push('stuck');
      return new Promise<void>(() => undefined);
    });
    const next = admission.admitStart({ kind: 'container' }, async() => { starts.push('next') });
    await settle();

    expect(starts).toEqual(['stuck']);
    expect(admission.status()).toMatchObject({ activeLaunches: 1, queuedLaunches: 1 });

    await time.advance(60_000);
    expect(starts).toEqual(['stuck']);
    expect(admission.status()).toMatchObject({ activeLaunches: 1, queuedLaunches: 1 });

    await time.advance(29_999);
    expect(starts).toEqual(['stuck']);
    expect(admission.status()).toMatchObject({ activeLaunches: 1, queuedLaunches: 1 });

    await time.advance(1);
    await next;
    expect(starts).toEqual(['stuck', 'next']);
    expect(admission.status()).toMatchObject({ activeLaunches: 0, queuedLaunches: 0 });
    expect(warnings).toEqual([expect.stringContaining('reclaimed a launch slot')]);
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

  // Story: Jonathon can mix human and automatic starts during wake without exceeding the shared burst budget, while human work goes first
  // Asked: 2026-12-22 · Source: wake-safeguards ACCEPTANCE.md W1 (brief frozen 8:41 PM)
  // Catches: human starts bypassing the 2-per-10-second budget or remaining behind automatic backlog
  it('prioritizes human starts but charges them to the shared wake budget', async() => {
    const { admission, time } = harness();
    admission.onSuspend();
    const order:string[] = [];
    const requests = [
      admission.admitStart({ kind: 'container' }, async() => { order.push('automatic-1') }),
      admission.admitStart({ kind: 'model-cli', priority: 'human' }, async() => { order.push('human-1') }),
      admission.admitStart({ kind: 'container' }, async() => { order.push('automatic-2') }),
      admission.admitStart({ kind: 'model-cli', priority: 'human' }, async() => { order.push('human-2') }),
    ];
    admission.onResume();
    await settle();

    expect(order).toEqual(['human-1', 'human-2']);
    expect(admission.status()).toMatchObject({ waitingFor: 'wake-rate', automaticStartsInWindow: 2, queuedLaunches: 2 });
    await time.advance(9_999);
    expect(order).toEqual(['human-1', 'human-2']);
    await time.advance(1);
    expect(order).toEqual(['human-1', 'human-2', 'automatic-1', 'automatic-2']);
    await Promise.all(requests);
  });

  // Story: Jonathon's starts wait when VM memory is below 500 MiB and continue when memory recovers
  // Asked: 2026-12-22 · Source: wake-safeguards ACCEPTANCE.md W2 (brief frozen 8:41 PM)
  // Catches: a low-memory start proceeding, retrying at the wrong time, or leaving the waiting notice stuck
  it('waits below the memory floor, retries after two seconds, and clears the wait on recovery', async() => {
    const reads:WakeAdmissionMemoryReadResult[] = [
      { status: 'available', availableBytes: 499 * 1024 * 1024, ageMs: 0 },
      { status: 'available', availableBytes: 600 * 1024 * 1024, ageMs: 0 },
    ];
    const { admission, time } = memoryHarness(async() => reads.shift()!);
    const notices:Array<[boolean, string | undefined]> = [];
    let starts = 0;
    const launch = admission.admitStart({
      kind: 'container',
      onMemoryWait: (waiting, reason) => notices.push([waiting, reason]),
    }, async() => { starts++ });
    await settle();

    expect(starts).toBe(0);
    expect(notices).toEqual([[true, 'memory_low']]);
    expect(admission.status()).toMatchObject({ waitingFor: 'memory', memoryWaitReason: 'memory_low' });
    expect(admission.maintenanceDeferral().reasons).toContain('memory');
    await time.advance(1_999);
    expect(starts).toBe(0);
    await time.advance(1);
    await launch;
    expect(starts).toBe(1);
    expect(notices).toEqual([[true, 'memory_low'], [false, undefined]]);
  });

  // Story: Every queued start held by low VM memory gets its own waiting notice, not only the queue head
  // Asked: 2026-12-23 · Source: Coding Manager A4 direction for PR #4440
  // Catches: later queued starts remaining silent while the head alone reports the memory hold
  it('notifies every queued start when low memory holds the queue', async() => {
    const { admission } = memoryHarness(async() => ({
      status: 'available', availableBytes: 100 * 1024 * 1024, ageMs: 0,
    }));
    const notices:Array<Array<[boolean, string | undefined]>> = [[], [], []];
    const launches = notices.map((events) => admission.admitStart({
      kind: 'container',
      onMemoryWait: (waiting, reason) => events.push([waiting, reason]),
    }, async() => undefined));
    const rejected = launches.map(launch => launch.catch(error => error));
    await settle();

    expect(notices).toEqual([
      [[true, 'memory_low']],
      [[true, 'memory_low']],
      [[true, 'memory_low']],
    ]);
    expect(admission.status()).toMatchObject({ waitingFor: 'memory', queuedLaunches: 3 });

    admission.dispose();
    expect(await Promise.all(rejected)).toEqual([
      expect.objectContaining({ name: 'AbortError' }),
      expect.objectContaining({ name: 'AbortError' }),
      expect.objectContaining({ name: 'AbortError' }),
    ]);
  });

  // Story: A human-priority start jumping the queue must not clear the notice for automatic work still held by low memory
  // Asked: 2026-12-23 · Source: Coding Manager A4 direction for PR #4440
  // Catches: queue-head changes emitting a false clear for an automatic start that remains memory-blocked
  it('keeps the automatic wait active when a human start jumps the memory-held queue', async() => {
    const { admission } = memoryHarness(async() => ({
      status: 'available', availableBytes: 100 * 1024 * 1024, ageMs: 0,
    }));
    const automaticNotices:Array<[boolean, string | undefined]> = [];
    const automatic = admission.admitStart({
      kind: 'container',
      onMemoryWait: (waiting, reason) => automaticNotices.push([waiting, reason]),
    }, async() => undefined);
    const automaticRejected = automatic.catch(error => error);
    await settle();
    expect(automaticNotices).toEqual([[true, 'memory_low']]);

    const humanController = new AbortController();
    const humanNotices:Array<[boolean, string | undefined]> = [];
    const human = admission.admitStart({
      kind: 'model-cli', priority: 'human', signal: humanController.signal,
      onMemoryWait: (waiting, reason) => humanNotices.push([waiting, reason]),
    }, async() => undefined);
    const humanRejected = human.catch(error => error);
    await settle();

    expect(humanNotices).toEqual([[true, 'memory_low']]);
    expect(automaticNotices).toEqual([[true, 'memory_low']]);

    humanController.abort();
    expect(await humanRejected).toMatchObject({ name: 'AbortError' });
    expect(humanNotices).toEqual([[true, 'memory_low'], [false, undefined]]);
    expect(automaticNotices).toEqual([[true, 'memory_low']]);
    expect(admission.status()).toMatchObject({ waitingFor: 'memory', queuedLaunches: 1 });

    admission.dispose();
    expect(await automaticRejected).toMatchObject({ name: 'AbortError' });
    expect(automaticNotices).toEqual([[true, 'memory_low'], [false, undefined]]);
  });

  // Story: Jonathon's starts wait until VM memory is readable and warn once after ten seconds with the probe error
  // Asked: 2026-12-23 · Source: Product Owner W2 ruling
  // Catches: unreadable probes admitting work, retry-warning spam, an early warning, or losing the probe failure reason
  it('holds unreadable memory until recovery and warns exactly once at ten seconds', async() => {
    let reads = 0;
    const warnings:Array<{ message:string; details:unknown }> = [];
    const { admission, time } = memoryHarness(
      async() => ++reads <= 6
        ? { status: 'unavailable', reason: 'command_failed' }
        : { status: 'available', availableBytes: 600 * 1024 * 1024, ageMs: 0 },
      { warn: (message, details) => warnings.push({ message, details }) },
    );
    const notices:Array<[boolean, string | undefined]> = [];
    let starts = 0;
    const launch = admission.admitStart({
      kind: 'container',
      onMemoryWait: (waiting, reason) => notices.push([waiting, reason]),
    }, async() => { starts++ });
    await settle();

    expect(starts).toBe(0);
    expect(notices).toEqual([[true, 'memory_unreadable']]);
    expect(admission.status()).toMatchObject({ waitingFor: 'memory', memoryWaitReason: 'memory_unreadable' });

    await time.advance(9_999);
    expect(starts).toBe(0);
    expect(warnings).toEqual([]);

    await time.advance(1);
    expect(starts).toBe(0);
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatchObject({
      message: expect.stringContaining('waiting after continuous unreadable'),
      details: expect.objectContaining({ reason: 'command_failed', unavailableDurationMs: 10_000 }),
    });

    await time.advance(2_000);
    await launch;
    expect(starts).toBe(1);
    expect(warnings).toHaveLength(1);
    expect(notices).toEqual([[true, 'memory_unreadable'], [false, undefined]]);
  });


  // Story: Once Jonathon's VM is observed below 500 MiB, unreadable follow-up probes cannot release the held start
  // Asked: 2026-12-22 · Source: wake-safeguards ACCEPTANCE.md W2 break-it follow-up
  // Catches: the three-failure fail-open bound overriding a fresh below-floor reading and hiding its notice
  it('keeps a known-low start held through three unavailable follow-up probes', async() => {
    const reads:WakeAdmissionMemoryReadResult[] = [
      { status: 'available', availableBytes: 499 * 1024 * 1024, ageMs: 0 },
      { status: 'unavailable', reason: 'probe_timeout' },
      { status: 'unavailable', reason: 'probe_timeout' },
      { status: 'unavailable', reason: 'probe_timeout' },
    ];
    const { admission, time } = memoryHarness(async() => reads.shift()!);
    const notices:Array<[boolean, string | undefined]> = [];
    let starts = 0;
    const launch = admission.admitStart({
      kind: 'container',
      onMemoryWait: (waiting, reason) => notices.push([waiting, reason]),
    }, async() => { starts++ });
    const rejected = launch.catch(error => error);
    await settle();

    await time.advance(6_000);
    expect(starts).toBe(0);
    expect(reads).toHaveLength(0);
    expect(notices).toEqual([[true, 'memory_low'], [true, 'memory_unreadable']]);
    expect(admission.status()).toMatchObject({ waitingFor: 'memory', queuedLaunches: 1 });

    admission.dispose();
    expect(await rejected).toMatchObject({ name: 'AbortError' });
    expect(notices).toEqual([[true, 'memory_low'], [true, 'memory_unreadable'], [false, undefined]]);
  });

  // Story: Backend absence is safe to admit even after a below-floor reading because there is no owned VM to protect
  // Asked: 2026-12-23 · Source: Product Owner W2 ruling
  // Catches: stale low-memory state deadlocking startup when the backend is not started or not applicable
  it.each(['backend_not_started', 'not_applicable'] as const)(
    'admits %s after an earlier low reading',
    async(reason) => {
      const reads:WakeAdmissionMemoryReadResult[] = [
        { status: 'available', availableBytes: 499 * 1024 * 1024, ageMs: 0 },
        { status: 'unavailable', reason },
      ];
      const { admission, time } = memoryHarness(async() => reads.shift()!);
      const notices:Array<[boolean, string | undefined]> = [];
      let starts = 0;
      const launch = admission.admitStart({
        kind: 'container',
        onMemoryWait: (waiting, waitReason) => notices.push([waiting, waitReason]),
      }, async() => { starts++ });
      await settle();

      expect(starts).toBe(0);
      expect(notices).toEqual([[true, 'memory_low']]);
      await time.advance(2_000);
      await launch;
      expect(starts).toBe(1);
      expect(notices).toEqual([[true, 'memory_low'], [false, undefined]]);
    },
  );


  // Story: Suspend and resume make a pre-sleep low-memory sample stale before admission resumes
  // Asked: 2026-12-23 · Source: Product Owner W2 ruling
  // Catches: carrying a low reason across sleep and misreporting unreadable post-resume memory as still known-low
  it('invalidates a pre-sleep low reading across suspend and resume', async() => {
    const reads:WakeAdmissionMemoryReadResult[] = [
      { status: 'available', availableBytes: 499 * 1024 * 1024, ageMs: 0 },
      { status: 'unavailable', reason: 'probe_timeout' },
    ];
    const { admission } = memoryHarness(async() => reads.shift()!);
    const notices:Array<[boolean, string | undefined]> = [];
    const launch = admission.admitStart({
      kind: 'container',
      onMemoryWait: (waiting, reason) => notices.push([waiting, reason]),
    }, async() => undefined);
    const rejected = launch.catch(error => error);
    await settle();
    expect(notices).toEqual([[true, 'memory_low']]);

    admission.onSuspend();
    admission.onResume();
    await settle();

    expect(admission.status()).toMatchObject({ waitingFor: 'memory', memoryWaitReason: 'memory_unreadable' });
    expect(notices).toEqual([[true, 'memory_low'], [true, 'memory_unreadable']]);
    admission.dispose();
    expect(await rejected).toMatchObject({ name: 'AbortError' });
  });


  // Story: Jonathon's starts recover when the VM memory probe hangs instead of remaining blocked forever
  // Asked: 2026-12-22 · Source: wake-safeguards break-it review follow-up
  // Catches: a never-resolving probe preventing its timeout and two-second recovery retry
  it('times out a hung memory probe and retries until memory can be read', async() => {
    let reads = 0;
    let timedOutProbeWasAborted = false;
    const { admission, time } = memoryHarness(async signal => {
      if (++reads === 1) {
        return await new Promise<WakeAdmissionMemoryReadResult>(() => {
          signal?.addEventListener('abort', () => { timedOutProbeWasAborted = true; });
        });
      }
      return { status: 'available', availableBytes: 700 * 1024 * 1024, ageMs: 0 };
    });
    let starts = 0;
    const launch = admission.admitStart({ kind: 'container' }, async() => { starts++ });
    await settle();

    await time.advance(2_999);
    expect(starts).toBe(0);
    await time.advance(1);
    expect(admission.status().waitingFor).toBe('memory');
    await time.advance(1_999);
    expect(starts).toBe(0);
    await time.advance(1);
    await launch;
    expect(reads).toBe(2);
    expect(timedOutProbeWasAborted).toBe(true);
    expect(starts).toBe(1);
  });

  // Story: Jonathon's admission decision uses a fresh VM memory reading rather than stale cached capacity
  // Asked: 2026-12-22 · Source: wake-safeguards ACCEPTANCE.md W2 (brief frozen 8:41 PM)
  // Catches: a reading older than five seconds being trusted without a fresh read
  it('re-reads a memory sample older than five seconds before admitting', async() => {
    const reads:WakeAdmissionMemoryReadResult[] = [
      { status: 'available', availableBytes: 20 * 1024 ** 3, ageMs: 5_001 },
      { status: 'available', availableBytes: 19 * 1024 ** 3, ageMs: 0 },
    ];
    const { admission } = memoryHarness(async() => reads.shift()!);
    let starts = 0;
    await admission.admitStart({ kind: 'container' }, async() => { starts++ });
    expect(starts).toBe(1);
    expect(reads).toHaveLength(0);
  });

  // Story: Jonathon's starts proceed when the VM backend has not started because no memory reader exists yet
  // Asked: 2026-12-22 · Source: wake-safeguards ACCEPTANCE.md W2 (brief frozen 8:41 PM)
  // Catches: backend_not_started being treated as unreadable memory and deadlocking startup
  it('admits when the memory backend is not started', async() => {
    const { admission } = memoryHarness(async() => ({ status: 'unavailable', reason: 'backend_not_started' }));
    let starts = 0;
    await admission.admitStart({ kind: 'container' }, async() => { starts++ });
    expect(starts).toBe(1);
    expect(admission.status().waitingFor).toBeUndefined();
  });

  // Story: Jonathon's chats with 19 GB of available VM memory start without a memory wait
  // Asked: 2026-12-16, reaffirmed 2026-12-22 · Source: wake-safeguards ACCEPTANCE.md superseded-spec direction
  // Catches: healthy memory incorrectly showing or entering a memory wait
  it('starts with 19 GB available without a memory-wait transition', async() => {
    const { admission } = memoryHarness(async() => ({ status: 'available', availableBytes: 19 * 1024 ** 3, ageMs: 0 }));
    const notices:boolean[] = [];
    let starts = 0;
    await admission.admitStart({ kind: 'model-cli', priority: 'human', onMemoryWait: waiting => notices.push(waiting) }, async() => { starts++ });
    expect(starts).toBe(1);
    expect(notices).toEqual([]);
    expect(admission.status().waitingFor).toBeUndefined();
  });

  // Story: Jonathon can quit while starts are queued without leaving orphaned requests or a stuck memory notice
  // Asked: 2026-12-22 · Source: wake-safeguards ACCEPTANCE.md break-it charter (brief frozen 8:41 PM)
  // Catches: dispose leaving a queued promise unresolved or failing to clear onMemoryWait
  it('rejects queued starts and clears memory wait when disposed', async() => {
    const { admission } = memoryHarness(async() => ({ status: 'available', availableBytes: 100 * 1024 * 1024, ageMs: 0 }));
    const notices:boolean[] = [];
    const launch = admission.admitStart({ kind: 'container', onMemoryWait: waiting => notices.push(waiting) }, async() => undefined);
    const rejected = launch.catch(error => error);
    await settle();
    expect(notices).toEqual([true]);

    admission.dispose();
    const error = await rejected;
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(notices).toEqual([true, false]);
    expect(admission.status().queuedLaunches).toBe(0);
  });

  // Story: Cancelling a start while memory holds it removes the wait notice and never launches the cancelled work
  // Asked: 2026-12-22 · Source: wake-safeguards ACCEPTANCE.md break-it charter
  // Catches: an aborted queued start launching later or leaving "Waiting for memory" stuck in chat
  it('clears the memory wait and rejects when the queued request is aborted', async() => {
    const { admission } = memoryHarness(async() => ({ status: 'available', availableBytes: 100 * 1024 * 1024, ageMs: 0 }));
    const controller = new AbortController();
    const notices:boolean[] = [];
    let starts = 0;
    const launch = admission.admitStart({
      kind: 'container', signal: controller.signal, onMemoryWait: waiting => notices.push(waiting),
    }, async() => { starts++ });
    const rejected = launch.catch(error => error);
    await settle();
    expect(notices).toEqual([true]);

    controller.abort();
    const error = await rejected;
    expect(error).toMatchObject({ name: 'AbortError' });
    expect(starts).toBe(0);
    expect(notices).toEqual([true, false]);
    expect(admission.status().queuedLaunches).toBe(0);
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

  // Story: Jonathon's queued agents stay parked while the Mac sleeps and start once it is really awake
  // Asked: 2026-12-14 · Source: ACCEPTANCE-wake-container-burst.md W1-W3
  // Catches: a launch during suspend or DarkWake, or a queue that never restarts after resume
  it('holds launches through suspend and DarkWake and starts them on resume', async() => {
    const { admission } = harness();
    const started:string[] = [];
    admission.onSuspend();
    const launch = admission.admitStart({ kind: 'model-cli' }, async() => { started.push('started') });
    await settle();
    expect(admission.status()).toMatchObject({ ready: false, waitingFor: 'suspended' });
    admission.onDarkWake();
    await settle();
    expect(admission.status()).toMatchObject({ ready: false, waitingFor: 'dark-wake' });
    expect(started).toEqual([]);

    admission.onResume();
    await launch;
    expect(started).toEqual(['started']);
  });
});
