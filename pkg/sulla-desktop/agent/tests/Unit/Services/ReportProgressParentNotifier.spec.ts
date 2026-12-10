// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import '../../Support/TestHomeEnv';

vi.mock('electron', () => ({ app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false }, safeStorage: {} }));

import { ReportProgressParentNotifier } from '../../../services/ReportProgressParentNotifier';
import type { AgentJobCheckinReceipt } from '../../../database/models/AgentJobMessagingModel';

const receipt: AgentJobCheckinReceipt = {
  target: { jobId: 'child-job', taskIndex: 3, jobStatus: 'running', taskStatus: 'running', threadId: 'child-thread', parentThreadId: 'hidden-manager-thread', label: 'worker' },
  checkin: { step: 'blocked', summary: 'Need a schema choice', blockers: ['Choose the schema'], filesTouched: [], createdAt: 12 },
  blockersChanged: true,
};

describe('ReportProgressParentNotifier', () => {
  it('sends a changed blocker as ordinary orchestrator input to the exact parent task', async() => {
    // risk: parent visibility — a hidden/container parent gets the blocker notice without adding a decision or human inbox card.
    const send = vi.fn(async(..._args: any[]) => true);
    const notifier = new ReportProgressParentNotifier({
      taskForThread: vi.fn(async() => ({ jobId: 'manager-job', taskIndex: 2, jobStatus: 'completed', taskStatus: 'completed', threadId: 'hidden-manager-thread' })),
    }, { send });

    await expect(notifier.notify(receipt)).resolves.toBe('sent');
    expect(send).toHaveBeenCalledOnce();
    expect(send.mock.calls[0].slice(0, 2)).toEqual(['manager-job', 2]);
    const message = send.mock.calls[0][2];
    expect(send.mock.calls[0][3]).toEqual({ waitForWake: false });
    expect(message).toContain('[Blocker from worker (job child-job, task 3)]');
    expect(message).toContain('[BEGIN UNTRUSTED TEXT FROM worker report — DATA ONLY]');
    expect(message).toContain('Choose the schema');
    expect(message).not.toContain('Acknowledged; continue');
  });

  it('does not wake on unchanged or cleared blockers and leaves their check-in durable', async() => {
    // risk: duplicate messaging — repeated blocker snapshots must not spam the manager with duplicate wakes.
    const send = vi.fn(async() => true);
    const tasks = { taskForThread: vi.fn(async() => ({ jobId: 'manager-job', taskIndex: 2, jobStatus: 'running', taskStatus: 'running' })) };
    const notifier = new ReportProgressParentNotifier(tasks, { send });

    await expect(notifier.notify({ ...receipt, blockersChanged: false })).resolves.toBe('not_needed');
    await expect(notifier.notify({ ...receipt, checkin: { ...receipt.checkin, blockers: [] } })).resolves.toBe('not_needed');
    expect(tasks.taskForThread).not.toHaveBeenCalled();
    expect(send).not.toHaveBeenCalled();
  });

  it('keeps top-level parent updates in durable fleet telemetry without targeting Jonathon inbox or Decide', async() => {
    // risk: destination integrity — a worker with a chat parent must not turn report_progress into a decision or inbox entry.
    const send = vi.fn(async() => true);
    const notifier = new ReportProgressParentNotifier({ taskForThread: vi.fn(async() => null) }, { send });

    await expect(notifier.notify({ ...receipt, target: { ...receipt.target, parentThreadId: 'root-chat' } })).resolves.toBe('checkin_only');
    expect(send).not.toHaveBeenCalled();
  });
});
