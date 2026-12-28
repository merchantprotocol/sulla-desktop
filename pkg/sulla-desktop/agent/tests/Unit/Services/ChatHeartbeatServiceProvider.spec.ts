// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import { afterAll, afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rmSync } from 'node:fs';
import { chatHeartbeatProviderTestHome } from '../../Support/ChatHeartbeatProviderTestHome';
import { ChatHeartbeatServiceProvider, chatHeartbeatProvider } from '@pkg/agent/app/Providers/ChatHeartbeatServiceProvider';
import type { AgentJob } from '@pkg/agent/tools/agents/jobRegistry';
import type { ChatHeartbeatJobRecord } from '@pkg/agent/app/Repositories/ChatHeartbeatJobRepository';
import { getChatHeartbeatService } from '@pkg/agent/services/ChatHeartbeatService';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';
import { MemoryHeartbeatStore } from '../../Support/MemoryHeartbeatStore';

vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));
const mocks = vi.hoisted(() => ({ pending: vi.fn(async() => true), wake: vi.fn(async() => true), wakeChat: vi.fn(async() => true) }));
vi.mock('@pkg/agent/services/AgentWaitServices', () => ({ agentWaitProvider: { repository: { pending: mocks.pending } } }));
vi.mock('@pkg/agent/services/BackendGraphWebSocketService', () => ({
  BackendGraphWebSocketService: { isThreadExecutionOwned: () => false },
  getBackendGraphWebSocketService: () => ({ wakeParkedAgent: mocks.wake, wakeChatHeartbeat: mocks.wakeChat }),
}));

describe('Desktop heartbeat composition', () => {
  afterAll(() => { rmSync(chatHeartbeatProviderTestHome, { recursive: true, force: true }) });
  beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(10_000); mocks.wake.mockClear(); mocks.wakeChat.mockClear() });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() });

  it('shares one Desktop authority with the companion getter', () => {
    expect(getChatHeartbeatService()).toBe(chatHeartbeatProvider.scheduler());
  });

  it('imports exact delegated records once, bounded to 6 h from restore', async() => {
    // risk: stale linkage wakes another task, or a pre-contract heartbeat restores with no end (Dec 28, 2026 contracts epic).
    vi.setSystemTime(8 * 60 * 60_000);
    let changed: ((before: AgentJob, after: AgentJob) => void | Promise<void>) | undefined;
    const record: ChatHeartbeatJobRecord = {
      jobId: 'verified', taskIndex: 0, threadId: 'task-thread', channel: 'sulla-desktop',
      config: { intervalMinutes: 1, message: 'Check work.' }, startedAt: 1_000,
      expiresAt: 1_000 + 6 * 60 * 60_000, setBy: 'agent',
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
    expect(await provider.scheduler().read('task-thread')).toMatchObject({ enabled: true, intervalMinutes: 1, expiresAt: 14 * 60 * 60_000, actor: 'agent' });
    expect(await provider.scheduler().read('other-thread')).toMatchObject({ enabled: false, revision: 0 });
    expect(await provider.scheduler().read('expired-thread')).toMatchObject({ enabled: false, revision: 0 });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mocks.wake).toHaveBeenCalledWith('sulla-desktop', 'task-thread',
      expect.stringContaining('Your agents/wait timer is still pending'), 'worker',
      expect.objectContaining({ delegatedJobId: 'verified', heartbeatActor: 'agent' }), expect.any(Object));
    await changed?.(parked as any, { ...parked, status: 'completed' } as any);
    vi.clearAllTimers();
    expect(await make().scheduler().read('task-thread')).toMatchObject({ enabled: false, actor: 'system' });
  });

  it('delivers to the authenticated chat thread when no job link applies, and refuses ended job tasks', async() => {
    // risk: stale linkage silently wakes a dead/sibling job task, or arms a heartbeat no job end can stop.
    // Dec 28, 2026 contracts epic: a heartbeat on a job thread whose task ended or can't be verified is refused.
    const callerThreads = ['missing-task-thread', 'lookup-error-thread'];
    const lookups = new Map([
      ['closed-task-thread', { jobId: 'closed-job', taskIndex: 0, jobStatus: 'completed', taskStatus: 'completed' }],
      ['missing-task-thread', null],
      ['unverified-task-thread', { jobId: 'missing-job', taskIndex: 3, jobStatus: 'running', taskStatus: 'parked' }],
    ]);
    const getJob = vi.fn(async() => undefined);
    const provider = new ChatHeartbeatServiceProvider({
      records: new MemoryChatHeartbeatStore(), jobHeartbeats: new MemoryHeartbeatStore(), getJob,
      taskForThread: async(threadId) => {
        if (threadId === 'lookup-error-thread') throw new Error('synthetic lookup failure');
        return lookups.get(threadId) ?? null;
      },
      hasRunningChildren: async() => false,
    });

    const set = (threadId: string) => provider.scheduler().configure(threadId, {
      intervalMinutes: 5, message: `Check ${ threadId }`, setBy: 'agent', contract: { done: 'Checked' },
    }, () => provider.route(threadId, 'authenticated-caller-channel'));
    for (const threadId of ['closed-task-thread', 'unverified-task-thread']) {
      await expect(set(threadId)).rejects.toThrow(/already ended/);
    }
    for (const threadId of callerThreads) expect((await set(threadId)).enabled).toBe(true);

    await vi.advanceTimersByTimeAsync(5 * 60_000);
    await vi.dynamicImportSettled();

    expect(mocks.wakeChat).toHaveBeenCalledTimes(callerThreads.length);
    for (const threadId of callerThreads) {
      expect(mocks.wakeChat).toHaveBeenCalledWith('authenticated-caller-channel', threadId,
        expect.stringContaining(`Check ${ threadId }`), 5, expect.objectContaining({ canDispatch: expect.any(Function) }));
      expect(await provider.scheduler().read(threadId)).toMatchObject({ enabled: true, intervalMinutes: 5 });
    }
    expect(mocks.wake).not.toHaveBeenCalled();
    expect(getJob).toHaveBeenCalledTimes(1);
  });

  it.each(['queued', 'blocked'] as const)('binds a live delegated target in the %s task state', async taskStatus => {
    // risk: an enabled heartbeat falls back to a chat wake when the job task is still nonterminal.
    const job = {
      jobId: 'open-job', status: 'running', parentChannel: 'manager-channel',
      tasks: [{ threadId: 'open-thread', agentId: 'manager', status: taskStatus }],
    } as any;
    const provider = new ChatHeartbeatServiceProvider({
      records: new MemoryChatHeartbeatStore(), jobHeartbeats: new MemoryHeartbeatStore(),
      getJob: async() => job,
      taskForThread: async() => ({ jobId: 'open-job', taskIndex: 0, jobStatus: 'running', taskStatus }),
    });

    await expect(provider.route('open-thread', 'caller-channel')).resolves.toMatchObject({
      channel: 'manager-channel', target: { jobId: 'open-job', taskIndex: 0 },
    });
  });

  it.each(['completed', 'failed', 'stopped'] as const)('turns a delegated heartbeat off when its job becomes %s', async terminalStatus => {
    // risk: a terminal worker keeps an active timer and can be resurrected by later beats.
    let changed: ((before: AgentJob, after: AgentJob) => void | Promise<void>) | undefined;
    const before = { jobId: 'terminal-job', status: 'running', tasks: [{ threadId: 'terminal-thread', agentId: 'worker', status: 'running' }] } as any;
    const after = { ...before, status: terminalStatus, tasks: [{ ...before.tasks[0], status: terminalStatus === 'completed' ? 'completed' : terminalStatus === 'stopped' ? 'stopped' : 'error' }] } as any;
    const provider = new ChatHeartbeatServiceProvider({
      jobChanges: { onJobChange: listener => { changed = listener; return () => undefined } },
      records: new MemoryChatHeartbeatStore(), jobHeartbeats: new MemoryHeartbeatStore(),
      getJob: async() => before,
    });
    await provider.ensureJobLifecycleSubscription();
    await provider.scheduler().configure('terminal-thread', { intervalMinutes: 5, message: 'Check in.' }, async() => ({
      channel: 'manager-channel', target: { jobId: 'terminal-job', taskIndex: 0 },
    }));
    expect(await provider.scheduler().read('terminal-thread')).toMatchObject({ enabled: true, intervalMinutes: 5 });

    await changed?.(before, after);

    expect(await provider.scheduler().read('terminal-thread')).toMatchObject({ enabled: false, intervalMinutes: null });
  });

  it('treats intervalMinutes zero as OFF', async() => {
    // risk: a zero interval leaves a periodic worker timer active or fails to persist the OFF state.
    const provider = new ChatHeartbeatServiceProvider({ records: new MemoryChatHeartbeatStore(), jobHeartbeats: new MemoryHeartbeatStore() });
    await provider.scheduler().configure('zero-thread', { intervalMinutes: 5, message: 'Check in.' }, async() => ({ channel: 'sulla-desktop' }));
    await provider.scheduler().configure('zero-thread', { intervalMinutes: 0, message: 'OFF' }, async() => ({ channel: 'sulla-desktop' }));
    expect(await provider.scheduler().read('zero-thread')).toMatchObject({ enabled: false, intervalMinutes: null, paused: false });
  });
});
