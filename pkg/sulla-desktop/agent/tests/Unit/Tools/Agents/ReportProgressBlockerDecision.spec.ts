// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  taskForThread: vi.fn(),
  appendCheckin: vi.fn(),
  notifyParent: vi.fn(),
  publishDecision: vi.fn(),
  touch: vi.fn(),
  notifyPresentationChange: vi.fn(),
  itemsForTask: vi.fn(),
}));

vi.mock('../../../../database/models/AgentJobMessagingModel', () => ({
  AgentJobMessagingModel: { taskForThread: fakes.taskForThread, appendCheckin: fakes.appendCheckin },
}));
vi.mock('../../../../app/Providers/AgentJobServiceProvider', () => ({
  agentJobProvider: {
    blockerParents: { notify: fakes.notifyParent },
    blockerDecisions: { publish: fakes.publishDecision },
    states: { touch: fakes.touch, notifyPresentationChange: fakes.notifyPresentationChange },
    reviewItems: { itemsForTask: fakes.itemsForTask },
  },
}));

import { ReportProgressWorker } from '../../../../tools/agents/report_progress';

class ReportProgressHarness extends ReportProgressWorker {
  run(threadId: string, input: unknown) {
    this.setState({ metadata: { threadId, wsChannel: 'sulla-desktop' } } as any);
    return this._validatedCall(input);
  }
}

describe('ReportProgressWorker blocker notification', () => {
  const receipt = {
    target: {
      jobId: 'child-job', taskIndex: 2, threadId: 'child-thread',
      parentJobId: 'parent-job', parentThreadId: 'parent-thread', label: 'worker',
    },
    checkin: { step: 'blocked', summary: 'Need a choice', blockers: ['Choose the schema'], filesTouched: [], createdAt: 10 },
    blockersChanged: true,
  };

  beforeEach(() => vi.clearAllMocks());

  it('waits for the parent notifier and never publishes a decision card', async() => {
    // risk: liveness and human-facing side effects — the exact-parent notice must finish before success, without a human acknowledgment.
    let release!: () => void;
    fakes.appendCheckin.mockResolvedValue(receipt);
    fakes.notifyParent.mockImplementation(() => new Promise<void>(resolve => { release = resolve; }));
    const worker = new ReportProgressHarness();
    let returned = false;
    const resultPromise = worker.run('child-thread', { summary: 'Need a choice', blockers: ['Choose the schema'] }).then(value => {
      returned = true;
      return value;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(fakes.appendCheckin).toHaveBeenCalledOnce();
    expect(fakes.notifyParent).toHaveBeenCalledWith(receipt);
    expect(fakes.publishDecision).not.toHaveBeenCalled();
    expect(returned).toBe(false);
    release();
    await expect(resultPromise).resolves.toMatchObject({ successBoolean: true });
    expect(fakes.notifyPresentationChange).toHaveBeenCalledOnce();
    expect(fakes.touch).not.toHaveBeenCalled();
  });

  it('keeps the durable check-in when parent notification fails and reports the failure', async() => {
    // risk: delivery loss — the status remains durable, but a failed parent enqueue is visible and retryable.
    fakes.appendCheckin.mockResolvedValue(receipt);
    fakes.notifyParent.mockRejectedValue(new Error('queue unavailable'));
    const worker = new ReportProgressHarness();

    await expect(worker.run('child-thread', { summary: 'Need a choice', blockers: ['Choose the schema'] }))
      .resolves.toMatchObject({ successBoolean: false, errorCode: 'blocker_notification_failed' });
    expect(fakes.appendCheckin).toHaveBeenCalledOnce();
    expect(fakes.publishDecision).not.toHaveBeenCalled();
    expect(fakes.notifyPresentationChange).toHaveBeenCalledOnce();
    expect(fakes.touch).not.toHaveBeenCalled();
  });

  it('retries an identical durable blocker report after a send error', async() => {
    // risk: delivery liveness — a retry marked blockersChanged=false must not be suppressed or turn into an acknowledgment card.
    const unchangedReceipt = { ...receipt, blockersChanged: false };
    fakes.appendCheckin.mockResolvedValueOnce(receipt).mockResolvedValueOnce(unchangedReceipt);
    fakes.notifyParent.mockRejectedValueOnce(new Error('queue unavailable')).mockResolvedValueOnce(undefined);
    const worker = new ReportProgressHarness();

    await expect(worker.run('child-thread', { summary: 'Need a choice', blockers: ['Choose the schema'] }))
      .resolves.toMatchObject({ successBoolean: false, errorCode: 'blocker_notification_failed' });
    await expect(worker.run('child-thread', { summary: 'Need a choice', blockers: ['Choose the schema'] }))
      .resolves.toMatchObject({ successBoolean: true });

    expect(fakes.appendCheckin).toHaveBeenCalledTimes(2);
    expect(fakes.notifyParent).toHaveBeenCalledTimes(2);
    expect(fakes.notifyParent.mock.calls).toEqual([[receipt], [unchangedReceipt]]);
    expect(fakes.publishDecision).not.toHaveBeenCalled();
    expect(fakes.notifyPresentationChange).toHaveBeenCalledTimes(2);
  });

  it('routes changed blocker reports without invoking a decision publisher', async() => {
    // risk: correctness — changed blocker detail must reach the parent immediately without a human review gate.
    const changedReceipt = {
      ...receipt,
      checkin: { ...receipt.checkin, blockers: ['Choose the schema', 'Migration is blocked'] },
    };
    fakes.appendCheckin.mockResolvedValueOnce(receipt).mockResolvedValueOnce(changedReceipt);
    fakes.notifyParent.mockResolvedValue(undefined);
    const worker = new ReportProgressHarness();

    await worker.run('child-thread', { summary: 'Need a choice', blockers: ['Choose the schema'] });
    await worker.run('child-thread', { summary: 'Still blocked', blockers: ['Choose the schema', 'Migration is blocked'] });

    expect(fakes.notifyParent.mock.calls).toEqual([[receipt], [changedReceipt]]);
    expect(fakes.publishDecision).not.toHaveBeenCalled();
  });
});
