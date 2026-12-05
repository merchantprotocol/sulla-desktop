// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { prepareWorkerTurnPrompt, WorkerPromptBuilder } from '../../tools/agents/workerMessaging';

const queued = vi.hoisted(() => ({
  pendingMessagesForThread: vi.fn(async(_threadId: string, _expectedTarget?: any) => [] as any[]),
  isTargetCurrent: vi.fn(async() => true),
  markMessagesDelivered: vi.fn(async() => [] as string[]),
}));
vi.mock('../../database/models/AgentJobMessagingModel', () => ({ AgentJobMessagingModel: {
  pendingMessagesForThread: queued.pendingMessagesForThread,
  isTargetCurrent: queued.isTargetCurrent,
  markMessagesDelivered: queued.markMessagesDelivered,
} }));

beforeEach(() => {
  queued.pendingMessagesForThread.mockReset().mockResolvedValue([]);
  queued.isTargetCurrent.mockReset().mockResolvedValue(true);
  queued.markMessagesDelivered.mockReset().mockResolvedValue([]);
});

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
    queued.markMessagesDelivered.mockResolvedValueOnce(['status-1']);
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
    queued.markMessagesDelivered.mockResolvedValueOnce(['approval-fyi']);
    queued.pendingMessagesForThread.mockResolvedValueOnce([
      { id: 'scoped-status', jobId: 'parent-job', taskIndex: 0, message: '[Blocker update from worker] is blocked: need a choice', messageKind: 'decision-fyi' },
      { id: 'approval-fyi', jobId: 'parent-job', taskIndex: 0, message: '[FYI from worker] awaiting human approval', messageKind: 'decision-fyi' },
    ]);

    const prompt = await prepareWorkerTurnPrompt({ metadata: { isSubAgent: true, threadId: 'parent-thread' } }, 'base prompt');

    expect(prompt).not.toContain('[Blocker update from worker]');
    expect(prompt).toContain('[FYI from worker] awaiting human approval');
    expect(queued.markMessagesDelivered).toHaveBeenCalledWith(['approval-fyi'], 'parent-thread', undefined);
  });

  it('delivers a receipt-confirmed routine FYI to a verified delegated tab without worker-only guidance', async() => {
    // risk: recipient identity — a valid agent tab has delegated custody even when isSubAgent is false.
    const identity = { jobId: 'tab-job', taskIndex: 2, threadId: 'tab-thread' };
    const notice = '[Blocker update from worker] is blocked: waiting for a choice';
    queued.pendingMessagesForThread.mockResolvedValueOnce([
      { id: 'routine-fyi', jobId: identity.jobId, taskIndex: identity.taskIndex, message: notice, messageKind: 'decision-fyi' },
    ]);
    queued.markMessagesDelivered.mockResolvedValueOnce(['routine-fyi']);

    const prompt = await prepareWorkerTurnPrompt({ metadata: {
      delegatedJobId: identity.jobId,
      delegatedTaskIndex: identity.taskIndex,
      threadId: identity.threadId,
      isSubAgent: false,
    } }, 'base prompt');

    expect(queued.isTargetCurrent).toHaveBeenCalledWith(identity);
    expect(queued.pendingMessagesForThread).toHaveBeenCalledWith(identity.threadId, identity);
    expect(queued.markMessagesDelivered).toHaveBeenCalledWith(['routine-fyi'], identity.threadId, identity);
    expect(prompt).toContain(notice);
    expect(prompt).toContain('base prompt');
    expect(prompt).not.toContain('Call report_progress');
    expect(prompt).not.toContain('How your job works');
  });

  it('does not open a scoped mailbox for an unverified normal tab identity', async() => {
    // risk: authority — stale or forged delegated metadata cannot open another task's mailbox.
    const identity = { jobId: 'unverified-job', taskIndex: 1, threadId: 'unverified-thread' };
    queued.isTargetCurrent.mockResolvedValueOnce(false);

    const prompt = await prepareWorkerTurnPrompt({ metadata: {
      delegatedJobId: identity.jobId,
      delegatedTaskIndex: identity.taskIndex,
      threadId: identity.threadId,
      isSubAgent: false,
    } }, 'base prompt');

    expect(prompt).toBe('base prompt');
    expect(queued.isTargetCurrent).toHaveBeenCalledWith(identity);
    expect(queued.pendingMessagesForThread).not.toHaveBeenCalled();
    expect(queued.markMessagesDelivered).not.toHaveBeenCalled();
  });

  it('does not inject a scoped FYI when the read-to-receipt race rejects its stale identity', async() => {
    // risk: stale routing — a task rebound after the read must not leak pre-read content into the next prompt.
    const identity = { jobId: 'rebound-job', taskIndex: 0, threadId: 'old-tab-thread' };
    const staleNotice = '[Blocker update from worker] is blocked: stale thread';
    queued.pendingMessagesForThread.mockResolvedValueOnce([
      { id: 'stale-fyi', jobId: identity.jobId, taskIndex: identity.taskIndex, message: staleNotice, messageKind: 'decision-fyi' },
    ]);
    // The conditional SQL receipt returns no claimed ID after the task rebinds.
    queued.markMessagesDelivered.mockResolvedValueOnce([]);

    const prompt = await prepareWorkerTurnPrompt({ metadata: {
      delegatedJobId: identity.jobId,
      delegatedTaskIndex: identity.taskIndex,
      threadId: identity.threadId,
      isSubAgent: false,
    } }, 'base prompt');

    expect(queued.isTargetCurrent).toHaveBeenCalledWith(identity);
    expect(queued.pendingMessagesForThread).toHaveBeenCalledWith(identity.threadId, identity);
    expect(queued.markMessagesDelivered).toHaveBeenCalledWith(['stale-fyi'], identity.threadId, identity);
    expect(prompt).not.toContain(staleNotice);
    expect(prompt).toContain('base prompt');
  });

  it.each(['empty', 'partial', 'throw'] as const)(
    'preserves legacy decisions and approval FYIs when receipt %s while suppressing unreceipted scoped status',
    async(receiptOutcome) => {
      // risk: decision/approval delivery must retain baseline behavior while scoped blocker notices fail closed.
      const identity = { jobId: 'mixed-job', taskIndex: 4, threadId: 'mixed-thread' };
      const routineStatus = '[Blocker update from worker] is blocked: waiting for a choice';
      const legacyDecision = '[Decision from worker] approve the queued change';
      const approvalFyi = '[FYI from worker] approval is required';
      queued.pendingMessagesForThread.mockResolvedValueOnce([
        { id: 'routine-status', jobId: identity.jobId, taskIndex: identity.taskIndex, message: routineStatus, messageKind: 'decision-fyi' },
        { id: 'legacy-decision', jobId: identity.jobId, taskIndex: identity.taskIndex, message: legacyDecision, messageKind: 'decision' },
        { id: 'approval-fyi', jobId: identity.jobId, taskIndex: identity.taskIndex, message: approvalFyi, messageKind: 'decision-fyi' },
      ]);
      if (receiptOutcome === 'throw') {
        queued.markMessagesDelivered.mockRejectedValueOnce(new Error('receipt unavailable'));
      } else if (receiptOutcome === 'partial') {
        queued.markMessagesDelivered.mockResolvedValueOnce(['legacy-decision', 'approval-fyi']);
      } else {
        queued.markMessagesDelivered.mockResolvedValueOnce([]);
      }

      const prompt = await prepareWorkerTurnPrompt({ metadata: {
        delegatedJobId: identity.jobId,
        delegatedTaskIndex: identity.taskIndex,
        threadId: identity.threadId,
        isSubAgent: false,
      } }, 'base prompt');

      expect(queued.isTargetCurrent).toHaveBeenCalledWith(identity);
      expect(queued.pendingMessagesForThread).toHaveBeenCalledWith(identity.threadId, identity);
      expect(queued.markMessagesDelivered).toHaveBeenCalledWith(
        ['routine-status', 'legacy-decision', 'approval-fyi'], identity.threadId, identity,
      );
      expect(prompt).not.toContain(routineStatus);
      expect(prompt).toContain(legacyDecision);
      expect(prompt).toContain(approvalFyi);
    },
  );
});
