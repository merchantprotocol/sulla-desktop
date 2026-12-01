// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.


import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ChatHeartbeatDeliver } from '@pkg/agent/services/ChatHeartbeatScheduler';
import { ChatHeartbeatAuthority } from '@pkg/agent/services/ChatHeartbeatAuthority';
import { SetChatHeartbeatWorker } from '@pkg/agent/tools/chat/set_heartbeat';
import { chatToolManifests } from '@pkg/agent/tools/chat/manifests';
import { ToolRegistry } from '@pkg/agent/tools/registry';
import { toolDecisionPort } from '@pkg/agent/tools/toolDecisionPort';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';

const mocks = vi.hoisted(() => ({ scheduler: vi.fn(), getJob: vi.fn() }));
vi.mock('@pkg/agent/app/Providers/ChatHeartbeatServiceProvider', () => ({
  chatHeartbeatProvider: { scheduler: mocks.scheduler, route: async(_thread: string, channel: string) => ({ channel }) },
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

  beforeEach(() => {
    vi.useFakeTimers();
    deliver.mockClear();
    mocks.getJob.mockResolvedValue(job);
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
    expect((await setter.set(10)).responseString).toContain('every 10 minute(s)');
    expect(JSON.parse((await getter.get()).responseString)).toMatchObject({ actor: 'agent', intervalMinutes: 10 });
    await authority.configure('chat', { intervalMinutes: null, setBy: 'human' }, async() => ({ channel: 'sulla-desktop' }));
    await vi.advanceTimersByTimeAsync(11 * 60_000);
    expect(deliver).not.toHaveBeenCalled();
    expect(JSON.parse((await getter.get()).responseString)).toMatchObject({ enabled: false, actor: 'human' });
    await setter.set(10);
    expect(JSON.parse((await getter.get()).responseString)).toMatchObject({ enabled: true, actor: 'agent', changedAt: Date.now() });
  });

  it('verifies exact job thread and task index for both tools and preserves the job minimum', async() => {
    // risk: a caller reaches a sibling thread or schedules delegated wakes too frequently.
    const setter = new Setter();
    const getter = new Setter();
    for (const tool of [setter, getter]) {
      tool.setState({ metadata: { threadId: 'task-thread', delegatedJobId: 'unrelated-child' } } as any);
      tool.executionContext = { job_id: 'job', task_index: 1, thread_id: 'task-thread' } as any;
    }
    expect((await setter.set(1)).successBoolean).toBe(false);
    expect((await getter.get()).successBoolean).toBe(false);
    for (const tool of [setter, getter]) tool.executionContext = { job_id: 'job', task_index: 0, thread_id: 'task-thread' } as any;
    expect((await setter.set(1)).successBoolean).toBe(true);
    expect(JSON.parse((await getter.get()).responseString)).toMatchObject({ intervalMinutes: 5 });
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(deliver).toHaveBeenCalledWith('job-channel', 'task-thread', expect.any(String), 5,
      { jobId: 'job', taskIndex: 0 }, expect.objectContaining({ actor: 'agent' }));
    mocks.getJob.mockResolvedValueOnce({ ...job, status: 'completed' });
    expect((await getter.get()).successBoolean).toBe(false);
  });
});
