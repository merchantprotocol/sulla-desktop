// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentTaskQueueOrder, type QueuedAgentTaskIdentity } from '../ValueObjects/AgentTaskQueueOrder';
export type { QueuedAgentTaskIdentity } from '../ValueObjects/AgentTaskQueueOrder';

/** Projects stable 1-based positions from the registry's durable admission queue ordering. */
export class AgentQueuePositionProjector {
  constructor(private readonly order = new AgentTaskQueueOrder()) {}

  project(entries: QueuedAgentTaskIdentity[]): Map<string, number> {
    const ordered = this.order.sort(entries);
    return new Map(ordered.map((entry, index) => [`${ entry.jobId }#${ entry.taskIndex }`, index + 1]));
  }
}
