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
 * Only a running or `exited` newer generation with a container-local-v1
 * workspace and a capability jti counts: recovery skips anything else and
 * would still resume the older container, so those never supersede it.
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
    return this.supersedingContainer(container)?.name;
  }

  /** The newer generation that replaced this container, as seen when the index was built. */
  supersedingContainer(container: AgentContainerInventoryItem): AgentContainerInventoryItem | undefined {
    const key = AgentContainerSupersessionIndex.keyOf(container);
    const createdAtMs = container.createdAtMs;
    if (!key || createdAtMs === null || !Number.isFinite(createdAtMs)) return undefined;
    return (this.generations.get(key) ?? []).find(other => other.id !== container.id &&
      other.createdAtMs !== null && Number.isFinite(other.createdAtMs) && other.createdAtMs > createdAtMs &&
      AgentContainerSupersessionIndex.canSupersede(other));
  }

  /**
   * Only a generation recovery could actually resume replaces an older one: running or exited,
   * container-local-v1 workspace and a capability jti (AgentContainerWorkspaceRecovery.find).
   */
  static canSupersede(container: AgentContainerInventoryItem): boolean {
    const labels = container.labels;
    return (container.running || container.status === 'exited') &&
      labels['com.sulla.workspace-mode'] === 'container-local-v1' && Boolean(labels['com.sulla.capability-jti']);
  }

  /**
   * Same identity AgentContainerWorkspaceRecovery.matchesIdentity uses: job, task, thread, launch
   * kind, subject, device, agent and org. Unlabelled = no key.
   */
  private static keyOf(container: AgentContainerInventoryItem): string | undefined {
    const labels = container.labels;
    const jobId = labels['com.sulla.job-id'];
    const taskIndex = labels['com.sulla.task-index'];
    if (labels['com.sulla.workload'] !== 'agent' || !container.name.startsWith('sulla-agent-')) return undefined;
    if (!jobId || taskIndex === undefined || !/^\d+$/.test(taskIndex)) return undefined;

    return JSON.stringify([
      jobId, taskIndex, labels['com.sulla.thread-id'] ?? '', labels['com.sulla.launch-kind'] ?? '',
      labels['com.sulla.subject'] ?? '', labels['com.sulla.device-id'] ?? '', labels['com.sulla.agent-id'] ?? '', labels['com.sulla.org-id'] ?? '',
    ]);
  }
}
