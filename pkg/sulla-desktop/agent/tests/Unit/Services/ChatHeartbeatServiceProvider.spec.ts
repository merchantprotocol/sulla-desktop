// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatHeartbeatServiceProvider, chatHeartbeatProvider } from '@pkg/agent/app/Providers/ChatHeartbeatServiceProvider';
import type { AgentJob } from '@pkg/agent/tools/agents/jobRegistry';
import type { ChatHeartbeatJobRecord } from '@pkg/agent/app/Repositories/ChatHeartbeatJobRepository';
import { getChatHeartbeatService } from '@pkg/agent/services/ChatHeartbeatService';
import { CHAT_HEARTBEAT_MAX_DURATION_MS } from '@pkg/shared/chatHeartbeat';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';
import { MemoryHeartbeatStore } from '../../Support/MemoryHeartbeatStore';

vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('@pkg/agent/services/GraphRegistry', () => ({ GraphRegistry: { get: vi.fn() } }));
const mocks = vi.hoisted(() => ({ pending: vi.fn(async() => true), wake: vi.fn(async() => true) }));
vi.mock('@pkg/agent/services/AgentWaitServices', () => ({ agentWaitProvider: { repository: { pending: mocks.pending } } }));
vi.mock('@pkg/agent/services/BackendGraphWebSocketService', () => ({
  getBackendGraphWebSocketService: () => ({ wakeParkedAgent: mocks.wake }),
}));

describe('Desktop heartbeat composition', () => {
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(10_000); mocks.wake.mockClear() });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() });

  it('shares one Desktop authority with the companion getter', () => {
    expect(getChatHeartbeatService()).toBe(chatHeartbeatProvider.scheduler());
  });

  it('imports exact unexpired delegated records once, preserving deadline and task membership', async() => {
    // risk: a divergent record wakes a different task, or a restart extends the safety deadline.
    let changed: ((before: AgentJob, after: AgentJob) => void | Promise<void>) | undefined;
    const record: ChatHeartbeatJobRecord = {
      jobId: 'verified', taskIndex: 0, threadId: 'task-thread', channel: 'sulla-desktop',
      config: { intervalMinutes: 5, message: 'Check work.' }, startedAt: 1_000,
      expiresAt: 1_000 + CHAT_HEARTBEAT_MAX_DURATION_MS, setBy: 'agent',
    };
    const legacy = new MemoryHeartbeatStore([
      record,
      { ...record, jobId: 'wrong', threadId: 'other-thread' },
      { ...record, jobId: 'expired', threadId: 'expired-thread', expiresAt: 5_000 },
    ]);
    const parked = { jobId: 'verified', status: 'parked', tasks: [{ threadId: 'task-thread', agentId: 'worker', status: 'parked' }] };
    const store = new MemoryChatHeartbeatStore();
    const make = () => new ChatHeartbeatServiceProvider({
      jobChanges: { onJobChange: listener => { changed = listener; return () => undefined } },
      jobHeartbeats: legacy, records: store,
      getJob: async() => parked as any,
      hasRunningChildren: async() => false,
    });
    const provider = make();
    await provider.rehydrateJobHeartbeats();
    expect(await provider.scheduler().read('task-thread')).toMatchObject({ enabled: true, expiresAt: record.expiresAt, actor: 'agent' });
    expect(await provider.scheduler().read('other-thread')).toMatchObject({ enabled: false, revision: 0 });
    expect(await provider.scheduler().read('expired-thread')).toMatchObject({ enabled: false, revision: 0 });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mocks.wake).toHaveBeenCalledWith('sulla-desktop', 'task-thread',
      expect.stringContaining('Your agents/wait timer is still pending'), 'worker',
      expect.objectContaining({ delegatedJobId: 'verified', heartbeatActor: 'agent' }), expect.any(Object));
    await changed?.(parked as any, { ...parked, status: 'completed' } as any);
    vi.clearAllTimers();
    expect(await make().scheduler().read('task-thread')).toMatchObject({ enabled: false, actor: 'system' });
  });
});
