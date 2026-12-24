// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { HeartbeatWorkflowRecoveryRequest } from './HeartbeatThreadIdentity';

export interface HeartbeatWakeBatch {
  count: number;
  reasons: string[];
  workflowRecoveries: HeartbeatWorkflowRecoveryRequest[];
}

/** Coalesces pre-claim wakes within one process; the shared lease owns in-run wakes. */
export class HeartbeatWakeCoalescer {
  private pendingWakeCount = 0;
  private readonly pendingReasons: string[] = [];
  private readonly workflowRecoveries: HeartbeatWorkflowRecoveryRequest[] = [];

  request(reason: string, workflowRecovery?: HeartbeatWorkflowRecoveryRequest): void {
    this.pendingWakeCount++;
    const normalizedReason = reason.trim() || 'unspecified wake';
    if (!this.pendingReasons.includes(normalizedReason) && this.pendingReasons.length < 32) {
      this.pendingReasons.push(normalizedReason);
    }
    if (workflowRecovery && !this.workflowRecoveries.some(item => item.executionId === workflowRecovery.executionId)) {
      this.workflowRecoveries.push(workflowRecovery);
    }
  }

  hasPending(): boolean {
    return this.pendingWakeCount > 0 || this.workflowRecoveries.length > 0;
  }

  peek(): HeartbeatWakeBatch {
    return {
      count: this.pendingWakeCount,
      reasons: [...this.pendingReasons],
      workflowRecoveries: this.workflowRecoveries.map(item => ({ ...item })),
    };
  }

  take(): HeartbeatWakeBatch {
    const batch = this.peek();
    this.pendingWakeCount = 0;
    this.pendingReasons.length = 0;
    this.workflowRecoveries.length = 0;
    return batch;
  }

  restore(batch: HeartbeatWakeBatch): void {
    this.pendingWakeCount += batch.count;
    for (const reason of batch.reasons) {
      if (!this.pendingReasons.includes(reason) && this.pendingReasons.length < 32) this.pendingReasons.push(reason);
    }
    for (const recovery of batch.workflowRecoveries) {
      if (!this.workflowRecoveries.some(item => item.executionId === recovery.executionId)) {
        this.workflowRecoveries.push({ ...recovery });
      }
    }
  }
}
