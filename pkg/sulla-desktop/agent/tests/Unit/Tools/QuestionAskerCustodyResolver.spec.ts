// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';

import { QuestionAskerCustodyResolver } from '@pkg/agent/tools/meta/QuestionAskerCustodyResolver';
import type { AgentJob, AgentJobTask } from '@pkg/agent/tools/agents/jobRegistry';

const tuple = { jobId: 'original-job', taskIndex: 1, threadId: 'original-thread', generation: 4 };
const tabMetadata = { threadId: tuple.threadId, modelDecisionTask: tuple, delegatedJobId: tuple.jobId, delegatedTaskIndex: tuple.taskIndex };
const hiddenMetadata = { ...tabMetadata, delegatedGeneration: tuple.generation };

class JobRows {
  constructor(private readonly rows: AgentJob[]) {}
  async job(id: string): Promise<AgentJob | undefined> {
    return this.rows.find(row => row.jobId === id);
  }
}

function task(overrides: Partial<AgentJobTask> = {}): AgentJobTask {
  return { agentId: 'agent', label: 'Worker', prompt: '', status: 'running', threadId: tuple.threadId, generation: tuple.generation, ...overrides };
}

function job(ownedTask = task(), overrides: Partial<AgentJob> = {}): AgentJob {
  return {
    jobId: tuple.jobId, status: 'running', createdAt: 1, finishedAt: null, taskCount: 2, results: [],
    // A same-thread sibling is deliberately present: custody belongs to the index in the launch stamp.
    tasks: [task(), ownedTask],
    ...overrides,
  };
}

describe('delegated question custody capture', () => {
  it('captures the exact hidden task as a snapshot, even if the caller stamp changes', async() => {
    // risk: delivering a human answer into a later execution of the same slot
    const stamp = { ...tuple };
    const capture = new QuestionAskerCustodyResolver(new JobRows([job()])).capture({ ...hiddenMetadata, modelDecisionTask: stamp });
    stamp.generation++;
    expect(await capture).toEqual(tuple);
  });

  it('captures a tab stamp even without the hidden runner generation mirror', async() => {
    // risk: losing a tab asker when it has no delegatedGeneration yet
    const tab = job(task({ visibility: 'tab' }), { visibility: 'tab' });
    await expect(new QuestionAskerCustodyResolver(new JobRows([tab])).capture(tabMetadata)).resolves.toEqual(tuple);
  });

  it('accepts the initial runtime stamp for a legacy row with an implicit first generation', async() => {
    const first = { ...tuple, generation: 1 };
    await expect(new QuestionAskerCustodyResolver(new JobRows([job(task({ generation: undefined }))]))
      .capture({ ...tabMetadata, modelDecisionTask: first })).resolves.toEqual(first);
  });

  it('does not bind an unstamped conversation to a matching saved thread', async() => {
    // risk: confusing card placement or thread reuse with ownership
    const resolver = new QuestionAskerCustodyResolver(new JobRows([job()]));
    await expect(resolver.capture({ threadId: tuple.threadId })).resolves.toBeUndefined();
    await expect(resolver.capture({ ...tabMetadata, modelDecisionTask: undefined })).rejects.toThrow('no longer owns');
  });

  it.each([
    ['replacement generation', job(task({ generation: tuple.generation + 1 }))],
    ['wrong indexed thread despite a matching sibling', job(task({ threadId: 'different-thread' }))],
    ['missing slot despite a matching sibling', job(task(), { tasks: [task()] })],
    ['terminal task', job(task({ status: 'completed' }))],
    ['terminal job', job(task(), { status: 'stopped' })],
    ['wrong job despite a matching task', job(task(), { jobId: 'different-job' })],
  ] as const)('rejects %s', async(_label, row) => {
    // risk: redirecting custody rather than failing closed
    await expect(new QuestionAskerCustodyResolver(new JobRows([row])).capture(hiddenMetadata)).rejects.toThrow('no longer owns');
  });

  it('rejects a launch stamp that disagrees with the current graph thread or generation mirror', async() => {
    const resolver = new QuestionAskerCustodyResolver(new JobRows([job()]));
    await expect(resolver.capture({ ...hiddenMetadata, threadId: 'other-thread' })).rejects.toThrow('no longer owns');
    await expect(resolver.capture({ ...hiddenMetadata, delegatedGeneration: tuple.generation + 1 })).rejects.toThrow('no longer owns');
  });
});
