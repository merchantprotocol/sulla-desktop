// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatHeartbeatRoute } from '@pkg/agent/services/ChatHeartbeatAuthority';
import type { ChatHeartbeatDeliver } from '@pkg/agent/services/ChatHeartbeatScheduler';
import { ChatHeartbeatAuthority } from '@pkg/agent/services/ChatHeartbeatAuthority';
import { SetChatHeartbeatWorker } from '@pkg/agent/tools/chat/set_heartbeat';
import { chatToolManifests } from '@pkg/agent/tools/chat/manifests';
import { ToolRegistry } from '@pkg/agent/tools/registry';
import { toolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';

const mocks = vi.hoisted(() => ({ scheduler: vi.fn(), route: vi.fn(), getJob: vi.fn() }));
vi.mock('@pkg/agent/app/Providers/ChatHeartbeatServiceProvider', () => ({
  chatHeartbeatProvider: { scheduler: mocks.scheduler, route: mocks.route },
}));
vi.mock('@pkg/agent/tools/agents/jobRegistry', () => ({ getJob: mocks.getJob }));

class Setter extends SetChatHeartbeatWorker {
  set(intervalMinutes: number) { return this._validatedCall({ intervalMinutes }) }
  get() { return this._validatedCall({}) }
}

describe('scoped heartbeat tools', () => {
  let authority: ChatHeartbeatAuthority;
  const deliver = vi.fn<ChatHeartbeatDeliver>(async() => true);
  const job = {
    jobId: 'job', status: 'parked', parentChannel: 'job-channel',
    tasks: [{ threadId: 'task-thread', agentId: 'worker', status: 'parked' }],
  };
  const routes = new Map<string, ChatHeartbeatRoute>();

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.route.mockClear();
    deliver.mockClear();
    mocks.getJob.mockResolvedValue(job);
    routes.clear();
    mocks.route.mockImplementation(async(threadId: string, channel: string) => routes.get(threadId) ?? { channel });
    authority = new ChatHeartbeatAuthority(new MemoryChatHeartbeatStore(), {
      now: Date.now, isBusy: () => false, deliver, legacy: async() => [],
      pendingWait: async() => false, setActive: () => undefined,
    });
    mocks.scheduler.mockReturnValue(authority);
  });
  afterEach(() => { vi.clearAllTimers(); vi.useRealTimers() });

  it('accepts an omitted interval through the installed manifest and never treats it as explicit zero', async() => {
    // risk: an optional status probe disables a running heartbeat or changes its next wake.
    const approval = vi.spyOn(toolDecisionPort.resolve(), 'requiresApproval').mockResolvedValue(false);
    try {
      const registry = new ToolRegistry();
      registry.registerManifests(chatToolManifests.filter(manifest => manifest.name === 'set_heartbeat'));
      const llmTool = await registry.convertToolToLLM('set_heartbeat');
      expect(llmTool.function.parameters.required ?? []).not.toContain('intervalMinutes');
      const worker: SetChatHeartbeatWorker = await registry.createTool('set_heartbeat');
      worker.setState({ metadata: { threadId: 'installed-tool-chat', wsChannel: 'sulla-desktop' } } as any);
      expect((await worker.call({ intervalMinutes: 10 })).success).toBe(true);
      const before = await authority.read('installed-tool-chat');

      // risk: BaseTool turns an empty string or false into 0 and accidentally switches the schedule off.
      for (const rawInterval of ['', false, '0', {}]) {
        expect((await worker.call({ intervalMinutes: rawInterval })).success).toBe(false);
        expect(await authority.read('installed-tool-chat')).toEqual(before);
      }
      expect((await worker.call({ input: { intervalMinutes: '' } })).success).toBe(false);
      expect((await worker.call(JSON.stringify({ intervalMinutes: '' }))).success).toBe(false);
      expect(await authority.read('installed-tool-chat')).toEqual(before);

      const status = await worker.call({});
      expect(status.success).toBe(true);
      expect(JSON.parse(String(status.result))).toMatchObject({ enabled: true, nextAt: before.nextAt, actor: 'agent' });
      expect(await authority.read('installed-tool-chat')).toEqual(before);
      expect((await worker.call({ intervalMinutes: 0 })).success).toBe(true);
      expect(await authority.read('installed-tool-chat')).toMatchObject({ enabled: false, revision: (before.revision ?? 0) + 1, nextAt: null });
    } finally { approval.mockRestore() }
  });

  it('sees human OFF on the same thread and attributes agent re-enable without rounding 10 to 20', async() => {
    // risk: the UI write and an agent tool silently operate separate schedules.
    const setter = new Setter();
    const getter = new Setter();
    for (const tool of [setter, getter]) tool.setState({ metadata: { threadId: 'chat', wsChannel: 'sulla-desktop' } } as any);
    const setResult = await setter.set(10);
    expect(setResult.responseString).toContain('every 10 minute(s)');
    expect(setResult.responseString).toContain('Heartbeat notice:');
    expect(setResult.responseString).toContain('switches itself off at');
    expect(JSON.parse((await getter.get()).responseString)).toMatchObject({ actor: 'agent', intervalMinutes: 10 });
    await authority.configure('chat', { intervalMinutes: null, setBy: 'human' }, async() => ({ channel: 'sulla-desktop' }));
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(deliver).not.toHaveBeenCalled();
    expect(JSON.parse((await getter.get()).responseString)).toMatchObject({ enabled: false, actor: 'human' });
    await setter.set(10);
    expect(JSON.parse((await getter.get()).responseString)).toMatchObject({ enabled: true, actor: 'agent', changedAt: Date.now() });
  });

  it('routes by the authenticated caller thread, not stale task metadata, and preserves the job minimum', async() => {
    // risk: stale delegation markers reject a legitimate caller or route a wake to a sibling task.
    routes.set('task-thread', { channel: 'job-channel', target: { jobId: 'job', taskIndex: 0 } });
    const setter = new Setter();
    const getter = new Setter();
    for (const tool of [setter, getter]) {
      tool.setState({ metadata: {
        threadId: 'task-thread', delegatedJobId: 'stale-child',
        modelDecisionTask: { jobId: 'stale-child', taskIndex: 9, threadId: 'task-thread' },
      } } as any);
      tool.executionContext = { job_id: 'stale-child', task_index: 9, thread_id: 'task-thread' } as any;
    }
    expect((await setter.set(1)).successBoolean).toBe(true);
    expect(JSON.parse((await getter.get()).responseString)).toMatchObject({ intervalMinutes: 5 });
    expect(mocks.route).toHaveBeenCalledWith('task-thread', 'sulla-desktop');
    expect(mocks.getJob).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(deliver).toHaveBeenCalledWith('job-channel', 'task-thread', expect.any(String), 5,
      { jobId: 'job', taskIndex: 0 }, expect.objectContaining({ actor: 'agent' }));
  });

  it('keeps top-level, delegated and resumed schedules independent and only wakes each caller thread', async() => {
    // risk: one caller's heartbeat leaks into a parent/sibling chat, or shared delegated jobs cross-route.
    routes.set('top-thread', { channel: 'top-channel' });
    routes.set('delegated-thread', { channel: 'job-channel', target: { jobId: 'job', taskIndex: 0 } });
    routes.set('resumed-thread', { channel: 'job-channel', target: { jobId: 'job', taskIndex: 1 } });
    mocks.getJob.mockResolvedValue(undefined);

    const callers = [
      {
        threadId: 'top-thread', interval: 6, executionContext: undefined,
        metadata: { threadId: 'top-thread', wsChannel: 'top-channel', isSubAgent: false,
          modelDecisionTask: { jobId: 'stale-parent', taskIndex: 0, threadId: 'top-thread' } },
      },
      {
        threadId: 'delegated-thread', interval: 8,
        metadata: { wsChannel: 'codex-sol-worker',
          modelDecisionTask: { jobId: 'stale-parent', taskIndex: 1, threadId: 'delegated-thread' } },
        executionContext: { thread_id: 'delegated-thread', job_id: 'stale-child', task_index: 8 },
      },
      {
        threadId: 'resumed-thread', interval: 10,
        executionContext: undefined,
        metadata: { threadId: 'resumed-thread', wsChannel: 'codex-sol-worker', delegatedJobId: 'old-job',
          modelDecisionTask: { jobId: 'old-job', taskIndex: 7, threadId: 'resumed-thread' } },
      },
    ];

    const controls = callers.map((caller) => {
      const setter = new Setter();
      const getter = new Setter();
      for (const tool of [setter, getter]) {
        tool.setState({ metadata: caller.metadata } as any);
        if (caller.executionContext) tool.executionContext = caller.executionContext as any;
      }
      return { ...caller, setter, getter };
    });

    for (const caller of controls) {
      expect(JSON.parse((await caller.getter.get()).responseString)).toMatchObject({ enabled: false });
      expect((await caller.setter.set(12)).successBoolean).toBe(true);
      expect(JSON.parse((await caller.getter.get()).responseString)).toMatchObject({ enabled: true, intervalMinutes: 12 });
      expect((await caller.setter.set(15)).successBoolean).toBe(true);
      expect(JSON.parse((await caller.getter.get()).responseString)).toMatchObject({ enabled: true, intervalMinutes: 15 });
      expect((await caller.setter.set(0)).successBoolean).toBe(true);
      expect(JSON.parse((await caller.getter.get()).responseString)).toMatchObject({ enabled: false, intervalMinutes: null });
    }

    for (const caller of controls) expect((await caller.setter.set(caller.interval)).successBoolean).toBe(true);
    await vi.advanceTimersByTimeAsync(6 * 60_000);
    expect(deliver).toHaveBeenCalledTimes(1);
    expect(deliver.mock.calls[0]?.slice(0, 2)).toEqual(['top-channel', 'top-thread']);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(deliver.mock.calls[1]?.slice(0, 5)).toEqual(['job-channel', 'delegated-thread', expect.any(String), 8,
      { jobId: 'job', taskIndex: 0 }]);
    await vi.advanceTimersByTimeAsync(2 * 60_000);
    expect(deliver).toHaveBeenCalledTimes(3);
    expect(deliver.mock.calls[2]?.slice(0, 5)).toEqual(['job-channel', 'resumed-thread', expect.any(String), 10,
      { jobId: 'job', taskIndex: 1 }]);

    for (const caller of controls) expect((await caller.setter.set(0)).successBoolean).toBe(true);
  });

  it('rejects invalid intervals without changing the caller schedule', async() => {
    // risk: malformed input silently replaces a valid heartbeat or disables it unexpectedly.
    const setter = new Setter();
    setter.setState({ metadata: { threadId: 'invalid-interval-thread', wsChannel: 'sulla-desktop' } } as any);
    expect((await setter.set(8)).successBoolean).toBe(true);
    const before = await authority.read('invalid-interval-thread');

    for (const interval of [-1, Number.POSITIVE_INFINITY, Number.NaN]) {
      expect((await setter.set(interval)).successBoolean).toBe(false);
      expect(await authority.read('invalid-interval-thread')).toEqual(before);
    }
  });

  it('refuses a state thread that conflicts with the authenticated execution thread', async() => {
    // risk: stale caller state can cross-write or cross-read another conversation's heartbeat.
    const setter = new Setter();
    setter.setState({ metadata: { threadId: 'other-chat', wsChannel: 'sulla-desktop' } } as any);
    setter.executionContext = { thread_id: 'authenticated-chat' } as any;

    expect((await setter.set(5)).successBoolean).toBe(false);
    expect(mocks.route).not.toHaveBeenCalled();
    expect(await authority.read('other-chat')).toMatchObject({ enabled: false, revision: 0 });
    expect(await authority.read('authenticated-chat')).toMatchObject({ enabled: false, revision: 0 });
  });
});
