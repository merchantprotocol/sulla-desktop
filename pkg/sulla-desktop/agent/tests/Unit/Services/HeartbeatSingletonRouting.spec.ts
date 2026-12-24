// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { HeartbeatThreadIdentity } from '../../../services/HeartbeatThreadIdentity';
import { AmbiguousAgentInboxTargetError, DurableAgentInboxReceiverResolver } from '../../../services/AgentInboxReceiverResolver';

// Story: Any agent can write <channel:heartbeat> and reach the one Heartbeat, with no "ambiguous" error
// Asked: 2026-12-23 · Source: Jonathon via PO brief (Heartbeat is a singleton, H6)
// Catches: bare heartbeat addressing erroring or splitting when legacy heartbeat_<ts> threads / child-job manager rows exist
describe('bare <channel:heartbeat> routing (H6)', () => {
  const live = (...threadIds: string[]) => () => threadIds.map(threadId => ({ channel: 'heartbeat', threadId, label: 'Heartbeat' }));

  it('routes to the single stable heartbeat thread', async () => {
    const resolver = new DurableAgentInboxReceiverResolver({ activeJobs: async () => [] }, live('heartbeat'));
    await expect(resolver.resolve('heartbeat')).resolves.toMatchObject({ channel: 'heartbeat', threadId: 'heartbeat' });
  });

  it('collapses a legacy heartbeat_<ts> thread and the stable thread into one target', async () => {
    const resolver = new DurableAgentInboxReceiverResolver({ activeJobs: async () => [] }, live('heartbeat_1798066145734', 'heartbeat'));
    await expect(resolver.resolve('heartbeat')).resolves.toMatchObject({ threadId: 'heartbeat' });
  });

  it('does not report ambiguity when several child jobs have different legacy heartbeat parents', async () => {
    const jobs = { activeJobs: async () => [
      { jobId: 'j1', createdAt: 1, status: 'running', parentAgentId: 'heartbeat', parentChannel: 'heartbeat', parentThreadId: 'heartbeat_1798066145734', tasks: [] },
      { jobId: 'j2', createdAt: 2, status: 'parked', parentAgentId: 'heartbeat', parentChannel: 'heartbeat', parentThreadId: 'heartbeat_1798074610587', tasks: [] },
      { jobId: 'j3', createdAt: 3, status: 'running', parentAgentId: 'heartbeat', parentChannel: 'heartbeat', parentThreadId: 'heartbeat', tasks: [] },
    ] } as any;
    const resolver = new DurableAgentInboxReceiverResolver(jobs, live('heartbeat_1798061947341'));
    await expect(resolver.resolve('heartbeat')).resolves.toMatchObject({ channel: 'heartbeat', threadId: 'heartbeat' });
  });

  it('accepts a legacy thread id as an explicit selector and lands on the stable thread', async () => {
    const resolver = new DurableAgentInboxReceiverResolver({ activeJobs: async () => [] }, live('heartbeat'));
    await expect(resolver.resolve('heartbeat', 'heartbeat_1798066145734')).resolves.toMatchObject({ threadId: 'heartbeat' });
  });

  it('still refuses to guess among other multi-instance channels', async () => {
    const jobs = { activeJobs: async () => [
      { jobId: 'a', createdAt: 1, status: 'parked', parentAgentId: 'coding-manager', parentThreadId: 'm-a', tasks: [] },
      { jobId: 'b', createdAt: 2, status: 'parked', parentAgentId: 'coding-manager', parentThreadId: 'm-b', tasks: [] },
    ] } as any;
    const resolver = new DurableAgentInboxReceiverResolver(jobs, () => []);
    await expect(resolver.resolve('coding-manager')).rejects.toBeInstanceOf(AmbiguousAgentInboxTargetError);
  });

  it('does not rewrite non-heartbeat channel threads that merely look like heartbeat ids', async () => {
    const resolver = new DurableAgentInboxReceiverResolver({ activeJobs: async () => [] }, () => [
      { channel: 'sulla-desktop', threadId: 'heartbeat_1', label: 'chat' },
    ]);
    await expect(resolver.resolve('sulla-desktop')).resolves.toMatchObject({ threadId: 'heartbeat_1' });
  });

  // Catches: Heartbeat's own default workers (task agentId 'heartbeat') making a bare <channel:heartbeat> ambiguous or landing on a worker
  it('a bare heartbeat still resolves to the singleton when Heartbeat child tasks with agentId heartbeat are live', async () => {
    const jobs = { activeJobs: async () => [
      { jobId: 'j1', createdAt: 1, status: 'running', parentAgentId: 'heartbeat', parentChannel: 'heartbeat', parentThreadId: 'heartbeat',
        tasks: [
          { threadId: 'child-a', label: 'Worker A', agentId: 'heartbeat', status: 'running' },
          { threadId: 'child-b', label: 'Worker B', agentId: 'heartbeat', status: 'parked' },
        ] },
    ] } as any;
    const resolver = new DurableAgentInboxReceiverResolver(jobs, live('heartbeat'));
    await expect(resolver.resolve('heartbeat')).resolves.toMatchObject({ channel: 'heartbeat', threadId: 'heartbeat' });
  });

  it('a child task stays reachable by explicit #threadId or #jobId', async () => {
    const jobs = { activeJobs: async () => [
      { jobId: 'j1', createdAt: 1, status: 'running', parentAgentId: 'heartbeat', parentChannel: 'heartbeat', parentThreadId: 'heartbeat',
        tasks: [{ threadId: 'child-a', label: 'Worker A', agentId: 'heartbeat', status: 'running' }] },
    ] } as any;
    const resolver = new DurableAgentInboxReceiverResolver(jobs, live('heartbeat'));
    await expect(resolver.resolve('heartbeat', 'child-a')).resolves.toMatchObject({ threadId: 'child-a', jobId: 'j1' });
  });
});

// Story: Only messages addressed to the one Heartbeat are treated as Heartbeat messages (the rule behind all five intercept sites)
// Asked: 2026-12-23 · Source: Jonathon via PO brief (Heartbeat is a singleton)
// Catches: targetsSingleton matching the whole channel again, or failing to recognise a bare, stable or legacy heartbeat_<ts> address
describe('HeartbeatThreadIdentity.targetsSingleton', () => {
  const identity = new HeartbeatThreadIdentity();
  it('is true for a bare channel, the stable thread and a legacy heartbeat_<ts> thread', () => {
    expect(identity.targetsSingleton('heartbeat')).toBe(true);
    expect(identity.targetsSingleton('heartbeat', null)).toBe(true);
    expect(identity.targetsSingleton('heartbeat', 'heartbeat')).toBe(true);
    expect(identity.targetsSingleton('heartbeat', 'heartbeat_1798066145734')).toBe(true);
  });
  it('is false for a child thread on the heartbeat channel and for every other channel', () => {
    expect(identity.targetsSingleton('heartbeat', 'child-1')).toBe(false);
    expect(identity.targetsSingleton('sulla-desktop', 'heartbeat')).toBe(false);
    expect(identity.targetsSingleton('coding-manager')).toBe(false);
  });
});
