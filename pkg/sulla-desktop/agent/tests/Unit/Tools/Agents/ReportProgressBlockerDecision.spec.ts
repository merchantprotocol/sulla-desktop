// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  taskForThread: vi.fn(),
  appendCheckin: vi.fn(),
  publish: vi.fn(),
  notifyParent: vi.fn(),
  touch: vi.fn(),
  notifyPresentationChange: vi.fn(),
  itemsForTask: vi.fn(),
}));

vi.mock('../../../../database/models/AgentJobMessagingModel', () => ({
  AgentJobMessagingModel: { taskForThread: fakes.taskForThread, appendCheckin: fakes.appendCheckin },
}));
vi.mock('../../../../app/Providers/AgentJobServiceProvider', () => ({
  agentJobProvider: {
    blockerDecisions: { publish: fakes.publish },
    states: { touch: fakes.touch, notifyPresentationChange: fakes.notifyPresentationChange },
    reviewItems: { itemsForTask: fakes.itemsForTask },
  },
}));
vi.mock('../../../../services/ReportProgressParentNotifier', () => ({
  ReportProgressParentNotifier: class { notify(receipt: unknown) { return fakes.notifyParent(receipt) } },
}));

import { ReportProgressWorker } from '../../../../tools/agents/report_progress';

class ReportProgressHarness extends ReportProgressWorker {
  run(threadId: string, input: unknown) {
    this.setState({ metadata: { threadId, wsChannel: 'sulla-desktop' } } as any);
    return this._validatedCall(input);
  }
}

describe('ReportProgressWorker blocker check-ins', () => {
  const receipt = {
    target: { jobId: 'child-job', taskIndex: 2, threadId: 'child-thread', parentThreadId: 'manager-thread', parentChannel: 'sulla-desktop', label: 'worker' },
    checkin: { step: 'blocked', summary: 'Need a choice', blockers: ['Choose the migration schema'], filesTouched: [], createdAt: 10 },
    blockersChanged: true,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    fakes.taskForThread.mockResolvedValue(receipt.target);
    fakes.appendCheckin.mockResolvedValue(receipt);
    fakes.notifyParent.mockResolvedValue('sent');
  });

  it('persists a blocker as check-in telemetry and alerts its direct parent without creating a decision', async() => {
    // risk: parent visibility — blockers must stay readable as telemetry and wake the direct parent, never create an acknowledge card.
    const worker = new ReportProgressHarness();

    await expect(worker.run('child-thread', { summary: 'Need a choice', blockers: ['Choose the migration schema'] }))
      .resolves.toMatchObject({ successBoolean: true, responseString: expect.stringContaining('"parentAlert": "sent"') });

    expect(fakes.appendCheckin).toHaveBeenCalledWith('child-thread', expect.objectContaining({ blockers: ['Choose the migration schema'] }));
    expect(fakes.notifyParent).toHaveBeenCalledExactlyOnceWith(receipt);
    expect(fakes.publish).not.toHaveBeenCalled();
    expect(fakes.notifyPresentationChange).toHaveBeenCalledOnce();
    expect(fakes.touch).not.toHaveBeenCalled();
  });

  it('keeps the durable check-in when the parent wake cannot be delivered', async() => {
    // risk: data accuracy — notification failure must not erase the recorded blocker or falsely claim the parent was woken.
    fakes.notifyParent.mockResolvedValue('failed');
    const worker = new ReportProgressHarness();

    await expect(worker.run('child-thread', { summary: 'Need a choice', blockers: ['Choose the migration schema'] }))
      .resolves.toMatchObject({ successBoolean: true, responseString: expect.stringContaining('"parentAlert": "failed"') });
    expect(fakes.appendCheckin).toHaveBeenCalledOnce();
    expect(fakes.publish).not.toHaveBeenCalled();
  });
});
