// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import type { AgentJob } from '../../../tools/agents/jobRegistry';
import { AgentJobDispatchClaims, type AgentJobDispatchState } from '../../../app/Services/AgentJobDispatchClaims';

class MemoryAgentJobDispatchState implements AgentJobDispatchState {
  readonly jobs = new Map<string, AgentJob>();

  async mutateJob(jobId: string, mutate: (current: AgentJob) => AgentJob | undefined): Promise<AgentJob | undefined> {
    const current = this.jobs.get(jobId);
    if (!current) return undefined;
    const next = mutate(structuredClone(current));
    if (!next) return undefined;
    this.jobs.set(jobId, structuredClone(next));
    return next;
  }
}

const queuedJob = (jobId: string): AgentJob => ({
  jobId,
  status: 'running',
  createdAt: 1,
  finishedAt: null,
  taskCount: 1,
  results: [],
  tasks: [{ agentId: 'worker', label: 'queued worker', prompt: 'do the work', status: 'queued', threadId: 'worker-thread' }],
});

describe('AgentJobDispatchClaims', () => {
  it('admits either the fresh spawn or startup recovery path once, never both', async() => {
    // risk: restart/double-start — the same original assignment must not launch in fresh spawn and recovery.
    const state = new MemoryAgentJobDispatchState();
    state.jobs.set('fresh-wins', queuedJob('fresh-wins'));
    state.jobs.set('recovery-wins', queuedJob('recovery-wins'));
    const claims = new AgentJobDispatchClaims(state);

    const [fresh, recovery] = await Promise.all([
      claims.claimQueued('fresh-wins', 0, 'worker-thread'),
      claims.claimRecoverable('fresh-wins', 0, 'worker-thread'),
    ]);
    expect(Boolean(fresh)).toBe(true);
    expect(recovery).toBeUndefined();
    expect(claims.isClaimed('fresh-wins', 0)).toBe(true);
    claims.release('fresh-wins', 0);

    const [recovered, freshAfterRecovery] = await Promise.all([
      claims.claimRecoverable('recovery-wins', 0, 'worker-thread'),
      claims.claimQueued('recovery-wins', 0, 'worker-thread'),
    ]);
    expect(Boolean(recovered)).toBe(true);
    expect(freshAfterRecovery).toBeUndefined();
    expect(claims.isClaimed('recovery-wins', 0)).toBe(true);
  });

  it('lets a new process recover an unstarted running row after its process-local claim disappears', async() => {
    // risk: crash recovery — an app restart must clear only ephemeral ownership and retain the persisted task.
    const state = new MemoryAgentJobDispatchState();
    state.jobs.set('restart', queuedJob('restart'));
    const oldProcess = new AgentJobDispatchClaims(state);
    expect(await oldProcess.claimQueued('restart', 0, 'worker-thread')).toBeDefined();
    oldProcess.release('restart', 0); // Process exit; the new instance starts with an empty claim set.

    const restartedProcess = new AgentJobDispatchClaims(state);
    const recovered = await restartedProcess.claimRecoverable('restart', 0, 'worker-thread');
    expect(recovered?.tasks[0]).toMatchObject({ status: 'running', threadId: 'worker-thread' });
    expect(recovered?.tasks[0].startedAt).toBeUndefined();
    expect(restartedProcess.isClaimed('restart', 0)).toBe(true);
  });
});
