// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface QueuedAgentTaskIdentity { jobId: string; taskIndex: number; createdAt: number }

/** One ordering rule shared by durable queue projection and live admission. */
export class AgentTaskQueueOrder {
  compare(left: QueuedAgentTaskIdentity, right: QueuedAgentTaskIdentity): number {
    return left.createdAt - right.createdAt
      || left.taskIndex - right.taskIndex
      || left.jobId.localeCompare(right.jobId);
  }

  sort(entries: QueuedAgentTaskIdentity[]): QueuedAgentTaskIdentity[] {
    return [...entries].sort((left, right) => this.compare(left, right));
  }
}
