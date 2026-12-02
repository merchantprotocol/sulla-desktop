// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

export interface QueuedAgentTaskIdentity { jobId: string; taskIndex: number; createdAt: number }

/** Projects stable 1-based positions from the registry's durable admission queue ordering. */
export class AgentQueuePositionProjector {
  project(entries: QueuedAgentTaskIdentity[]): Map<string, number> {
    const ordered = [...entries].sort((left, right) => left.createdAt - right.createdAt
      || left.taskIndex - right.taskIndex || left.jobId.localeCompare(right.jobId));
    return new Map(ordered.map((entry, index) => [`${ entry.jobId }#${ entry.taskIndex }`, index + 1]));
  }
}
