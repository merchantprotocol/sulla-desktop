// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerInventoryItem } from './AgentContainerPruneTypes';

/**
 * Finds exited agent-container generations that a newer generation of the same
 * job task (or chat thread) has replaced. Every spawn or wake that cannot
 * resume a retained container creates a new `sulla-agent-<job>-<task>-<gen>`
 * beside the old one, and AgentContainerWorkspaceRecovery only ever resumes the
 * newest exited generation, so an older generation is never started again.
 *
 * Only a running or `exited` newer generation counts: recovery skips a
 * never-started (`created`) or `dead` one and would still resume the older
 * container, so those never supersede it.
 */
export class AgentContainerSupersessionIndex {
  private readonly generations = new Map<string, AgentContainerInventoryItem[]>();

  constructor(inventory: readonly AgentContainerInventoryItem[]) {
    for (const container of inventory) {
      const key = AgentContainerSupersessionIndex.keyOf(container);
      if (!key) continue;
      const list = this.generations.get(key) ?? [];
      list.push(container);
      this.generations.set(key, list);
    }
  }

  /** The name of a newer generation that replaced this container, or undefined. */
  supersededBy(container: AgentContainerInventoryItem): string | undefined {
    const key = AgentContainerSupersessionIndex.keyOf(container);
    const createdAtMs = container.createdAtMs;
    if (!key || createdAtMs === null || !Number.isFinite(createdAtMs)) return undefined;
    const newer = (this.generations.get(key) ?? []).find(other => other.id !== container.id &&
      other.createdAtMs !== null && Number.isFinite(other.createdAtMs) && other.createdAtMs > createdAtMs &&
      (other.running || other.status === 'exited'));

    return newer?.name;
  }

  /** Same identity the recovery matches on: job, task, thread and launch kind. Unlabelled = no key. */
  private static keyOf(container: AgentContainerInventoryItem): string | undefined {
    const labels = container.labels;
    const jobId = labels['com.sulla.job-id'];
    const taskIndex = labels['com.sulla.task-index'];
    if (labels['com.sulla.workload'] !== 'agent' || !container.name.startsWith('sulla-agent-')) return undefined;
    if (!jobId || taskIndex === undefined || !/^\d+$/.test(taskIndex)) return undefined;

    return JSON.stringify([jobId, taskIndex, labels['com.sulla.thread-id'] ?? '', labels['com.sulla.launch-kind'] ?? '']);
  }
}
