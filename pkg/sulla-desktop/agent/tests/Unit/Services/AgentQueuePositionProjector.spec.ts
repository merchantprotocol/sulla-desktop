// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { describe, expect, it } from 'vitest';
import { AgentQueuePositionProjector } from '../../../app/Services/AgentQueuePositionProjector';

describe('AgentQueuePositionProjector', () => {
  it('rebuilds stable FIFO positions from persisted queued task identities', () => {
    // risk: restart recovery — queued tasks must remain visible in the same FIFO order after process-local queues vanish.
    const queuedAtRestart = [
      { jobId: 'later', taskIndex: 0, createdAt: 200 },
      { jobId: 'batch', taskIndex: 1, createdAt: 100 },
      { jobId: 'batch', taskIndex: 0, createdAt: 100 },
    ];
    const positionsAfterRestart = new AgentQueuePositionProjector().project(queuedAtRestart);
    expect([...positionsAfterRestart.entries()]).toEqual([
      ['batch#0', 1],
      ['batch#1', 2],
      ['later#0', 3],
    ]);
  });
});
