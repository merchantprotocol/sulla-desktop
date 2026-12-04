// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const fakes = vi.hoisted(() => ({
  taskForThread: vi.fn(),
  appendCheckin: vi.fn(),
  notify: vi.fn(),
  touch: vi.fn(),
  itemsForTask: vi.fn(),
}));

vi.mock('../../../../database/models/AgentJobMessagingModel', () => ({
  AgentJobMessagingModel: { taskForThread: fakes.taskForThread, appendCheckin: fakes.appendCheckin },
}));
vi.mock('../../../../app/Providers/AgentJobServiceProvider', () => ({
  agentJobProvider: {
    blockerParents: { notify: fakes.notify },
    states: { touch: fakes.touch },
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
    target: { jobId: 'child-job', taskIndex: 2, threadId: 'child-thread', parentJobId: 'parent-job', parentThreadId: 'parent-thread', label: 'worker' },
    checkin: { step: 'blocked', summary: 'Need a choice', blockers: ['Choose the migration schema'], filesTouched: [], createdAt: 10 },
    blockersChanged: true,
  };

  beforeEach(() => vi.clearAllMocks());

  it('waits for the parent notifier before reporting success', async() => {
    // risk: parent misses a blocker because the child returns before it is queued for the parent.
    let release!: () => void;
    fakes.appendCheckin.mockResolvedValue(receipt);
    fakes.notify.mockImplementation(() => new Promise<void>(resolve => { release = resolve }));
    const worker = new ReportProgressHarness();
    let returned = false;
    const resultPromise = worker.run('child-thread', { summary: 'Need a choice', blockers: ['Choose the migration schema'] }).then(value => {
      returned = true;
      return value;
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(fakes.notify).toHaveBeenCalledWith(receipt);
    expect(returned).toBe(false);
    release();
    await expect(resultPromise).resolves.toMatchObject({ successBoolean: true });
    expect(fakes.touch).toHaveBeenCalledOnce();
  });

  it('does not claim success when parent notification fails', async() => {
    // risk: liveness — a failed durable parent notification must not masquerade as a delivered blocker.
    fakes.appendCheckin.mockResolvedValue(receipt);
    fakes.notify.mockRejectedValue(new Error('queue unavailable'));
    const worker = new ReportProgressHarness();

    await expect(worker.run('child-thread', { summary: 'Need a choice', blockers: ['Choose the migration schema'] }))
      .resolves.toMatchObject({ successBoolean: false, errorCode: 'blocker_notification_failed' });
    expect(fakes.touch).toHaveBeenCalledOnce();
  });
});
