// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatHeartbeatRoute } from '@pkg/agent/services/ChatHeartbeatAuthority';
import type { ChatHeartbeatDeliver } from '@pkg/agent/services/ChatHeartbeatScheduler';
import { ChatHeartbeatAuthority } from '@pkg/agent/services/ChatHeartbeatAuthority';
import { ReadChatHeartbeatWorker } from '@pkg/agent/tools/chat/read_heartbeat';
import { SetChatHeartbeatWorker } from '@pkg/agent/tools/chat/set_heartbeat';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';

const mocks = vi.hoisted(() => ({ scheduler: vi.fn(), route: vi.fn(), getJob: vi.fn() }));
vi.mock('@pkg/agent/app/Providers/ChatHeartbeatServiceProvider', () => ({
  chatHeartbeatProvider: { scheduler: mocks.scheduler, route: mocks.route },
}));
vi.mock('@pkg/agent/tools/agents/jobRegistry', () => ({ getJob: mocks.getJob }));

class Setter extends SetChatHeartbeatWorker {
  set(intervalMinutes: number, message?: string) { return this._validatedCall({ intervalMinutes, ...(message !== undefined ? { message } : {}), ...(intervalMinutes > 0 ? { contract: { done: 'Test work finished', maxMinutes: 1440 } } : {}) }) }
}

class Reader extends ReadChatHeartbeatWorker {
  read() { return this._validatedCall({}) }
}

describe('read_heartbeat', () => {
  let authority: ChatHeartbeatAuthority;
  const deliver = vi.fn<ChatHeartbeatDeliver>(async() => true);
  const routes = new Map<string, ChatHeartbeatRoute>();
  const busyThreads = new Set<string>();

  beforeEach(() => {
    vi.useFakeTimers();
    deliver.mockClear();
    routes.clear();
    busyThreads.clear();
    mocks.getJob.mockResolvedValue(undefined);
    mocks.route.mockImplementation(async(threadId: string, channel: string) => routes.get(threadId) ?? { channel });
    authority = new ChatHeartbeatAuthority(new MemoryChatHeartbeatStore(), {
      now: Date.now, isBusy: threadId => busyThreads.has(threadId), deliver, legacy: async() => [],
      pendingWait: async() => false, setActive: () => undefined,
    });
    mocks.scheduler.mockReturnValue(authority);
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() });

  it('reads each authenticated caller schedule without changing state, deadline, or scheduler configuration', async() => {
    // risk: status polling can reset deadlines, resume a paused task, or leak a sibling thread's state.
    routes.set('delegate-thread', { channel: 'job-channel', target: { jobId: 'current-job', taskIndex: 0 } });
    busyThreads.add('delegate-thread');
    const callers = [
      {
        threadId: 'top-thread', interval: 10, paused: false,
        metadata: { threadId: 'top-thread', wsChannel: 'top-channel', modelDecisionTask: { jobId: 'old', taskIndex: 8, threadId: 'top-thread' } },
        executionContext: undefined,
      },
      {
        // Active execution does not pause the heartbeat clock (see ChatHeartbeatAuthority.spec.ts).
        threadId: 'delegate-thread', interval: 7, paused: false,
        metadata: { wsChannel: 'codex-sol-worker', modelDecisionTask: { jobId: 'old', taskIndex: 8, threadId: 'delegate-thread' } },
        executionContext: { thread_id: 'delegate-thread', job_id: 'old', task_index: 8 },
      },
      {
        threadId: 'resumed-thread', interval: 13, paused: false,
        metadata: { threadId: 'resumed-thread', wsChannel: 'codex-sol-worker', delegatedJobId: 'historical', modelDecisionTask: { jobId: 'historical', taskIndex: 2, threadId: 'resumed-thread' } },
        executionContext: undefined,
      },
    ];

    for (const caller of callers) {
      const setter = new Setter();
      setter.setState({ metadata: caller.metadata } as any);
      if (caller.executionContext) setter.executionContext = caller.executionContext as any;
      expect((await setter.set(caller.interval)).successBoolean).toBe(true);
    }

    const before = new Map(await Promise.all(callers.map(async caller => [caller.threadId, await authority.read(caller.threadId)] as const)));
    const configure = vi.spyOn(authority, 'configure');
    mocks.route.mockClear();

    for (const caller of callers) {
      const reader = new Reader();
      reader.setState({ metadata: caller.metadata } as any);
      if (caller.executionContext) reader.executionContext = caller.executionContext as any;
      const response = await reader.read();
      const status = JSON.parse(response.responseString);

      expect(response.successBoolean).toBe(true);
      expect(status).toMatchObject({
        enabled: true, intervalMinutes: caller.interval, nextAt: before.get(caller.threadId)?.nextAt, paused: caller.paused,
      });
      expect(await authority.read(caller.threadId)).toEqual(before.get(caller.threadId));
    }

    const offReader = new Reader();
    offReader.setState({ metadata: { threadId: 'unconfigured-thread', wsChannel: 'top-channel' } } as any);
    const offBefore = await authority.read('unconfigured-thread');
    const offResponse = await offReader.read();
    expect(JSON.parse(offResponse.responseString)).toMatchObject({ enabled: false, intervalMinutes: null, nextAt: null, paused: false });
    expect(await authority.read('unconfigured-thread')).toEqual(offBefore);

    expect(configure).not.toHaveBeenCalled();
    expect(mocks.route).not.toHaveBeenCalled();
    expect(mocks.getJob).not.toHaveBeenCalled();
  });

  // Story: Callers using chat/read_heartbeat can inspect the active saved message when enabled and receive null when disabled or missing on legacy rows
  // Asked: 2026-12-17 · Source: CHAT-HEARTBEAT-VISIBILITY-BRIEF.md (AC6, BK3)
  // Catches: read_heartbeat omitting the saved message, returning stale text when disabled, or crashing on legacy rows without a message field
  it('reports the active saved message when enabled and null when disabled or absent on legacy records', async() => {
    const setter = new Setter();
    const reader = new Reader();
    for (const tool of [setter, reader]) {
      tool.setState({ metadata: { threadId: 'echo-thread', wsChannel: 'sulla-desktop' } } as any);
    }

    expect((await setter.set(5, 'Verify deploy queue')).successBoolean).toBe(true);
    const enabledStatus = JSON.parse((await reader.read()).responseString);
    expect(enabledStatus).toMatchObject({
      enabled: true,
      intervalMinutes: 5,
      message: 'Verify deploy queue',
    });

    expect((await setter.set(0)).successBoolean).toBe(true);
    const disabledStatus = JSON.parse((await reader.read()).responseString);
    expect(disabledStatus).toMatchObject({
      enabled: false,
      intervalMinutes: null,
      message: null,
    });

    // Legacy row compatibility: missing/undefined message on an enabled status still serializes cleanly as null.
    const legacyReader = new Reader();
    legacyReader.setState({ metadata: { threadId: 'legacy-thread', wsChannel: 'sulla-desktop' } } as any);
    vi.spyOn(authority, 'read').mockResolvedValueOnce({
      threadId: 'legacy-thread',
      enabled: true,
      intervalMinutes: 10,
      nextAt: Date.now() + 600_000,
      pending: false,
      startedAt: Date.now(),
      expiresAt: null,
      message: undefined as any,
    });
    const legacyStatus = JSON.parse((await legacyReader.read()).responseString);
    expect(legacyStatus).toMatchObject({
      enabled: true,
      intervalMinutes: 10,
      message: null,
    });
  });
});
