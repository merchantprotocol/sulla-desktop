// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type { DelegatedDecisionMailState } from '../../../database/models/AgentJobMessagingModel';
import {
  DelegatedDecisionWakeAdapter, type DelegatedDecisionWakeRequest,
} from '../../../services/DelegatedDecisionWakeAdapter';
import type { HiddenWorkerResumeResult } from '../../../services/HiddenAgentWakeRecovery';
import type { AgentJob } from '../../../tools/agents/jobRegistry';

const original = { jobId: 'team-job', taskIndex: 1, threadId: 'asker-thread', generation: 2 };
const mailId = 'decision-answer:question-1';

class WakeFixture {
  job: AgentJob = {
    jobId: original.jobId, status: 'running', createdAt: 1, finishedAt: null, taskCount: 2, results: [],
    tasks: [
      { agentId: 'worker', label: 'Sibling', prompt: 'Sibling work', status: 'running', threadId: 'sibling-thread' },
      { agentId: 'worker', label: 'Asker', prompt: 'Original work', status: 'parked', threadId: original.threadId, generation: 2 },
    ],
  };

  state: DelegatedDecisionMailState | 'missing' = 'pending';
  admitted: DelegatedDecisionWakeRequest[] = [];
  failDiscovery = false;
  failRead = false;
  beforeAdmission: () => void = () => undefined;

  readonly adapter = new DelegatedDecisionWakeAdapter({
    decisionMessageState: async(id, custody) => {
      if (this.failRead) throw new Error('storage disconnected');
      return id !== mailId ? 'missing' : this.isOriginal(custody) ? this.state : 'unavailable';
    },
    pendingDecisionMessageIds: async(custody) => {
      if (this.failDiscovery) throw new Error('storage disconnected');
      return this.isOriginal(custody) && this.state === 'pending' ? [mailId] : [];
    },
  }, async(id) => id === this.job.jobId ? this.job : undefined, async(request): Promise<HiddenWorkerResumeResult> => {
    this.beforeAdmission();
    if (!await request.canDispatch()) return 'deferred';
    this.admitted.push(request);
    return 'accepted';
  });

  private isOriginal(custody: typeof original): boolean {
    return custody.jobId === original.jobId && custody.taskIndex === original.taskIndex
      && custody.threadId === original.threadId && custody.generation === original.generation;
  }
}

describe('DelegatedDecisionWakeAdapter', () => {
  it('coalesces startup and duplicate post-commit signals for the exact parked task in a mixed job', async() => {
    // risk: duplicate turns or a sibling receiving a private answer.
    const fixture = new WakeFixture();
    const wake = fixture.adapter.wake(mailId, original);
    expect(fixture.adapter.wake(mailId, original)).toBe(wake);
    expect(await Promise.all([wake, fixture.adapter.replay(original)])).toEqual(['accepted', ['accepted']]);
    expect(fixture.admitted).toEqual([{
      mailId, custody: original, taskStatus: 'parked', visibility: 'hidden', canDispatch: expect.any(Function),
    }]);
    expect(fixture.state).toBe('pending');
  });

  it('defers queued tasks, then routes the same mail to the running tab receiver', async() => {
    // risk: waking before the original launch establishes the correct receiver.
    const fixture = new WakeFixture();
    fixture.job.tasks[1].status = 'queued';
    expect(await fixture.adapter.wake(mailId, original)).toBe('deferred');
    expect(fixture.admitted).toEqual([]);
    fixture.job.tasks[1].status = 'running';
    fixture.job.tasks[1].visibility = 'tab';
    expect(await fixture.adapter.replay(original)).toEqual(['accepted']);
    expect(fixture.admitted[0]).toMatchObject({ mailId, custody: original, taskStatus: 'running', visibility: 'tab' });
  });

  it.each(['claimed', 'consumed', 'unavailable', 'missing'] as const)('does not wake %s mail', async(state) => {
    // risk: submitting an answer twice or admitting a wake without mail.
    const fixture = new WakeFixture();
    fixture.state = state;
    expect(await fixture.adapter.wake(mailId, original)).toBe('stale');
    expect(await fixture.adapter.replay(original)).toEqual([]);
    expect(fixture.admitted).toEqual([]);
  });

  it.each(['job', 'returned', 'task'] as const)('rejects a terminal %s even if discovery saw pending mail', async(kind) => {
    // risk: a stale pending read reopens settled work.
    const fixture = new WakeFixture();
    if (kind === 'job') fixture.job.status = 'stopped';
    else if (kind === 'returned') fixture.job.tasks[1].returnedAt = 10;
    else fixture.job.tasks[1].status = 'completed';
    expect(await fixture.adapter.wake(mailId, original)).toBe('stale');
    expect(fixture.admitted).toEqual([]);
  });

  it('does not admit a wake when the same slot and thread are reopened during dispatch readiness', async() => {
    // risk: the replacement generation receives a predecessor's answer.
    const fixture = new WakeFixture();
    fixture.beforeAdmission = () => { fixture.job.tasks[1].generation = 3 };
    expect(await fixture.adapter.wake(mailId, original)).toBe('deferred');
    expect(await fixture.adapter.wake(mailId, original)).toBe('stale');
    expect(await fixture.adapter.replay({ ...original, generation: 3 })).toEqual([]);
    expect(fixture.admitted).toEqual([]);
  });

  it('does not admit a wake after another intake claims the mail during readiness', async() => {
    // risk: a stale wake starts another turn while an existing one owns the answer.
    const fixture = new WakeFixture();
    fixture.beforeAdmission = () => { fixture.state = 'claimed' };
    expect(await fixture.adapter.wake(mailId, original)).toBe('deferred');
    expect(fixture.admitted).toEqual([]);
  });

  it('retries transient discovery and wake failures using the same stable identity', async() => {
    // risk: an answer committed before a transient failure is stranded.
    const fixture = new WakeFixture();
    fixture.failDiscovery = true;
    await expect(fixture.adapter.replay(original)).rejects.toThrow('storage disconnected');
    fixture.failDiscovery = false;
    fixture.failRead = true;
    expect(await fixture.adapter.wake(mailId, original)).toBe('deferred');
    fixture.failRead = false;
    fixture.beforeAdmission = () => { throw new Error('receiver not ready') };
    expect(await fixture.adapter.replay(original)).toEqual(['deferred']);
    fixture.beforeAdmission = () => undefined;
    expect(await fixture.adapter.replay(original)).toEqual(['accepted']);
    expect(fixture.admitted.map(wake => wake.mailId)).toEqual([mailId]);
  });
});
