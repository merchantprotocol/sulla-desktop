// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatHeartbeatAuthority } from '@pkg/agent/services/ChatHeartbeatAuthority';
import type { ChatHeartbeatDeliver } from '@pkg/agent/services/ChatHeartbeatScheduler';
import { CHAT_HEARTBEAT_MAX_DURATION_MS, type ChatHeartbeatStatus } from '@pkg/shared/chatHeartbeat';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';

const MINUTE = 60_000;
const START = 1_000_000;

class Fixture {
  readonly store = new MemoryChatHeartbeatStore();
  readonly deliver = vi.fn<ChatHeartbeatDeliver>(async() => true);
  readonly legacy = vi.fn(async() => [] as Awaited<ReturnType<MemoryChatHeartbeatStore['all']>>);
  busy = false;
  service = this.restart();

  restart(): ChatHeartbeatAuthority {
    return new ChatHeartbeatAuthority(this.store, {
      now: Date.now, isBusy: () => this.busy, deliver: this.deliver, legacy: this.legacy,
      pendingWait: async() => false, setActive: () => undefined,
    });
  }

  write(actor: 'agent' | 'human', intervalMinutes: number | null, threadId = 'a') {
    return this.service.configure(threadId, { intervalMinutes, setBy: actor }, async() => ({ channel: 'sulla-desktop' }));
  }
}

describe('durable chat heartbeat', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(START) });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() });

  it('serializes agent and human writes, with one cadence and a stable original deadline', async() => {
    // risk: an older write or a duplicate timer wakes a chat after a newer human OFF.
    const f = new Fixture();
    const statuses: ChatHeartbeatStatus[] = [];
    f.service.subscribe('a', { status: state => statuses.push(state) });
    const initial = await f.write('agent', 10);
    await vi.advanceTimersByTimeAsync(MINUTE);
    const updated = await f.write('human', 10);
    expect(updated).toMatchObject({ nextAt: initial.nextAt, expiresAt: initial.expiresAt, actor: 'human' });
    await Promise.all([f.write('agent', 5), f.write('human', null)]);
    expect(statuses.map(state => [state.revision, state.actor, state.intervalMinutes])).toEqual([
      [1, 'agent', 10], [2, 'human', 10], [3, 'agent', 5], [4, 'human', null],
    ]);
    await vi.advanceTimersByTimeAsync(12 * MINUTE);
    expect(f.deliver).not.toHaveBeenCalled();
    expect(await f.service.read('a')).toMatchObject({ enabled: false, actor: 'human', nextAt: null });
    expect(await f.write('agent', 10)).toMatchObject({ enabled: true, actor: 'agent', changedAt: Date.now() });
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
    // Vitest resets the fake clock with its timers; a process restart does not reset wall time.
    const restartedAt = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(restartedAt);
    f.service = f.restart();
    expect(await f.service.read('a')).toMatchObject({ nextAt: initial.nextAt, expiresAt: initial.expiresAt });
    await vi.advanceTimersByTimeAsync(6 * MINUTE);
    expect(f.deliver).toHaveBeenCalledTimes(1);
    await f.write('human', null);
    const offRestartedAt = Date.now();
    vi.clearAllTimers();
    vi.setSystemTime(offRestartedAt);
    f.service = f.restart();
    expect(await f.service.read('a')).toMatchObject({ enabled: false, actor: 'human' });
    await vi.advanceTimersByTimeAsync(20 * MINUTE);
    expect(f.deliver).toHaveBeenCalledTimes(1);
  });

  it('does not replay elapsed ticks after restart or pile up failed deliveries offline', async() => {
    // risk: missed wakes queue into a burst on recovery, or failed ones retry every second.
    const f = new Fixture();
    await f.write('agent', 2);
    vi.clearAllTimers();
    vi.setSystemTime(START + 20 * MINUTE);
    f.service = f.restart();
    f.deliver.mockResolvedValue(false);
    await f.service.hydrate();
    await vi.advanceTimersByTimeAsync(1_000);
    expect(f.deliver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(f.deliver).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(f.deliver).toHaveBeenCalledTimes(1);
    f.deliver.mockResolvedValue(true);
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(f.deliver).toHaveBeenCalledTimes(2);
  });

  it('pauses during a graph run and gives it a full new idle interval', async() => {
    // risk: a heartbeat wakes or interrupts a running graph or fires immediately after it completes.
    const f = new Fixture();
    await f.write('agent', 2);
    await vi.advanceTimersByTimeAsync(MINUTE);
    f.busy = true;
    f.service.activity('a', true);
    expect(await f.service.read('a')).toMatchObject({ paused: true, nextAt: null });
    await vi.advanceTimersByTimeAsync(3 * MINUTE);
    expect(f.deliver).not.toHaveBeenCalled();
    f.busy = false;
    f.service.activity('a', false);
    expect(await f.service.read('a')).toMatchObject({ paused: false, nextAt: Date.now() + 2 * MINUTE });
    await vi.advanceTimersByTimeAsync(2 * MINUTE - 1);
    expect(f.deliver).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(f.deliver).toHaveBeenCalledTimes(1);
  });

  it('broadcasts system OFF at the deadline while a wake waits and fences its release', async() => {
    // risk: a pending delivery delays auto-OFF or starts a graph after the six-hour limit.
    const f = new Fixture();
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve });
    const dispatched = vi.fn();
    f.deliver.mockImplementationOnce(async(_channel, _id, _message, _interval, _target, options) => {
      await held;
      if (options?.canDispatch?.()) dispatched();
      return false;
    });
    const notify = vi.fn();
    f.service.subscribe('a', { status: notify });
    await f.write('agent', 60);
    await vi.advanceTimersByTimeAsync(CHAT_HEARTBEAT_MAX_DURATION_MS);
    expect(f.deliver).toHaveBeenCalledTimes(1);
    expect(notify).toHaveBeenLastCalledWith(expect.objectContaining({
      enabled: false, actor: 'system', changedAt: START + CHAT_HEARTBEAT_MAX_DURATION_MS, nextAt: null,
    }));
    release();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(dispatched).not.toHaveBeenCalled();
    expect(await f.service.read('a')).toMatchObject({ enabled: false });
  });

  it('keeps reads observational even when the wall-clock deadline passes before the timer', async() => {
    // risk: a get tool changes revision, timing, or attribution instead of reporting state.
    const f = new Fixture();
    const initial = await f.write('human', 60);
    const before = await f.store.all();
    const timerCount = vi.getTimerCount();
    expect(await f.service.read('a')).toMatchObject({ revision: initial.revision, nextAt: initial.nextAt });
    vi.setSystemTime(START + CHAT_HEARTBEAT_MAX_DURATION_MS);
    expect(await f.service.read('a')).toMatchObject({ enabled: false, revision: initial.revision, nextAt: null });
    expect(await f.store.all()).toEqual(before);
    expect(vi.getTimerCount()).toBe(timerCount);
    await vi.advanceTimersByTimeAsync(60 * MINUTE);
    expect(await f.service.read('a')).toMatchObject({ enabled: false, revision: 2, actor: 'system' });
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
