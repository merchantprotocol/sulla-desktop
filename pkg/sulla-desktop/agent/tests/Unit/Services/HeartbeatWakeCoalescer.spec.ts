// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import { HeartbeatWakeCoalescer } from '../../../services/HeartbeatWakeCoalescer';

// Story: Rapid repeated pings to Heartbeat collapse into one follow-up wake with nothing lost
// Asked: 2026-12-23 · Source: Jonathon via PO brief (H1, break-it: rapid repeated pings)
// Catches: wakes dropped on a failed claim, or the same workflow recovery being queued many times
describe('HeartbeatWakeCoalescer', () => {
  it('coalesces a burst into one batch, keeping distinct reasons and one entry per workflow recovery', () => {
    const coalescer = new HeartbeatWakeCoalescer();
    for (let i = 0; i < 100; i++) coalescer.request('ping');
    coalescer.request('child done', { executionId: 'e1', workflowId: 'w', workflowName: 'W' });
    coalescer.request('child done again', { executionId: 'e1', workflowId: 'w', workflowName: 'W' });
    const batch = coalescer.take();
    expect(batch.count).toBe(102);
    expect(batch.reasons).toEqual(['ping', 'child done', 'child done again']);
    expect(batch.workflowRecoveries).toHaveLength(1);
    expect(coalescer.hasPending()).toBe(false);
  });

  it('restores a taken batch when the claim fails, so the wake is not lost', () => {
    const coalescer = new HeartbeatWakeCoalescer();
    coalescer.request('ping');
    const batch = coalescer.take();
    coalescer.request('late ping');
    coalescer.restore(batch);
    expect(coalescer.hasPending()).toBe(true);
    expect(coalescer.take()).toMatchObject({ count: 2, reasons: expect.arrayContaining(['ping', 'late ping']) });
  });
});
