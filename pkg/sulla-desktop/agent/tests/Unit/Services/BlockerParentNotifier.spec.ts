// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { BlockerParentNotifier, type BlockerParentMessageSender } from '../../../app/Services/BlockerParentNotifier';
import type { AgentJobCheckinReceipt, AgentJobTaskTarget } from '../../../database/models/AgentJobMessagingModel';

describe('BlockerParentNotifier', () => {
  type ReceiptTargetOverrides = Pick<Partial<AgentJobTaskTarget>, 'parentJobId'>;
  const receipt = (overrides: ReceiptTargetOverrides = {}): AgentJobCheckinReceipt => ({
    target: {
      jobId: 'child-job', taskIndex: 2, threadId: 'child-thread', jobStatus: 'running', taskStatus: 'running', parentJobId: 'parent-job',
      parentThreadId: 'parent-thread', label: 'worker', ...overrides,
    },
    checkin: { step: 'blocked', summary: 'Waiting', blockers: ['Choose the schema'], filesTouched: [], createdAt: 10 },
    blockersChanged: true,
  });

  it('routes one durable update to the exact open parent task without making a decision card', async() => {
    // risk: isolation — a blocker must reach only the delegated task owning the parent thread.
    const taskForThread = vi.fn(async(): Promise<AgentJobTaskTarget> => ({
      jobId: 'parent-job', taskIndex: 4, threadId: 'parent-thread', jobStatus: 'parked', taskStatus: 'parked',
    }));
    const send = vi.fn(async(_input: Parameters<BlockerParentMessageSender['send']>[0]) => ({ successBoolean: true, responseString: '' }));
    const notifier = new BlockerParentNotifier({ taskForThread }, { send });

    await notifier.notify(receipt());

    expect(taskForThread).toHaveBeenCalledTimes(1);
    expect(taskForThread).toHaveBeenCalledWith('parent-thread');
    expect(send).toHaveBeenCalledTimes(1);
    expect(send).toHaveBeenCalledWith({
      jobId: 'parent-job', taskIndex: 4,
      message: expect.stringContaining('[Blocker update from worker (child-job task 2)] is blocked:'),
      waitForWake: false,
      messageKind: 'decision-fyi',
      expectedTarget: { jobId: 'parent-job', taskIndex: 4, threadId: 'parent-thread' },
    });
    expect(send.mock.calls[0][0].message).toContain('- Choose the schema');
  });

  it('keeps the check-in status-only when there is no parent job', async() => {
    // risk: routing — root workers must not fall back to a human or fabricate a parent recipient.
    const taskForThread = vi.fn();
    const send = vi.fn();
    const notifier = new BlockerParentNotifier({ taskForThread }, { send });

    await notifier.notify(receipt({ parentJobId: null }));

    expect(taskForThread).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not route to a sibling task with a different parent thread', async() => {
    // risk: isolation — a stale or mismatched thread lookup must not deliver to a sibling agent.
    const taskForThread = vi.fn(async(): Promise<AgentJobTaskTarget> => ({
      jobId: 'parent-job', taskIndex: 3, threadId: 'sibling-thread', jobStatus: 'running', taskStatus: 'running',
    }));
    const send = vi.fn();
    const notifier = new BlockerParentNotifier({ taskForThread }, { send });

    await notifier.notify(receipt());

    expect(taskForThread).toHaveBeenCalledTimes(1);
    expect(taskForThread).toHaveBeenCalledWith('parent-thread');
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps a closed parent task status-only', async() => {
    // risk: liveness — an obsolete parent task must not get a message or become a fallback human question.
    const taskForThread = vi.fn(async(): Promise<AgentJobTaskTarget> => ({
      jobId: 'parent-job', taskIndex: 4, threadId: 'parent-thread', jobStatus: 'completed', taskStatus: 'completed',
    }));
    const send = vi.fn();
    const notifier = new BlockerParentNotifier({ taskForThread }, { send } as any);

    await expect(notifier.notify(receipt())).resolves.toBeUndefined();
    expect(send).not.toHaveBeenCalled();
  });

  it('does not route when the parent thread resolves to a different job', async() => {
    // risk: isolation — parentThreadId and parentJobId must identify the same exact task.
    const taskForThread = vi.fn(async(): Promise<AgentJobTaskTarget> => ({
      jobId: 'sibling-job', taskIndex: 4, threadId: 'parent-thread', jobStatus: 'running', taskStatus: 'running',
    }));
    const send = vi.fn();
    const notifier = new BlockerParentNotifier({ taskForThread }, { send });

    await notifier.notify(receipt());

    expect(taskForThread).toHaveBeenCalledWith('parent-thread');
    expect(send).not.toHaveBeenCalled();
  });

  it('retries an identical blocker check-in after send failure even when blockersChanged is false', async() => {
    // risk: liveness — report_progress persists the failed attempt, so the retry may be marked unchanged.
    const taskForThread = vi.fn(async(): Promise<AgentJobTaskTarget> => ({
      jobId: 'parent-job', taskIndex: 4, threadId: 'parent-thread', jobStatus: 'parked', taskStatus: 'parked',
    }));
    const send = vi.fn(async(_input: Parameters<BlockerParentMessageSender['send']>[0]) => ({ successBoolean: true, responseString: '' }));
    send.mockRejectedValueOnce(new Error('queue unavailable'));
    const notifier = new BlockerParentNotifier({ taskForThread }, { send });
    const firstCheckin = receipt();

    await expect(notifier.notify(firstCheckin)).rejects.toThrow('queue unavailable');
    await expect(notifier.notify({ ...firstCheckin, blockersChanged: false })).resolves.toBeUndefined();

    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[1][0]).toEqual(send.mock.calls[0][0]);
  });
});
