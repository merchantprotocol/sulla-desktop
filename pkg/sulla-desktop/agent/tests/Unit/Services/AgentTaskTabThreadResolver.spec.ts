// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AgentTaskTabThreadResolver } from '../../../services/AgentTaskTabThreadResolver';
import type { AgentJob } from '../../../tools/agents/jobRegistry';

const job: AgentJob = {
  jobId: 'job-1', status: 'completed', createdAt: 1, finishedAt: 2, taskCount: 1, results: [],
  parentThreadId: 'parent-thread',
  tasks: [{ agentId: 'worker', label: 'Worker', prompt: 'brief', status: 'completed', threadId: 'worker-thread' }],
} as AgentJob;

describe('AgentTaskTabThreadResolver', () => {
  it('resolves task threads by their durable job identity regardless of parent liveness', async() => {
    // risk: a closed parent conversation must not block an authorized history open.
    const getConversation = vi.fn();
    const resolver = new AgentTaskTabThreadResolver({
      findJobForThread: async() => job,
      getConversation,
    });

    await expect(resolver.resolve('worker-thread')).resolves.toEqual({
      jobId: 'job-1', taskIndex: 0, parentThreadId: 'parent-thread',
    });
    expect(getConversation).not.toHaveBeenCalled();
  });

  it('resolves retained graph history after the operational job row is pruned', async() => {
    // risk: a 7-day job retention policy must not orphan older agent transcripts.
    const resolver = new AgentTaskTabThreadResolver({
      findJobForThread: async() => undefined,
      getConversation: async() => ({ id: 'old-thread', thread_id: 'old-thread', type: 'graph', agent_id: 'codex-worker', title: 'Old run' }),
    });

    await expect(resolver.resolve('old-thread')).resolves.toEqual({
      threadId: 'old-thread', agentId: 'codex-worker', title: 'Old run',
    });
  });

  it('does not route ordinary chats or mismatched graph rows into read-only agent tabs', async() => {
    // risk: normal History entries must continue through the standard rehydration path.
    const resolver = new AgentTaskTabThreadResolver({
      findJobForThread: async() => undefined,
      getConversation: async threadId => threadId === 'chat'
        ? { id: 'chat', thread_id: 'chat', type: 'chat', agent_id: 'assistant' }
        : { id: 'other', thread_id: 'other', type: 'graph', agent_id: 'worker' },
    });

    await expect(resolver.resolve('chat')).resolves.toBeNull();
    await expect(resolver.resolve('requested-thread')).resolves.toBeNull();
    await expect(resolver.resolve('  ')).resolves.toBeNull();
  });
});
