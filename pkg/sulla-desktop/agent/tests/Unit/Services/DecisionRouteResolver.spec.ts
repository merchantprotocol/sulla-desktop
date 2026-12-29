// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { DecisionRouteResolver } from '../../../services/DecisionRouteResolver';
import type { AgentJobTaskTarget } from '../../../database/models/AgentJobMessagingModel';

class TaskMap {
  constructor(private readonly tasks: Map<string, AgentJobTaskTarget>) {}
  taskForThread(threadId: string): Promise<AgentJobTaskTarget | null> { return Promise.resolve(this.tasks.get(threadId) ?? null) }
}

describe('DecisionRouteResolver', () => {
  it('snapshots the direct parent and every ancestor in order, ending at the human chat', async() => {
    // risk: identity — any answerer must be matched to the asker's persisted parent chain.
    const resolver = new DecisionRouteResolver(new TaskMap(new Map([
      ['child-thread', { jobId: 'child-job', taskIndex: 0, jobStatus: 'running', taskStatus: 'running', parentThreadId: 'manager-thread', parentChannel: 'manager-channel' }],
      ['manager-thread', { jobId: 'manager-job', taskIndex: 1, jobStatus: 'parked', taskStatus: 'parked', agentId: 'coding-manager', parentThreadId: 'root-chat', parentChannel: 'root-channel', parentJobId: null }],
    ])));

    await expect(resolver.resolve('child-thread', 'child-channel')).resolves.toEqual([
      { threadId: 'manager-thread', channel: 'manager-channel', agentId: 'coding-manager', jobId: 'manager-job', taskIndex: 1, kind: 'agent' },
      { threadId: 'root-chat', channel: 'root-channel', agentId: 'root-channel', kind: 'agent' },
      { threadId: 'root-chat', channel: 'root-channel', agentId: 'human', kind: 'human' },
    ]);
    await expect(resolver.resolve('root-chat', 'root-channel')).resolves.toEqual([
      { threadId: 'root-chat', channel: 'root-channel', agentId: 'human', kind: 'human' },
    ]);
  });

  it('retains finished or synchronously blocked ancestors in the answer identity chain', async() => {
    // risk: authorization — liveness and spawn mode must not erase a verified ancestor from answer authority.
    const resolver = new DecisionRouteResolver(new TaskMap(new Map([
      ['child-thread', { jobId: 'child-job', taskIndex: 0, jobStatus: 'running', taskStatus: 'running', spawnMode: 'sync', parentThreadId: 'manager-thread', parentChannel: 'manager-channel' }],
      ['manager-thread', { jobId: 'manager-job', taskIndex: 0, jobStatus: 'completed', taskStatus: 'completed', spawnMode: 'sync', parentThreadId: 'root-chat', parentChannel: 'root-channel', parentJobId: null }],
    ])));
    const chain = await resolver.resolve('child-thread', 'child-channel');

    expect(chain).toEqual([
      expect.objectContaining({ threadId: 'manager-thread', kind: 'agent', spawnMode: 'sync' }),
      expect.objectContaining({ threadId: 'root-chat', kind: 'agent' }),
      expect.objectContaining({ threadId: 'root-chat', kind: 'human' }),
    ]);
  });

  it('does not mistake a pruned parent job for an agent in the root chat', async() => {
    // risk: authorization — a missing parent job must advance to the human, not manufacture an agent holder.
    const resolver = new DecisionRouteResolver(new TaskMap(new Map([
      ['child-thread', { jobId: 'child-job', taskIndex: 0, jobStatus: 'running', taskStatus: 'running', parentThreadId: 'pruned-thread', parentChannel: 'parent-channel', parentJobId: 'pruned-job' }],
    ])));

    await expect(resolver.resolve('child-thread', 'child-channel')).resolves.toEqual([
      { threadId: 'pruned-thread', channel: 'parent-channel', agentId: 'human', kind: 'human' },
    ]);
  });

  it('does not infer a root-chat agent when parentJobId is missing', async() => {
    // risk: authorization — incomplete legacy task data must not manufacture an agent holder.
    const resolver = new DecisionRouteResolver(new TaskMap(new Map([
      ['child-thread', { jobId: 'child-job', taskIndex: 0, jobStatus: 'running', taskStatus: 'running', parentThreadId: 'root-chat', parentChannel: 'root-channel' }],
    ])));

    await expect(resolver.resolve('child-thread', 'child-channel')).resolves.toEqual([
      { threadId: 'root-chat', channel: 'root-channel', agentId: 'human', kind: 'human' },
    ]);
  });

  it('stops a corrupt ancestry cycle at the last distinct ancestor and retains a human fallback', async() => {
    // risk: routing — a corrupt parent loop must not return the decision to the asker or loop indefinitely.
    const resolver = new DecisionRouteResolver(new TaskMap(new Map([
      ['a', { jobId: 'job-a', taskIndex: 0, jobStatus: 'running', taskStatus: 'running', parentThreadId: 'b', parentChannel: 'channel-b' }],
      ['b', { jobId: 'job-b', taskIndex: 0, jobStatus: 'running', taskStatus: 'running', parentThreadId: 'a', parentChannel: 'channel-a' }],
    ])));

    await expect(resolver.resolve('a', 'channel-a')).resolves.toEqual([
      { threadId: 'b', channel: 'channel-b', agentId: 'human', kind: 'human' },
    ]);
  });

  it.each([
    { name: 'visible: true', flag: { visible: true } },
    { name: 'visibility: tab', flag: { visibility: 'tab' } },
    { name: 'promotedToTab: true', flag: { promotedToTab: true } },
  ])('routes a human-facing spin-off tab ($name) through its full parent chain to the human at the root', async({ flag }) => {
    // risk: routing — tab visibility must not cut the originating parent out of answer authority.
    const resolver = new DecisionRouteResolver(new TaskMap(new Map([
      ['promoted-tab', {
        jobId: 'job-tab', taskIndex: 0, jobStatus: 'running', taskStatus: 'running',
        parentThreadId: 'origin-parent', parentChannel: 'sulla-desktop', parentJobId: null, ...flag,
      }],
    ])));

    await expect(resolver.resolve('promoted-tab', 'sulla-desktop')).resolves.toEqual([
      { threadId: 'origin-parent', channel: 'sulla-desktop', agentId: 'sulla-desktop', kind: 'agent' },
      { threadId: 'origin-parent', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
    ]);
  });

  it('walks a hidden sub-agent past its promoted-tab parent to the originating root and human', async() => {
    // risk: routing — a promoted-tab ancestor must not truncate the escalation chain.
    const resolver = new DecisionRouteResolver(new TaskMap(new Map([
      ['hidden-worker', {
        jobId: 'job-worker', taskIndex: 0, jobStatus: 'running', taskStatus: 'running',
        visibility: 'hidden', promotedToTab: false, visible: false,
        parentThreadId: 'promoted-tab', parentChannel: 'sulla-desktop', parentJobId: 'job-tab',
      }],
      ['promoted-tab', {
        jobId: 'job-tab', taskIndex: 0, jobStatus: 'running', taskStatus: 'running',
        agentId: 'delivery-lead', label: 'Delivery lead', promotedToTab: true, visible: true,
        parentThreadId: 'origin-root', parentChannel: 'sulla-desktop', parentJobId: null,
      }],
    ])));

    await expect(resolver.resolve('hidden-worker', 'worker-channel')).resolves.toEqual([
      { threadId: 'promoted-tab', channel: 'sulla-desktop', agentId: 'delivery-lead', label: 'Delivery lead', jobId: 'job-tab', taskIndex: 0, kind: 'agent' },
      { threadId: 'origin-root', channel: 'sulla-desktop', agentId: 'sulla-desktop', kind: 'agent' },
      { threadId: 'origin-root', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
    ]);
  });

  it('keeps normal hidden sub-agents routing to their direct parent agent and root human unchanged', async() => {
    // risk: regression — explicit hidden visibility flags must preserve full parent escalation chain.
    const resolver = new DecisionRouteResolver(new TaskMap(new Map([
      ['hidden-child', {
        jobId: 'job-child', taskIndex: 0, jobStatus: 'running', taskStatus: 'running',
        visibility: 'hidden', promotedToTab: false, visible: false,
        parentThreadId: 'root-chat', parentChannel: 'sulla-desktop', parentJobId: null,
      }],
    ])));

    await expect(resolver.resolve('hidden-child', 'worker-channel')).resolves.toEqual([
      { threadId: 'root-chat', channel: 'sulla-desktop', agentId: 'sulla-desktop', kind: 'agent' },
      { threadId: 'root-chat', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
    ]);
  });
});
