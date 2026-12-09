// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, describe, expect, it, vi } from 'vitest';

const sources = vi.hoisted(() => ({ savedState: undefined as any, job: undefined as any }));

vi.mock('electron', () => ({}));
vi.mock('@pkg/agent/nodes/Graph', () => ({
  createAgentGraph: () => ({}),
  createHeartbeatGraph: () => ({}),
  createSubconsciousGraph: () => ({}),
}));
vi.mock('@pkg/agent/nodes/ThreadStateStore', () => ({
  loadThreadState: async() => sources.savedState,
  saveThreadState: async() => undefined,
}));
vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({ SullaSettingsModel: { get: async() => '' } }));
vi.mock('@pkg/agent/services/AgentDefinitionService', () => ({ agentDefinitionService: { findBySlug: async() => null } }));
vi.mock('@pkg/agent/app/Providers/AgentJobServiceProvider', () => ({
  agentJobProvider: { jobs: { findByTaskThread: async(threadId: string) => {
    const job = sources.job;
    return job?.tasks.some((task: any) => task.threadId === threadId) ? job : undefined;
  } } },
}));
vi.mock('@pkg/utils/logging', () => ({
  default: { background: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), log: vi.fn() } },
}));

import { GraphRegistry } from '@pkg/agent/services/GraphRegistry';
import { WorkerPromptBuilder } from '@pkg/agent/tools/agents/workerMessaging';

describe('GraphRegistry thread job ownership', () => {
  afterEach(() => {
    sources.savedState = undefined;
    sources.job = undefined;
    GraphRegistry.clearAll();
  });

  it('does not label a parent from stale delegatedJobId or a task that owns a different thread', async() => {
    // risk: stale child metadata turns a parent chat into a child-job identity in live thread discovery.
    sources.savedState = {
      messages: [],
      metadata: {
        threadId: 'parent-thread', wsChannel: 'account-manager', agentId: 'account-manager',
        delegatedJobId: 'child-job', jobId: 'child-job',
        modelDecisionTask: { jobId: 'child-job', taskIndex: 0, threadId: 'child-thread' },
      },
    };

    await GraphRegistry.getOrCreateAgentGraph('account-manager', 'parent-thread');

    expect(GraphRegistry.findThreadsByChannel('account-manager')).toEqual([{
      channel: 'account-manager', threadId: 'parent-thread', label: 'account-manager', jobId: undefined,
    }]);
  });

  it('restores durable parent identity after an owner-mismatch rebuild for a running task', async() => {
    // risk: a restarted manager task can lose its parent and emit an unusable Manager identity.
    sources.savedState = {
      messages: [{ role: 'user', content: 'previous context' }],
      metadata: { threadId: 'worker-thread', wsChannel: 'former-owner', agentId: 'former-owner', supportSessionId: 'support-session' },
    };
    sources.job = {
      jobId: 'durable-job', status: 'running', parentAgentId: 'real-parent-agent', parentThreadId: 'real-parent-thread',
      tasks: [{ threadId: 'worker-thread', status: 'running' }],
    };

    const { state } = await GraphRegistry.getOrCreate('replacement-owner', 'worker-thread');
    const prompt = new WorkerPromptBuilder().build(state.metadata as any);
    expect(state.metadata).toMatchObject({ isSubAgent: true, delegatedJobId: 'durable-job', delegatedTaskIndex: 0, managerAgentId: 'real-parent-agent', managerThreadId: 'real-parent-thread' });
    expect(prompt).toContain('Manager: real-parent-agent (thread real-parent-thread, job durable-job)');
    expect(state.messages).toEqual(sources.savedState.messages);
  });

  it('keeps the task identity when its modelDecisionTask names this exact thread', async() => {
    sources.savedState = {
      messages: [],
      metadata: {
        threadId: 'worker-thread', wsChannel: 'worker', agentId: 'worker', delegatedJobId: 'own-job',
        modelDecisionTask: { jobId: 'own-job', taskIndex: 1, threadId: 'worker-thread' },
      },
    };

    await GraphRegistry.getOrCreateAgentGraph('worker', 'worker-thread');

    expect(GraphRegistry.findThreadsByChannel('worker')[0]).toMatchObject({ threadId: 'worker-thread', jobId: 'own-job' });
  });
});
