// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatHeartbeatAuthority } from '@pkg/agent/services/ChatHeartbeatAuthority';
import type { ChatHeartbeatDeliver, ChatHeartbeatJobTarget } from '@pkg/agent/services/ChatHeartbeatScheduler';
import type { ChatHeartbeatStatus } from '@pkg/shared/chatHeartbeat';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';
import { NodeTimeoutHarness } from '../../Support/NodeTimeoutHarness';

const MINUTE = 60_000;
const START = 1_000_000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

class Fixture {
  readonly store = new MemoryChatHeartbeatStore();
  readonly deliver = vi.fn<ChatHeartbeatDeliver>(async() => true);
  readonly legacy = vi.fn(async() => [] as Awaited<ReturnType<MemoryChatHeartbeatStore['all']>>);
  busy = false;
  waitingOnChildren = false;
  service: ChatHeartbeatAuthority;

  constructor(private readonly timers?: NodeTimeoutHarness) {
    this.service = this.restart();
  }

  restart(): ChatHeartbeatAuthority {
    return new ChatHeartbeatAuthority(this.store, {
      now: Date.now, setTimer: this.timers?.setTimer, clearTimer: this.timers?.clearTimer,
      isBusy: () => this.busy || this.waitingOnChildren, deliver: this.deliver, legacy: this.legacy,
      pendingWait: async() => false, setActive: () => undefined,
    });
  }

  write(actor: 'agent' | 'human', intervalMinutes: number | null, threadId = 'a', target?: ChatHeartbeatJobTarget) {
    return this.service.configure(threadId, { intervalMinutes, setBy: actor }, async() => ({ channel: 'sulla-desktop', target }));
  }
}

describe('durable chat heartbeat', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(START) });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() });

  it('serializes agent and human writes, with one cadence and a stable deadline', async() => {
    // risk: an older write or a duplicate timer wakes a chat after a newer human OFF.
    const f = new Fixture();
    const statuses: ChatHeartbeatStatus[] = [];
    f.service.subscribe('a', { status: state => statuses.push(state) });
    const initial = await f.write('agent', 10);
    await vi.advanceTimersByTimeAsync(MINUTE);
    const updated = await f.write('human', 10);
    expect(updated).toMatchObject({ nextAt: initial.nextAt, expiresAt: null, actor: 'human' });
    await Promise.all([f.write('agent', 5), f.write('human', null)]);
    expect(statuses.map(state => [state.revision, state.actor, state.intervalMinutes])).toEqual([
      [1, 'agent', 10], [2, 'human', 10], [3, 'agent', 5], [4, 'human', null],
    ]);
    await vi.advanceTimersByTimeAsync(12 * MINUTE);
    expect(f.deliver).not.toHaveBeenCalled();
    expect(await f.service.read('a')).toMatchObject({ enabled: false, actor: 'human', nextAt: null });
    expect(await f.write('agent', 10)).toMatchObject({ enabled: true, actor: 'agent', changedAt: Date.now(), expiresAt: null });
    expect(vi.getTimerCount()).toBe(1);
    await vi.advanceTimersByTimeAsync(10 * MINUTE);
    expect(f.deliver).toHaveBeenCalledTimes(1);
  });

  it('restores an unelapsed countdown on restart and keeps a human OFF over legacy ON', async() => {
    // risk: restart or a stale legacy ON extends the schedule or resurrects a cancelled wake.
    const f = new Fixture();
    const initial = await f.write('agent', 10);
    const [legacyOn] = await f.store.all();
    f.legacy.mockResolvedValue([legacyOn]);
    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    const restartedAt = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(restartedAt);
    f.service = f.restart();
    expect(await f.service.read('a')).toMatchObject({ nextAt: initial.nextAt, expiresAt: null });
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    expect(f.deliver).toHaveBeenCalledTimes(1);
    await f.write('human', null);
    vi.clearAllTimers();
    vi.setSystemTime(restartedAt + 6 * MINUTE);
    f.service = f.restart();
    expect(await f.service.read('a')).toMatchObject({ enabled: false, actor: 'human' });
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(f.deliver).toHaveBeenCalledTimes(1);
  });

  it('delivers one overdue beat after restart without replaying a catch-up burst', async() => {
    // risk: a missed deadline is either lost forever or replayed once per offline interval.
    const f = new Fixture();
    await f.write('agent', 1);
    vi.clearAllTimers();
    vi.setSystemTime(START + 20 * MINUTE);
    f.service = f.restart();
    await f.service.hydrate();
    expect(await f.service.read('a')).toMatchObject({
      enabled: true, paused: false, expiresAt: null, nextAt: Date.now(),
    });
    await vi.advanceTimersByTimeAsync(0);
    expect(f.deliver).toHaveBeenCalledTimes(1);
    expect(await f.service.read('a')).toMatchObject({
      enabled: true, paused: false, expiresAt: null, nextAt: Date.now() + MINUTE,
    });
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.deliver).toHaveBeenCalledTimes(2);
  });

  it('configures a busy thread with a future deadline and delivers when that deadline arrives', async() => {
    // risk: a running graph suppresses a heartbeat indefinitely or resets its interval when idle.
    const f = new Fixture();
    let dispatchAllowedAtDelivery = false;
    f.deliver.mockImplementation(async(_channel, _threadId, _message, _interval, _target, options) => {
      dispatchAllowedAtDelivery = options?.canDispatch?.() ?? false;
      return true;
    });
    f.busy = true;
    const status = await f.write('agent', 2);
    expect(status).toMatchObject({ enabled: true, paused: false, nextAt: START + 2 * MINUTE, expiresAt: null });

    await vi.advanceTimersByTimeAsync(2 * MINUTE);

    expect(f.deliver).toHaveBeenCalledTimes(1);
    expect(f.deliver.mock.calls[0]?.[5]).toMatchObject({ busy: true });
    expect(dispatchAllowedAtDelivery).toBe(true);
    expect(await f.service.read('a')).toMatchObject({ enabled: true, paused: false, nextAt: START + 4 * MINUTE });
  });

  it('honors a one-minute interval for a delegated task while a manager waits on children', async() => {
    // risk: the historical delegated floor or parked-manager liveness gate blocks the fallback wake.
    const f = new Fixture();
    f.waitingOnChildren = true;
    const target = { jobId: 'manager-job', taskIndex: 0 };
    const status = await f.write('agent', 1, 'parked-manager', target);
    expect(status).toMatchObject({ enabled: true, intervalMinutes: 1, paused: false, nextAt: START + MINUTE });

    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(f.deliver).toHaveBeenCalledTimes(1);
    expect(f.deliver.mock.calls[0]?.[4]).toEqual(target);
    expect(f.deliver.mock.calls[0]?.[5]).toMatchObject({ busy: true });
  });

  it('keeps the due event alive while readiness takes longer than the former timeout', async() => {
    // risk: readiness arriving late silently drops the only heartbeat due on this interval.
    const f = new Fixture();
    let release!: () => void;
    const ready = new Promise<void>(resolve => { release = resolve });
    let dispatchAllowed = false;
    let readinessAborted = true;
    f.deliver.mockImplementationOnce(async(_channel, _threadId, _message, _interval, _target, options) => {
      await ready;
      dispatchAllowed = options?.canDispatch?.() ?? false;
      readinessAborted = options?.readinessSignal?.aborted ?? true;
      return true;
    });
    await f.write('agent', 1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.deliver).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(16_000);
    release();
    await vi.advanceTimersByTimeAsync(0);
    expect(f.deliver).toHaveBeenCalledTimes(1);
    expect(dispatchAllowed).toBe(true);
    expect(readinessAborted).toBe(false);
  });

  it('coalesces all due ticks during one delivery into one follow-up delivery', async() => {
    // risk: a long turn spawns duplicate heartbeats or prevents the next due update from ever being handled.
    const f = new Fixture();
    let release!: (accepted: boolean) => void;
    f.deliver.mockImplementationOnce(() => new Promise<boolean>(resolve => { release = resolve }));
    await f.write('agent', 1);
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(f.deliver).toHaveBeenCalledTimes(1);

    await vi.advanceTimersByTimeAsync(4 * MINUTE);
    expect(f.deliver).toHaveBeenCalledTimes(1);
    release(true);
    await vi.advanceTimersByTimeAsync(0);

    expect(f.deliver).toHaveBeenCalledTimes(2);
    expect(await f.service.read('a')).toMatchObject({ nextAt: START + 6 * MINUTE, paused: false });
  });

  it('treats an accepted queued beat as delivered and keeps the regular clock armed', async() => {
    // risk: accepted queue writes are mistaken for failed delivery and the beat is dropped from status.
    const f = new Fixture();
    f.deliver.mockResolvedValueOnce({ delivered: false, queued: true });
    const beats = vi.fn();
    f.service.subscribe('a', { status: () => undefined, beat: beats });
    await f.write('agent', 1);
    await vi.advanceTimersByTimeAsync(MINUTE);

    expect(f.deliver).toHaveBeenCalledTimes(1);
    expect(beats).toHaveBeenCalledTimes(1);
    expect(await f.service.read('a')).toMatchObject({ enabled: true, nextAt: START + 2 * MINUTE });
  });

  it('does not switch itself off after six hours without an explicit expiry', async() => {
    // risk: a hidden automatic cutoff interrupts open work despite the heartbeat staying enabled.
    const f = new Fixture();
    await f.write('human', 360);

    await vi.advanceTimersByTimeAsync(6 * 60 * MINUTE);

    expect(f.deliver).toHaveBeenCalledTimes(1);
    expect(await f.service.read('a')).toMatchObject({
      enabled: true, intervalMinutes: 360, expiresAt: null, nextAt: START + 12 * 60 * MINUTE,
    });
  });

  it('honors an explicit expiry and keeps reads observational before its timer commits OFF', async() => {
    // risk: removing automatic expiry also disables explicit user-chosen expiry or makes reads mutate state.
    const f = new Fixture();
    const expiry = START + 5 * MINUTE;
    const initial = await f.service.configure('a', { intervalMinutes: 60, setBy: 'human', expiresAt: expiry },
      async() => ({ channel: 'sulla-desktop' }));
    const before = await f.store.all();
    expect(initial).toMatchObject({ expiresAt: expiry, enabled: true });
    await vi.advanceTimersByTimeAsync(expiry - START - 1);
    expect(await f.service.read('a')).toMatchObject({ enabled: true, intervalMinutes: 60, revision: initial.revision });
    expect(await f.store.all()).toEqual(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(await f.service.read('a')).toMatchObject({ enabled: false, revision: initial.revision! + 1, actor: 'system' });
  });

  it('waits for a very long configured interval instead of letting Node overflow it', async() => {
    // risk: an oversized interval is converted to a 1 ms wake by Node's setTimeout limit.
    const timers = new NodeTimeoutHarness(() => Date.now(), time => vi.setSystemTime(time));
    const f = new Fixture(timers);
    const intervalMinutes = Math.floor(MAX_TIMER_DELAY_MS / MINUTE) + 1;
    const dueAt = START + intervalMinutes * MINUTE;
    const status = await f.write('agent', intervalMinutes);

    expect(status).toMatchObject({ enabled: true, intervalMinutes, nextAt: dueAt });
    expect(timers.requestedDelays[0]).toBe(MAX_TIMER_DELAY_MS);

    await timers.fireNext();
    expect(Date.now()).toBe(START + MAX_TIMER_DELAY_MS);
    expect(f.deliver).not.toHaveBeenCalled();
    expect(timers.requestedDelays[1]).toBe(dueAt - Date.now());

    await timers.fireNext();
    expect(Date.now()).toBe(dueAt);
    await vi.waitFor(() => expect(f.deliver).toHaveBeenCalledOnce());
  });

  it('does not report an uncommitted human write and accepts a later retry', async() => {
    // risk: a lost persistence connection shows OFF when durable state is still ON.
    const f = new Fixture();
    await f.write('agent', 10);
    const notify = vi.fn();
    f.service.subscribe('a', { status: notify });
    f.store.failWrites = true;
    await expect(f.write('human', null)).rejects.toThrow('Storage unavailable');
    expect(notify).not.toHaveBeenCalled();
    expect(await f.service.read('a')).toMatchObject({ enabled: true, actor: 'agent' });
    f.store.failWrites = false;
    expect(await f.write('human', null)).toMatchObject({ enabled: false, actor: 'human' });
  });
});
