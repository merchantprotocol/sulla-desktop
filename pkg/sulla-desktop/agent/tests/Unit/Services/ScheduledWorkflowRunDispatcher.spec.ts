// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { ScheduledWorkflowRunDispatcher } from '../../../../../../services/sulla-workflows/src/ScheduledWorkflowRunDispatcher';

describe('ScheduledWorkflowRunDispatcher', () => {
  // risk: stranded scheduled slot — a durable event failure before dispatch releases its claim for catch-up retry.
  it('releases the claim only when the pre-launch event fails', async() => {
    const error = new Error('event insert failed');
    const releasePreDispatchClaim = vi.fn(async() => {});
    const launch = vi.fn(async() => 'runner-1');
    const dispatcher = new ScheduledWorkflowRunDispatcher({
      emitStarted: async() => { throw error; },
      releasePreDispatchClaim,
      launch,
    });

    await expect(dispatcher.dispatch('execution-1', 'workflow-1', 'Workflow')).rejects.toBe(error);
    expect(releasePreDispatchClaim).toHaveBeenCalledWith('execution-1', error);
    expect(launch).not.toHaveBeenCalled();
  });

  // risk: duplicate side effects — once launch begins, an uncertain launch failure must retain the durable slot claim.
  it('does not release a claim after launch has started', async() => {
    const error = new Error('runner handshake failed');
    const releasePreDispatchClaim = vi.fn(async() => {});
    const dispatcher = new ScheduledWorkflowRunDispatcher({
      emitStarted: async() => {},
      releasePreDispatchClaim,
      launch: async() => { throw error; },
    });

    await expect(dispatcher.dispatch('execution-1', 'workflow-1', 'Workflow')).rejects.toBe(error);
    expect(releasePreDispatchClaim).not.toHaveBeenCalled();
  });
});
