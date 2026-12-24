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
 * C6 low-disk deps step: lets the prune pass drive the dependency reclaimer. Stopped workspaces are
 * reclaimed under the shared gate; the Yarn-only branch re-inspects a running container and uses
 * the same gate so a wake cannot race its process-aware cache cleanup.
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

  async reclaimYarnCache(target: AgentContainerDependencyReclaimTarget): Promise<AgentContainerDependencyReclaimResult> {
    if (!this.reclaimer.reclaimYarnCache) return PruneDependencyReclaimerAdapter.skipped('not-supported');
    const attempt = await this.gate.tryRunExclusive(target.persistenceHash ?? target.containerId, async() => {
      const fresh = await this.locator.inspect(target.containerId);
      if (!fresh) return PruneDependencyReclaimerAdapter.skipped('container-disappeared');
      if (!fresh.running) return PruneDependencyReclaimerAdapter.skipped('not-running');
      const reclaimTarget = this.locator.targetFor(fresh);
      if (!reclaimTarget || reclaimTarget.kind !== 'container') return PruneDependencyReclaimerAdapter.skipped('no-running-container-target');
      const result = await this.reclaimer.reclaimYarnCache!(reclaimTarget);
      return { bytesFreed: result.bytesFreed, removedPaths: result.removedPaths, ...(result.skippedReason ? { skippedReason: result.skippedReason } : {}) };
    }, 'removal');

    return attempt.ran ? attempt.value : PruneDependencyReclaimerAdapter.skipped('gate-held');
  }

  private static skipped(reason: string): AgentContainerDependencyReclaimResult {
    return { bytesFreed: 0, removedPaths: [], skippedReason: reason };
  }
}
