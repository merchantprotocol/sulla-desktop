// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { AgentCompletionInboxService } from '../../../app/Services/AgentCompletionInboxService';
import { AgentCompletionRecoveryService } from '../../../app/Services/AgentCompletionRecoveryService';
import { CompletionFormatter } from '../../../app/Services/CompletionFormatter';
import { CompletionIdleDispatcher } from '../../../app/Services/CompletionIdleDispatcher';
import { FailedManagerCompletionRerouter } from '../../../services/FailedManagerCompletionRerouter';

describe('FailedManagerCompletionRerouter', () => {
  it('delivers an unconsumed child completion to the grandparent exactly once', async() => {
    // risk: settled delegated results are lost when a manager exhausts empty-wake retries
    const inbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(10_000));
    const rerouter = new FailedManagerCompletionRerouter(inbox);
    const manager = { jobId: 'manager', parentThreadId: 'grandparent', parentChannel: 'sulla-desktop' } as any;
    const completion = { jobId: 'child', taskIndex: 2, results: [{ label: 'child', status: 'completed', output: 'done' }] } as any;

    await rerouter.route(manager, 0, 'empty wake cap reached', [completion]);
    await rerouter.route(manager, 0, 'empty wake cap reached', [completion]);

    const delivered = inbox.take('sulla-desktop', 'grandparent');
    expect(delivered).toHaveLength(1);
    expect(delivered[0].results[0].output).toContain('orphaned from failed manager manager#0: empty wake cap reached');
    expect(delivered[0].results[0].output).toContain('done');
  });

  // Story: a result a parent turn already consumed is never delivered again (asked 2026-12-16, Coding Manager brief on no replayed completions).
  it('never replays a consumed completion from the recovery sweep, and an orphan reroute leaves exactly one copy', async() => {
    // risk: recovery re-reads the durable record and re-delivers a result the grandparent already consumed
    const inbox = new AgentCompletionInboxService(new CompletionIdleDispatcher(), new CompletionFormatter(10_000));
    const job: any = {
      jobId: 'child', status: 'completed', createdAt: 1, finishedAt: 2, taskCount: 1,
      parentChannel: 'sulla-desktop', parentThreadId: 'grandparent',
      results: [{ label: 'child', status: 'completed', output: 'done' }],
      tasks: [{ agentId: 'w', label: 'child', prompt: 'p', status: 'completed', finishedAt: 2, completion: { label: 'child', status: 'completed', output: 'done' } }],
    };
    const recovery = new AgentCompletionRecoveryService({ getPendingCompletions: async() => [job] } as any, inbox);
    const manager = { jobId: 'manager', parentThreadId: 'grandparent', parentChannel: 'sulla-desktop', tasks: [{ threadId: 'manager-thread' }] } as any;
    const rerouter = new FailedManagerCompletionRerouter(inbox);
    const entry = { jobId: 'child', taskIndex: 0, results: [{ label: 'child', status: 'completed', output: 'done' }] } as any;

    // Orphan reroute, then the sweep runs: still exactly one copy.
    await rerouter.route(manager, 0, 'runner failed', [entry]);
    await recovery.recover();
    await recovery.recover();
    const delivered = inbox.take('sulla-desktop', 'grandparent');
    expect(delivered).toHaveLength(1);
    expect(delivered[0].orphanedFrom).toMatchObject({ managerJobId: 'manager' });

    // The turn consumes it; neither the sweep nor a late reroute may bring it back.
    inbox.acknowledge(delivered[0]);
    await recovery.recover();
    await rerouter.route(manager, 0, 'runner failed', [entry]);
    expect(inbox.take('sulla-desktop', 'grandparent')).toHaveLength(0);
    expect(inbox.pendingCount()).toBe(0);
  });
});
