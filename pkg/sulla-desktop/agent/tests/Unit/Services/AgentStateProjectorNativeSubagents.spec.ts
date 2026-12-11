// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';

import { AgentStateProjector } from '../../../app/Services/AgentStateProjector';
import type { AgentStateService } from '../../../app/Services/AgentStateService';
import type { AgentJob } from '../../../tools/agents/jobRegistry';

const activeJob: AgentJob = {
  jobId: 'parent-job', status: 'running', createdAt: 100, finishedAt: null, taskCount: 1, results: [],
  tasks: [{ agentId: 'worker', label: 'Worker', prompt: 'work', status: 'running', threadId: 'worker-thread' }],
};

const entry = (overrides: Record<string, unknown> = {}) => ({
  threadId: 'worker-thread', invocationId: 'call-1', provider: 'claude-code', role: 'Explore', label: 'Inspect source',
  state: 'working', startedAt: 200, endedAt: null, lastActivityAt: 250, turnId: 'turn-1', ...overrides,
});

describe('AgentStateProjector native sub-agents', () => {
  it('projects native rows under their Sulla worker parent and keeps controls disabled', async() => {
    const states = { jobsForProjection: async() => [activeJob], version: 4, isLive: () => true } as unknown as AgentStateService;
    const nativeSubagents = { list: () => [entry()] };
    const projector = new AgentStateProjector(states, { latest: async() => null }, () => 300, {}, undefined, undefined, undefined, undefined, nativeSubagents as any);
    const snapshot = await projector.snapshot();
    const row = snapshot.rows.find(candidate => candidate.jobId.startsWith('native-subagent:'));

    expect(row).toMatchObject({
      parentThreadId: 'worker-thread', rootThreadId: 'worker-thread', parentJobId: 'parent-job', parentTaskIndex: 0,
      depth: 1, threadId: null, canStop: false, canMessage: false, canOpen: false, visibility: 'hidden',
      state: 'working', label: 'Inspect source', agentId: 'Explore',
    });
  });

  it('projects top-level chat rows and excludes terminal entries outside the configured TTL', async() => {
    const states = { jobsForProjection: async() => [], version: 8 } as unknown as AgentStateService;
    const nativeSubagents = { list: () => [
      entry({ threadId: 'chat-thread', invocationId: 'recent', state: 'done', endedAt: 280, lastActivityAt: 280 }),
      entry({ threadId: 'chat-thread', invocationId: 'expired', state: 'failed', endedAt: 100, lastActivityAt: 100 }),
    ] };
    const projector = new AgentStateProjector(states, { latest: async() => null }, () => 300, { terminalTtlMs: 100 }, undefined, undefined, undefined, undefined, nativeSubagents as any);
    const snapshot = await projector.snapshot();

    expect(snapshot.rows).toHaveLength(1);
    expect(snapshot.rows[0]).toMatchObject({ parentThreadId: 'chat-thread', rootThreadId: 'chat-thread' });
  });
});
