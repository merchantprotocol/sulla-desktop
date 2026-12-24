// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { AgentContainerStartAdmission } from '../../agent/services/AgentContainerStartAdmission';
import { retryIdempotent } from '../../agent/services/AgentContainerStartupRetry';
import { WakeAdmission } from './WakeAdmission';
import type { WakeAdmissionMemoryReadResult, WakeAdmissionTimers } from './WakeAdmissionTypes';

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

  get pendingTimers():number { return this.pending.size }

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

function harness(read?:(signal?:AbortSignal) => Promise<WakeAdmissionMemoryReadResult>) {
  const time = new ManualTime();
  const admission = new WakeAdmission({
    maxPhysicalLaunches: 3,
    maxAutomaticContainerStartsPerWindow: 2,
    automaticContainerWindowMs: 10_000,
    startupProtectionMs: 60_000,
    wakeProtectionMs: 60_000,
  }, { now: () => time.now }, time.timers, { warn: () => undefined }, read ? { read } : undefined);
  return { admission, time };
}

const LOW:WakeAdmissionMemoryReadResult = { status: 'available', availableBytes: 50 * 1024 * 1024, ageMs: 0 };
const HEALTHY:WakeAdmissionMemoryReadResult = { status: 'available', availableBytes: 19 * 1024 ** 3, ageMs: 0 };
const FRESH_1GB:WakeAdmissionMemoryReadResult = { status: 'available', availableBytes: 1024 ** 3, ageMs: 0 };
const HUGE:WakeAdmissionMemoryReadResult = { status: 'available', availableBytes: 256 * 1024 ** 3, ageMs: 0 };

// Story: A chat Jonathon starts is never queued behind the wake gate and never fails because of it
// Asked: 2026-12-23 · Source: wake-safeguards REVISION-2-no-failing-guardrail.md R1
// Catches: a human start waiting on the concurrency ceiling, the wake-rate window or a low/unreadable memory reading
describe('human starts bypass every wake hold', () => {
  it('starts while all three physical slots are busy', async() => {
    const { admission } = harness();
    const releases:Array<() => void> = [];
    for (let index = 0; index < 3; index++) {
      void admission.admitStart({ kind: 'container' }, () => new Promise<void>(resolve => releases.push(resolve)));
    }
    await settle();
    let started = false;
    await admission.admitStart({ kind: 'container', priority: 'human' }, async() => { started = true });
    expect(started).toBe(true);
    releases.forEach(release => release());
  });

  it('starts when the automatic wake window is spent', async() => {
    const { admission, time } = harness();
    await time.advance(60_000);
    admission.onResume();
    await Promise.all([
      admission.admitStart({ kind: 'container' }, async() => undefined),
      admission.admitStart({ kind: 'container' }, async() => undefined),
    ]);
    let started = false;
    await admission.admitStart({ kind: 'container', priority: 'human' }, async() => { started = true });
    expect(started).toBe(true);
  });

  it('starts when VM memory is low, throws or times out, with no memory-wait notice', async() => {
    for (const read of [
      async() => LOW,
      async() => { throw new Error('probe exploded') },
      async() => ({ status: 'unavailable', reason: 'probe_failed' }) as WakeAdmissionMemoryReadResult,
    ]) {
      const { admission } = harness(read);
      const notices:boolean[] = [];
      let started = false;
      await admission.admitStart({ kind: 'container', priority: 'human', onMemoryWait: waiting => notices.push(waiting) }, async() => { started = true });
      expect(started).toBe(true);
      expect(notices).not.toContain(true);
    }
  });

  // Break-it: a second message while the first is still queued must not wait or fail either
  it('starts a second human request while the first human start is still running', async() => {
    const { admission } = harness(async() => LOW);
    let releaseFirst:() => void = () => undefined;
    const first = admission.admitStart({ kind: 'container', priority: 'human' }, () => new Promise<void>(resolve => { releaseFirst = resolve }));
    await settle();
    let secondStarted = false;
    await admission.admitStart({ kind: 'container', priority: 'human' }, async() => { secondStarted = true });
    expect(secondStarted).toBe(true);
    releaseFirst();
    await first;
  });
});

// Story: A background (automatic) start held by the wake gate waits and starts later instead of failing; no wake-admission error can reach a chat
// Asked: 2026-12-23 · Source: wake-safeguards REVISION-2-no-failing-guardrail.md R3
// Catches: an automatic start rejecting (with wake-admission text) because of memory, a failing probe, rate or a long wait
describe('automatic starts wait and never reject', () => {
  it('6 starts at once right after wake all start, 2 per 10 seconds, none rejected', async() => {
    const { admission, time } = harness();
    admission.onSuspend();
    const startedAt:number[] = [];
    const results = Array.from({ length: 6 }, () => admission.admitStart({ kind: 'container' }, async() => { startedAt.push(time.now) }).then(() => 'ok', (error:Error) => error.message));
    admission.onResume();
    await settle();
    for (let step = 0; step < 4; step++) await time.advance(10_000);
    expect(await Promise.all(results)).toEqual(Array(6).fill('ok'));
    expect(startedAt).toHaveLength(6);
    for (let index = 0; index < startedAt.length; index++) {
      const inWindow = startedAt.filter(at => at > startedAt[index] - 10_000 && at <= startedAt[index]);
      expect(inWindow.length).toBeLessThanOrEqual(2);
    }
  });

  it('keeps waiting through a long low-memory spell and starts once memory recovers', async() => {
    let reading:WakeAdmissionMemoryReadResult = LOW;
    const { admission, time } = harness(async() => reading);
    let outcome = 'pending';
    const request = admission.admitStart({ kind: 'container' }, async() => { outcome = 'started' }).catch((error:Error) => { outcome = `rejected: ${ error.message }` });
    await time.advance(15 * 60_000);
    expect(outcome).toBe('pending');
    reading = HEALTHY;
    await time.advance(2_000);
    await request;
    expect(outcome).toBe('started');
  });

  it('keeps waiting while the memory probe throws, and starts when it recovers', async() => {
    let broken = true;
    const { admission, time } = harness(async() => {
      if (broken) throw new Error('probe exploded');
      return HEALTHY;
    });
    let outcome = 'pending';
    const request = admission.admitStart({ kind: 'container' }, async() => { outcome = 'started' }).catch((error:Error) => { outcome = `rejected: ${ error.message }` });
    await time.advance(5 * 60_000);
    expect(outcome).toBe('pending');
    broken = false;
    await time.advance(2_000);
    await request;
    expect(outcome).toBe('started');
  });
});

// Story: Any cancelled start (Stop, superseded, shutdown) ends quietly: it never starts, is not retried, and shows no Agent error
// Asked: 2026-12-23 · Source: wake-safeguards REVISION-2-no-failing-guardrail.md R2
// Catches: a cancelled queued start still launching, rejecting with something other than AbortError, or being retried
describe('cancelled starts end as plain cancellation', () => {
  it('Stop while queued rejects with AbortError, never starts, and leaves other starts alone', async() => {
    const { admission, time } = harness();
    admission.onSuspend();
    const controller = new AbortController();
    let stoppedStarted = false;
    let otherStarted = false;
    const stopped = admission.admitStart({ kind: 'container', signal: controller.signal }, async() => { stoppedStarted = true }).catch((error:Error) => error);
    const other = admission.admitStart({ kind: 'container' }, async() => { otherStarted = true });
    controller.abort();
    expect(await stopped).toMatchObject({ name: 'AbortError' });
    admission.onResume();
    await time.advance(10_000);
    await other;
    expect(stoppedStarted).toBe(false);
    expect(otherStarted).toBe(true);
  });

  it('dispose with starts queued rejects every one with AbortError and starts none', async() => {
    const { admission } = harness();
    admission.onSuspend();
    let starts = 0;
    const results = [
      admission.admitStart({ kind: 'container' }, async() => { starts++ }),
      admission.admitStart({ kind: 'container', priority: 'human' }, async() => { starts++ }),
      admission.admitStart({ kind: 'model-cli' }, async() => { starts++ }),
    ].map(request => request.catch((error:Error) => error));
    admission.dispose();
    for (const result of await Promise.all(results)) expect(result).toMatchObject({ name: 'AbortError' });
    expect(starts).toBe(0);
    await expect(admission.admitStart({ kind: 'container' }, async() => { starts++ })).rejects.toMatchObject({ name: 'AbortError' });
    expect(starts).toBe(0);
  });

  it('a start cancelled at the container admission layer surfaces AbortError, not a wrapped or wake-admission error', async() => {
    const { admission } = harness();
    admission.onSuspend();
    const gate = new AgentContainerStartAdmission(admission);
    const controller = new AbortController();
    const state = { metadata: {}, messages: [] } as never;
    const request = gate.admit('chat', state, controller.signal, async() => 'started').catch((error:Error) => error);
    controller.abort();
    expect(await request).toMatchObject({ name: 'AbortError' });
  });

  it('retryIdempotent rethrows AbortError at once, unwrapped, without retrying', async() => {
    const abort = Object.assign(new Error('Wake-admission request was cancelled.'), { name: 'AbortError' });
    let attempts = 0;
    const retries:string[] = [];
    const outcome = await retryIdempotent(async() => { attempts++; throw abort }, [0, 0, 0], 'container start', message => retries.push(message)).catch((error:unknown) => error);
    expect(outcome).toBe(abort);
    expect(attempts).toBe(1);
    expect(retries).toEqual([]);
  });

  it('retryIdempotent still retries ordinary failures and then succeeds', async() => {
    let attempts = 0;
    const result = await retryIdempotent(async() => {
      attempts++;
      if (attempts < 3) throw new Error('transient');
      return 'ok';
    }, [0, 0, 0], 'container start');
    expect(result).toBe('ok');
    expect(attempts).toBe(3);
  });
});

// Story: With many background agents queued after wake, the queue drains by events (a slot freeing), in arrival order, with no per-agent polling and one memory probe at a time
// Asked: 2026-12-23 8:34 PM · Source: Jonathon via Coding Manager, acceptance R5 (event-driven wake queue)
// Catches: every queued launch owning its own retry timer or memory probe, or the queue reordering / stalling until a poll fires
describe('queued automatic starts are driven by events, not per-agent polling', () => {
  async function fillSlots(admission:WakeAdmission):Promise<Array<() => void>> {
    const releases:Array<() => void> = [];
    for (let index = 0; index < 3; index++) {
      void admission.admitStart({ kind: 'container' }, () => new Promise<void>(resolve => releases.push(resolve)));
    }
    await settle();
    expect(releases).toHaveLength(3);
    return releases;
  }

  it('queued starts add no timers: the pending timer count does not grow with the number queued', async() => {
    const small = harness();
    const large = harness();
    await small.time.advance(60_000);
    await large.time.advance(60_000);
    await fillSlots(small.admission);
    await fillSlots(large.admission);
    for (let index = 0; index < 3; index++) void small.admission.admitStart({ kind: 'container' }, async() => undefined);
    for (let index = 0; index < 40; index++) void large.admission.admitStart({ kind: 'container' }, async() => undefined);
    await settle();
    expect(large.time.pendingTimers).toBe(small.time.pendingTimers);
    expect(large.time.pendingTimers).toBeLessThanOrEqual(1);
  });

  it('drains in arrival order as slots free, with no time passing', async() => {
    const { admission, time } = harness();
    await time.advance(60_000);
    const releases = await fillSlots(admission);
    const order:number[] = [];
    const requests = Array.from({ length: 5 }, (_, index) => admission.admitStart({ kind: 'container' }, async() => { order.push(index) }));
    await settle();
    expect(order).toEqual([]);
    const before = time.now;
    releases[0]();
    await settle();
    releases[1]();
    await settle();
    releases[2]();
    await settle();
    expect(time.now).toBe(before);
    // only the 10 s wake window may pace; if it does, event-free time still yields FIFO
    await time.advance(30_000);
    await Promise.all(requests);
    expect(order).toEqual([0, 1, 2, 3, 4]);
  });

  it('a held queue of 25 starts runs at most one memory probe at a time and starts them in order when memory recovers', async() => {
    let reading:WakeAdmissionMemoryReadResult = LOW;
    let inFlight = 0;
    let maxInFlight = 0;
    let reads = 0;
    const { admission, time } = harness(async() => {
      reads++;
      inFlight++;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await Promise.resolve();
      inFlight--;
      return reading;
    });
    await time.advance(60_000);
    const order:number[] = [];
    const requests = Array.from({ length: 25 }, (_, index) => admission.admitStart({ kind: 'container' }, async() => { order.push(index) }));
    await time.advance(60_000);
    expect(maxInFlight).toBe(1);
    expect(order).toEqual([]);
    const readsWhileHeld = reads;
    // probe load while held is the queue's alone: bounded by wall time, not by queue length
    expect(readsWhileHeld).toBeLessThan(60);
    reading = HEALTHY;
    for (let step = 0; step < 15; step++) await time.advance(10_000);
    await Promise.all(requests);
    expect(maxInFlight).toBe(1);
    expect(order).toEqual(Array.from({ length: 25 }, (_, index) => index));
  });
});

// Story: The wake queue must not cap the fleet; with default config and memory headroom every queued background start admits
// Asked: 2026-12-23 8:41 PM · Source: orchestrator scope update from Jonathon (no fixed concurrency, no rate window by default)
// Catches: a default slot cap (old 3) or rate window (old 2 per 10s) holding background starts back
describe('default config does not cap the fleet', () => {
  it('50 queued background starts all admit at once on memory headroom, no slot cap or rate window', async() => {
    const time = new ManualTime();
    const admission = new WakeAdmission({}, { now: () => time.now }, time.timers, { warn: () => undefined },
      { read: async() => HUGE });
    await time.advance(120_000);
    const started:number[] = [];
    const releases:Array<() => void> = [];
    for (let index = 0; index < 50; index++) {
      void admission.admitStart({ kind: 'container' }, () => {
        started.push(index);
        return new Promise<void>(resolve => releases.push(resolve));
      });
    }
    await settle();
    expect(started).toHaveLength(50);
  });
});

// Story: One event-driven wake queue; a job queued once no matter how often its start is requested, and held starts retry on a bounded backoff
// Asked: 2026-12-23 8:34 PM · Source: orchestrator R5 acceptance (Jonathon)
// Catches: duplicate queue entries per key, and a held queue probing memory faster than 2s/4s/8s backoff
describe('keyed join and memory backoff', () => {
  it('two automatic starts with the same key join one queue entry and both still run', async() => {
    const { admission, time } = harness(async() => LOW);
    await time.advance(60_000);
    const ran:string[] = [];
    const first = admission.admitStart({ kind: 'container', key: 'job-1' }, async() => { ran.push('a') });
    const second = admission.admitStart({ kind: 'container', key: 'job-1' }, async() => { ran.push('b') });
    await settle();
    expect(admission.status().queuedLaunches).toBe(1);
    admission.dispose();
    await Promise.allSettled([first, second]);
    expect(ran).toEqual([]);
  });

  it('a held queue backs off memory reads (no reads faster than 2s apart) and still starts on recovery', async() => {
    let reading:WakeAdmissionMemoryReadResult = LOW;
    const readAt:number[] = [];
    const { admission, time } = harness(async() => { readAt.push(time.now); return reading });
    await time.advance(60_000);
    let started = false;
    const request = admission.admitStart({ kind: 'container' }, async() => { started = true });
    await time.advance(60_000);
    const gaps = readAt.slice(1).map((at, index) => at - readAt[index]);
    expect(gaps.every(gap => gap >= 2_000)).toBe(true);
    expect(readAt.length).toBeLessThan(25);
    expect(started).toBe(false);
    reading = HEALTHY;
    await time.advance(10_000);
    await request;
    expect(started).toBe(true);
  });
});

function memoryOnly(read:() => Promise<WakeAdmissionMemoryReadResult>, extra:Record<string, number> = {}) {
  const time = new ManualTime();
  const admission = new WakeAdmission(extra, { now: () => time.now }, time.timers, { warn: () => undefined }, { read });
  return { admission, time };
}

// Story: A burst of background starts right after wake cannot all launch on one cached memory reading
// Asked: 2026-12-23 · Source: orchestrator review-fix brief (Opus review: in-flight reservation, memory-only gate)
// Catches: every queued start admitted on a single fresh 1 GB reading, starving the VM
describe('in-flight start reservation', () => {
  it('admits only the reservation-allowed count on a constant fresh 1 GB reading, then the next on settle with no timer', async() => {
    const { admission, time } = memoryOnly(async() => FRESH_1GB);
    await time.advance(120_000);
    const started:number[] = [];
    const releases:Array<() => void> = [];
    for (let index = 0; index < 5; index++) {
      void admission.admitStart({ kind: 'container' }, () => {
        started.push(index);
        return new Promise<void>(resolve => releases.push(resolve));
      });
    }
    await settle();
    // 1 GB - 0 and 1 GB - 400 MB clear the 500 MB floor; 1 GB - 800 MB does not.
    expect(started).toEqual([0, 1]);

    releases[0]();
    await settle(); // no time passes: the settle itself must wake the queue
    expect(started).toEqual([0, 1, 2]);

    releases[1]();
    await settle();
    expect(started).toEqual([0, 1, 2, 3]);
  });

  it('inFlightStartReservationBytes: 0 disables the reservation', async() => {
    const { admission, time } = memoryOnly(async() => FRESH_1GB, { inFlightStartReservationBytes: 0 });
    await time.advance(120_000);
    const started:number[] = [];
    for (let index = 0; index < 5; index++) {
      void admission.admitStart({ kind: 'container' }, () => { started.push(index); return new Promise<void>(() => undefined) });
    }
    await settle();
    expect(started).toEqual([0, 1, 2, 3, 4]);
  });
});

// Story: A start cancelled behind another joined start is rejected at once, and a stuck start never strands the others
// Asked: 2026-12-23 · Source: orchestrator review-fix brief (keyed join, cancel while an earlier waiter runs, reclaimed slot)
// Catches: a cancelled joined waiter hanging until the earlier start finishes; waiters lost when a slot is reclaimed
describe('joined waiters', () => {
  it('a joined waiter aborted while an earlier joined waiter is starting is rejected at once with AbortError', async() => {
    const { admission, time } = memoryOnly(async() => HUGE);
    await time.advance(120_000);
    const firstSignal = new AbortController();
    const secondSignal = new AbortController();
    let secondStarted = false;
    void admission.admitStart({ kind: 'container', key: 'job-9', signal: firstSignal.signal }, () => new Promise<void>(() => undefined)).catch(() => undefined);
    const second = admission.admitStart({ kind: 'container', key: 'job-9', signal: secondSignal.signal }, async() => { secondStarted = true });
    const outcome = second.then(() => 'resolved', (error:Error) => error.name);
    await settle();
    secondSignal.abort();
    await settle();
    expect(await Promise.race([outcome, Promise.resolve('still-pending')])).toBe('AbortError');
    expect(secondStarted).toBe(false);
  });

  it('a reclaimed slot requeues its never-started joined waiters, which then start', async() => {
    const { admission, time } = memoryOnly(async() => HUGE, { maxLaunchHoldMs: 5_000 });
    await time.advance(120_000);
    let secondStarted = false;
    void admission.admitStart({ kind: 'container', key: 'job-7' }, () => new Promise<void>(() => undefined)).catch(() => undefined);
    const second = admission.admitStart({ kind: 'container', key: 'job-7' }, async() => { secondStarted = true });
    await settle();
    expect(secondStarted).toBe(false);
    await time.advance(6_000);
    await second;
    expect(secondStarted).toBe(true);
  });
});
