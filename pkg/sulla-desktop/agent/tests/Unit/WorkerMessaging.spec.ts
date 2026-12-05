// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { prepareWorkerTurnPrompt, WorkerPromptBuilder } from '../../tools/agents/workerMessaging';

const queued = vi.hoisted(() => ({
  pendingMessagesForThread: vi.fn(async(_threadId: string, _expectedTarget?: any) => [] as any[]),
  markMessagesDelivered: vi.fn(async() => undefined),
}));
vi.mock('../../database/models/AgentJobMessagingModel', () => ({ AgentJobMessagingModel: {
  pendingMessagesForThread: queued.pendingMessagesForThread,
  markMessagesDelivered: queued.markMessagesDelivered,
} }));

describe('WorkerPromptBuilder', () => {
  it('injects the delegated job identity and Sulla-only waiting rules', () => {
    // risk: a worker waits with unsupported native controls and never reports its contract
    const prompt = new WorkerPromptBuilder().build({
      delegatedJobId: 'job-42', delegatedTaskIndex: 3, managerAgentId: 'coding-manager', managerThreadId: 'thread-7',
    });
    expect(prompt).toContain('Job: job-42 (task 3)');
    expect(prompt).toContain('Manager: coding-manager');
    expect(prompt).toContain('agents/return_result');
    expect(prompt).toContain('sulla agents/wait');
    expect(prompt).toContain('[Message from orchestrator]');
    expect(prompt).toContain('report_progress blockers');
    expect(prompt).toContain("sulla agents/report_progress - <<'JSON'");
    expect(prompt).not.toContain('Promise');
  });

  it('includes tracked review-item obligations in the delegated worker prompt', async() => {
    // risk: a worker could return without acknowledging or closing manager review findings
    const prompt = await prepareWorkerTurnPrompt({ metadata: { isSubAgent: true } }, 'base prompt');
    expect(prompt).toContain('Tracked review items arrive with ids');
    expect(prompt).toContain('return_result is refused');
  });

  it('presents blocker parent status without marking it as orchestrator direction', async() => {
    // risk: recipient identity — only the exact parent task may consume and acknowledge its scoped blocker status.
    const status = '[Blocker update from worker] is blocked: need a choice';
    queued.pendingMessagesForThread.mockResolvedValueOnce([
      { id: 'status-1', jobId: 'parent-job', taskIndex: 0, message: status, messageKind: 'decision-fyi' },
      { id: 'sibling-status', jobId: 'sibling-job', taskIndex: 3, message: '[Blocker update from other worker] is blocked: wrong task', messageKind: 'decision-fyi' },
    ]);

    const prompt = await prepareWorkerTurnPrompt({ metadata: { isSubAgent: true, threadId: 'parent-thread', delegatedJobId: 'parent-job', delegatedTaskIndex: 0 } }, 'base prompt');

    expect(prompt).toContain(status);
    expect(prompt).not.toContain(`[Message from orchestrator]\n${ status }`);
    expect(prompt).not.toContain('wrong task');
    expect(queued.pendingMessagesForThread).toHaveBeenCalledWith('parent-thread', {
      jobId: 'parent-job', taskIndex: 0, threadId: 'parent-thread',
    });
    expect(queued.markMessagesDelivered).toHaveBeenCalledWith(['status-1'], 'parent-thread', {
      jobId: 'parent-job', taskIndex: 0, threadId: 'parent-thread',
    });
  });

  it('leaves a scoped blocker FYI pending without an exact task identity but preserves decision FYIs', async() => {
    // risk: recipient identity and authority — thread-only prompts cannot consume routine status, while real human FYIs keep their path.
    queued.pendingMessagesForThread.mockResolvedValueOnce([
      { id: 'scoped-status', jobId: 'parent-job', taskIndex: 0, message: '[Blocker update from worker] is blocked: need a choice', messageKind: 'decision-fyi' },
      { id: 'approval-fyi', jobId: 'parent-job', taskIndex: 0, message: '[FYI from worker] awaiting human approval', messageKind: 'decision-fyi' },
    ]);

    const prompt = await prepareWorkerTurnPrompt({ metadata: { isSubAgent: true, threadId: 'parent-thread' } }, 'base prompt');

    expect(prompt).not.toContain('[Blocker update from worker]');
    expect(prompt).toContain('[FYI from worker] awaiting human approval');
    expect(queued.markMessagesDelivered).toHaveBeenCalledWith(['approval-fyi'], 'parent-thread', undefined);
  });
});
