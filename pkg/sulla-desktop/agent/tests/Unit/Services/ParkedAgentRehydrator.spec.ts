// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { ParkedAgentRehydrator } from '../../../services/ParkedAgentRehydrator';
import { WorkerPromptBuilder } from '../../../tools/agents/workerMessaging';
import type { AgentJob } from '../../../tools/agents/jobRegistry';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {} }));

const parkedJob = (): AgentJob => ({
  jobId: 'manager-job', status: 'parked', createdAt: 1, finishedAt: null,
  taskCount: 1, results: [], parentChannel: 'sulla-desktop', parentThreadId: 'root-parent-thread', parentAgentId: 'real-parent-agent',
  tasks: [{ agentId: 'coding-manager-sol', label: 'manager', prompt: 'own', status: 'parked', threadId: 'manager-thread', depth: 1, provider: 'codex', model: 'gpt-6.1-sol', effort: 'max', workerModelRoute: { version: 1, slug: 'coding-manager-sol', agentId: 'old-id', revision: 1, selected: 0, candidates: [{ provider: 'codex', model: 'gpt-6.2-sol' }] } }],
});

describe('ParkedAgentRehydrator', () => {
  it('allows only an exact suspend-wake claim to rehydrate a fresh running hidden task', async() => {
    // risk: lifecycle — fresh wake recovery must resume its own running task without reopening another generation.
    const running = parkedJob();
    running.status = 'running';
    running.visibility = 'hidden';
    running.tasks[0].status = 'running';
    running.tasks[0].visibility = 'hidden';
    running.tasks[0].generation = 4;
    const service = new ParkedAgentRehydrator(
      { findByTaskThread: async() => running },
      { findBySlug: async() => ({ slug: 'coding-manager-sol', enabled: true, status: 'production' }) },
      vi.fn(), vi.fn(),
    );

    expect(await service.resolve('manager-thread')).toBeNull();
    expect(await service.resolve('manager-thread', false, { jobId: 'manager-job', taskIndex: 0, generation: 4, threadId: 'manager-thread' }))
      .toMatchObject({ job: { jobId: 'manager-job' }, taskIndex: 0 });
    expect(await service.resolve('manager-thread', false, { jobId: 'manager-job', taskIndex: 0, generation: 3, threadId: 'manager-thread' })).toBeNull();
    expect(await service.resolve('manager-thread', false, { jobId: 'manager-job', taskIndex: 1, generation: 4, threadId: 'manager-thread' })).toBeNull();
  });

  it('preserves restart-claim and decision delivery eligibility for running tasks', async() => {
    // risk: recovery — adding a suspend-only claim must not block existing claimed restart or decision wakes.
    const running = parkedJob();
    running.status = 'running';
    running.tasks[0].status = 'running';
    const service = new ParkedAgentRehydrator(
      { findByTaskThread: async() => running },
      { findBySlug: async() => ({ slug: 'coding-manager-sol', enabled: true, status: 'production' }) },
      vi.fn(), vi.fn(),
    );

    expect(await service.resolve('manager-thread', true)).not.toBeNull();
    running.restartResumeCount = 1;
    expect(await service.resolve('manager-thread')).not.toBeNull();
  });

  it('restores exact agent and delegated job context', async() => {
    // risk: wrong persona/model/thread after graph eviction
    const service = new ParkedAgentRehydrator(
      { findByTaskThread: async() => parkedJob() },
      { findBySlug: async() => ({ slug: 'coding-manager-sol', enabled: true, status: 'production' }) },
      vi.fn(),
      vi.fn(),
    );
    const identity = await service.resolve('manager-thread');
    expect(identity).toMatchObject({ agentId: 'coding-manager-sol', taskIndex: 0, job: { jobId: 'manager-job' } });
    const state = { metadata: {} as Record<string, unknown> };
    service.apply(state, identity!);
    expect(state.metadata).toMatchObject({ agentId: 'coding-manager-sol', isSubAgent: true, delegatedJobId: 'manager-job', delegatedTaskIndex: 0, managerAgentId: 'real-parent-agent', managerThreadId: 'root-parent-thread', subAgentDepth: 1, agent: { provider: 'codex', model: 'gpt-6.1-sol', effort: 'max' } });
    expect(new WorkerPromptBuilder().build(state.metadata)).toContain('Manager: real-parent-agent (thread root-parent-thread, job manager-job)');
    expect(state.metadata).not.toHaveProperty('workerModelRoute');
  });

  it('clears stale parent aliases when the durable row has no parent thread or agent id', async() => {
    // risk: a restarted worker could message an obsolete manager after its durable parent identity was removed.
    const job = parkedJob();
    delete job.parentAgentId;
    delete job.parentThreadId;
    const service = new ParkedAgentRehydrator(
      { findByTaskThread: async() => job },
      { findBySlug: async() => ({ slug: 'coding-manager-sol', enabled: true, status: 'production' }) },
      vi.fn(), vi.fn(),
    );
    const identity = await service.resolve('manager-thread');
    const state = { metadata: { managerAgentId: 'stale-manager', managerThreadId: 'stale-thread', parentAgentId: 'stale-parent', parentThreadId: 'stale-parent-thread' } as Record<string, unknown> };
    service.apply(state, identity!);
    expect(state.metadata).toMatchObject({ managerAgentId: 'sulla-desktop' });
    expect(state.metadata).not.toHaveProperty('managerThreadId');
    expect(state.metadata).not.toHaveProperty('parentAgentId');
    expect(state.metadata).not.toHaveProperty('parentThreadId');
  });

  it('recognizes terminal delegated threads so late children cannot resurrect them', async() => {
    // risk: a stopped parent is restarted by a late child completion
    const stopped = parkedJob();
    stopped.status = 'stopped';
    const service = new ParkedAgentRehydrator(
      { findByTaskThread: async() => stopped },
      { findBySlug: async() => ({}) },
      vi.fn(),
      vi.fn(),
    );
    expect(await service.isTerminalDelegatedThread('manager-thread')).toBe(true);
    expect(await service.resolve('manager-thread')).toBeNull();
  });

  it('treats a lost task as terminal so completion routing cannot rehydrate or dispatch it', async() => {
    // risk: restart recovery exhausts a delegated task, but a late completion
    // falls through the routing gate and resurrects that lost thread.
    const lost = parkedJob();
    lost.status = 'running';
    lost.tasks[0].status = 'lost';
    const definitions = { findBySlug: vi.fn(async() => ({ slug: 'coding-manager-sol', enabled: true, status: 'production' })) };
    const service = new ParkedAgentRehydrator(
      { findByTaskThread: async() => lost },
      definitions,
      vi.fn(),
      vi.fn(),
    );

    expect(await service.isTerminalDelegatedThread('manager-thread')).toBe(true);
    expect(await service.resolve('manager-thread')).toBeNull();
    expect(definitions.findBySlug).not.toHaveBeenCalled();
  });

  it('fails visibly instead of falling back when the definition is missing', async() => {
    // risk: a parked manager wakes as default Sulla with the wrong prompt/model
    const fail = vi.fn().mockResolvedValue({ recorded: true, jobTerminal: true });
    const service = new ParkedAgentRehydrator(
      { findByTaskThread: async() => parkedJob() },
      { findBySlug: async() => null },
      fail,
      vi.fn(),
    );
    await expect(service.resolve('manager-thread')).rejects.toThrow('Agent "coding-manager-sol" was removed or disabled');
    expect(fail).toHaveBeenCalledWith('manager-job', expect.stringContaining('coding-manager-sol'), 0);
  });

  it.each([
    { enabled: false, status: 'production' },
    { enabled: true, status: 'archive' },
  ])('fails a parked job when its definition is disabled or archived: %o', async definition => {
    // risk: a removed agent wakes as another/default persona
    const fail = vi.fn().mockResolvedValue({ recorded: true, jobTerminal: true }); const notify = vi.fn();
    const service = new ParkedAgentRehydrator(
      { findByTaskThread: async() => parkedJob() },
      { findBySlug: async() => ({ slug: 'coding-manager-sol', ...definition }) },
      fail, notify,
    );
    await expect(service.resolve('manager-thread')).rejects.toThrow('Agent "coding-manager-sol" was removed or disabled');
    expect(fail).toHaveBeenCalledWith('manager-job', expect.stringContaining('coding-manager-sol'), 0);
    expect(notify).toHaveBeenCalledWith(expect.objectContaining({ jobId: 'manager-job' }), expect.stringContaining('coding-manager-sol'), undefined);
  });
});
