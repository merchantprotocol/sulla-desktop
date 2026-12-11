// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type {
  AgentContainerDependencyReclaimerPort,
  AgentContainerDependencyReclaimResult,
  AgentContainerDependencyReclaimTarget,
} from '@pkg/main/agentContainerPrune/AgentContainerLifecycleTypes';

import type { AgentContainerWorkspaceInfo } from './AgentContainerWorkspaceLocator';
import type { DependencyReclaimWorkspaceGate } from './AgentDependencyIdleReclaimPass';
import type { DependencyReclaimer, DependencyReclaimTarget } from './AgentDependencyReclaimTypes';

/** The locator calls this adapter needs: fresh inspect plus the container -> reclaim target mapping. */
export interface PruneReclaimWorkspaceLocator {
  inspect(nameOrId: string): Promise<AgentContainerWorkspaceInfo | undefined>;
  targetFor(info: AgentContainerWorkspaceInfo): DependencyReclaimTarget | undefined;
}

/**
 * C6 low-disk deps step: lets the prune pass (Story B) drive Story A's reclaimer. Only stopped
 * containers are touched, always under the shared per-hash workspace gate with a fresh re-inspect,
 * so a wake that restarts the container is never raced. No idle cutoff: low disk overrides timers.
 */
export class PruneDependencyReclaimerAdapter implements AgentContainerDependencyReclaimerPort {
  constructor(
    private readonly locator: PruneReclaimWorkspaceLocator,
    private readonly reclaimer: DependencyReclaimer,
    private readonly gate: DependencyReclaimWorkspaceGate,
  ) {}

  async reclaim(target: AgentContainerDependencyReclaimTarget): Promise<AgentContainerDependencyReclaimResult> {
    const attempt = await this.gate.tryRunExclusive(target.persistenceHash ?? target.containerId, async() => {
      const fresh = await this.locator.inspect(target.containerId);
      if (!fresh) return PruneDependencyReclaimerAdapter.skipped('container-disappeared');
      if (fresh.running) return PruneDependencyReclaimerAdapter.skipped('running');
      const reclaimTarget = this.locator.targetFor(fresh);
      if (!reclaimTarget) return PruneDependencyReclaimerAdapter.skipped('no-workspace');
      const result = await this.reclaimer.reclaim(reclaimTarget, {});
      return { bytesFreed: result.bytesFreed, removedPaths: result.removedPaths, ...(result.skippedReason ? { skippedReason: result.skippedReason } : {}) };
    }, 'removal');

    return attempt.ran ? attempt.value : PruneDependencyReclaimerAdapter.skipped('gate-held');
  }

  private static skipped(reason: string): AgentContainerDependencyReclaimResult {
    return { bytesFreed: 0, removedPaths: [], skippedReason: reason };
  }
}
