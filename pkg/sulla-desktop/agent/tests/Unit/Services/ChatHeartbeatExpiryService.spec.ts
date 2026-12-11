// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatHeartbeatStatus } from '@pkg/shared/chatHeartbeat';
import { normalizeChatHeartbeatConfig } from '@pkg/shared/chatHeartbeat';
import { ChatHeartbeatExpiryService } from '@pkg/agent/services/ChatHeartbeatExpiryService';
import { ChatHeartbeatRuntimeFactory } from '@pkg/agent/services/ChatHeartbeatRuntimeFactory';
import type { ChatHeartbeatDeliver, ChatHeartbeatRuntime } from '@pkg/agent/services/ChatHeartbeatScheduler';
import { HeartbeatNoticeBuilder } from '@pkg/agent/services/HeartbeatNoticeBuilder';
import { NodeTimeoutHarness } from '../../Support/NodeTimeoutHarness';

const MINUTE = 60_000;
const START = 1_000_000;
const MAX_TIMER_DELAY_MS = 2 ** 31 - 1;

class Fixture {
  readonly setTimer: ReturnType<typeof vi.fn<typeof setTimeout>>;
  readonly clearTimer: ReturnType<typeof vi.fn<typeof clearTimeout>>;
  readonly deliver = vi.fn<ChatHeartbeatDeliver>(async() => true);
  readonly emitStatus = vi.fn(() => ({} as ChatHeartbeatStatus));
  readonly runtimeFactory = new ChatHeartbeatRuntimeFactory();
  readonly service: ChatHeartbeatExpiryService;

  constructor(timers?: NodeTimeoutHarness) {
    this.setTimer = vi.fn(timers?.setTimer ?? setTimeout);
    this.clearTimer = vi.fn(timers?.clearTimer ?? clearTimeout);
    this.service = new ChatHeartbeatExpiryService({
      now: Date.now,
      setTimer: this.setTimer as unknown as typeof setTimeout,
      clearTimer: this.clearTimer,
      deliver: this.deliver,
      isCurrent: () => true,
      clearTimers: (runtime) => {
        if (runtime.expiryTimer) this.clearTimer(runtime.expiryTimer);
        runtime.expiryTimer = null;
      },
      unregisterJobTask: vi.fn(),
      emitStatus: this.emitStatus,
      noticeBuilder: new HeartbeatNoticeBuilder('UTC'),
    });
  }

  runtime(expiresAt: number | null = null): ChatHeartbeatRuntime {
    const config = normalizeChatHeartbeatConfig({
      intervalMinutes: 1, message: 'Check the work.', setBy: 'agent', startedAt: START, expiresAt,
    });
    const runtime = this.runtimeFactory.create({ threadId: 'heartbeat-thread', channel: 'sulla-desktop', config });
    runtime.config = config;
    runtime.startedAt = START;
    runtime.expiresAt = expiresAt;
    return runtime;
  }
}

describe('ChatHeartbeatExpiryService', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(START) });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() });

  it('leaves an enabled heartbeat open-ended unless an expiry was explicitly supplied', async() => {
    // risk: a hidden six-hour expiry silently switches off an otherwise enabled heartbeat.
    const f = new Fixture();
    const runtime = f.runtime();

    expect(f.service.resolveWindow(runtime.config)).toEqual({ startedAt: START, expiresAt: null });
    f.service.schedule(runtime);
    await vi.advanceTimersByTimeAsync(6 * 60 * MINUTE);

    expect(f.setTimer).not.toHaveBeenCalled();
    expect(runtime.config.intervalMinutes).toBe(1);
    expect(runtime.expiresAt).toBeNull();
    expect(f.deliver).not.toHaveBeenCalled();
  });

  it('preserves and honors an explicit expiry through final delivery', async() => {
    // risk: removing automatic expiry also discards an expiry the caller deliberately set.
    const f = new Fixture();
    const expiry = START + 2 * MINUTE;
    const runtime = f.runtime(expiry);
    runtime.onBeat = vi.fn();

    expect(f.service.resolveWindow(runtime.config)).toEqual({ startedAt: START, expiresAt: expiry });
    f.service.schedule(runtime);
    expect(f.setTimer).toHaveBeenCalledOnce();
    await vi.advanceTimersByTimeAsync(2 * MINUTE);

    expect(runtime.config.intervalMinutes).toBeNull();
    expect(runtime.expiresAt).toBeNull();
    expect(f.deliver).toHaveBeenCalledOnce();
    expect(f.deliver.mock.calls[0]?.[5]).toMatchObject({ final: true });
    expect(runtime.onBeat).toHaveBeenCalledOnce();
  });

  it('rechecks an explicit expiry beyond Node timer range and expires only at its deadline', async() => {
    // risk: Node clamps oversized setTimeout delays to 1 ms and disables a long-lived heartbeat early.
    const timers = new NodeTimeoutHarness(() => Date.now(), time => vi.setSystemTime(time));
    const f = new Fixture(timers);
    const expiresAt = START + MAX_TIMER_DELAY_MS + 30 * MINUTE;
    const runtime = f.runtime(expiresAt);
    runtime.onBeat = vi.fn();

    f.service.schedule(runtime);
    expect(timers.requestedDelays[0]).toBe(MAX_TIMER_DELAY_MS);

    await timers.fireNext();
    expect(Date.now()).toBe(START + MAX_TIMER_DELAY_MS);
    expect(runtime.config.intervalMinutes).toBe(1);
    expect(f.deliver).not.toHaveBeenCalled();
    expect(timers.requestedDelays[1]).toBe(expiresAt - Date.now());

    await timers.fireNext();
    expect(Date.now()).toBe(expiresAt);
    expect(runtime.config.intervalMinutes).toBeNull();
    await vi.waitFor(() => {
      expect(f.deliver).toHaveBeenCalledOnce();
      expect(runtime.onBeat).toHaveBeenCalledOnce();
    });
  });
});
