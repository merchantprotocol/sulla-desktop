// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerWorkspaceInfo } from './AgentContainerWorkspaceLocator';
import type {
  DependencyReclaimClock,
  DependencyReclaimer,
  DependencyReclaimLogger,
  DependencyReclaimResult,
  DependencyReclaimTarget,
} from './AgentDependencyReclaimTypes';
import type { DependencyReclaimSettingsPort } from './ContainerBeforeStopHook';
import { DependencyIdleTracker } from './DependencyIdleTracker';

/** The part of AgentContainerWorkspaceLocator the pass needs. */
export interface AgentContainerWorkspaceInventoryPort {
  listAgentContainers(): Promise<AgentContainerWorkspaceInfo[]>;
  inspect(nameOrId: string): Promise<AgentContainerWorkspaceInfo | undefined>;
  targetFor(info: AgentContainerWorkspaceInfo): DependencyReclaimTarget | undefined;
}

export type DependencyReclaimGateAttempt<T> = { ran: true; value: T } | { ran: false };

/**
 * Per-persistence-hash exclusion with the container remover and the launcher (the shared
 * AgentWorkspaceRemovalGate fits structurally). A stopped container's overlay is only touched while
 * the gate is free, so a wake that starts relaunching it is never raced.
 */
export interface DependencyReclaimWorkspaceGate {
  tryRunExclusive<T>(persistenceHash: string, work: () => Promise<T>, holder?: 'removal'): Promise<DependencyReclaimGateAttempt<T>>;
}

/** Used until the shared removal gate is wired in: no other holder exists, so it always runs. */
export class UncontendedDependencyReclaimGate implements DependencyReclaimWorkspaceGate {
  async tryRunExclusive<T>(_persistenceHash: string, work: () => Promise<T>): Promise<DependencyReclaimGateAttempt<T>> {
    return { ran: true, value: await work() };
  }
}

export interface AgentDependencyIdleReclaimSummary {
  status:     'completed' | 'disabled' | 'failed';
  checked:    number;
  reclaimed:  number;
  bytesFreed: number;
  skipped:    Record<string, number>;
  error?:     string;
}

/**
 * C1: every running or parked (stopped) agent container whose last install/test/build is older than
 * settings.depsIdleMs gets its ignored deps and build output deleted. Containers are handled one at a
 * time; a failure on one never stops the pass. Top-level chats (C8) are included; no container is
 * ever stopped or removed here.
 */
export class AgentDependencyIdleReclaimPass {
  constructor(
    private readonly inventory: AgentContainerWorkspaceInventoryPort,
    private readonly reclaimer: DependencyReclaimer,
    private readonly settings: DependencyReclaimSettingsPort,
    private readonly logger: DependencyReclaimLogger,
    private readonly clock: DependencyReclaimClock = { now: () => Date.now() },
    private readonly gate: DependencyReclaimWorkspaceGate = new UncontendedDependencyReclaimGate(),
    private readonly tracker = new DependencyIdleTracker(),
  ) {}

  async run(): Promise<AgentDependencyIdleReclaimSummary> {
    const summary: AgentDependencyIdleReclaimSummary = { status: 'completed', checked: 0, reclaimed: 0, bytesFreed: 0, skipped: {} };
    const settings = await this.settings.read();
    if (!settings.agentLifecycleEnabled) return { ...summary, status: 'disabled' };
    let containers: AgentContainerWorkspaceInfo[];
    try {
      containers = await this.inventory.listAgentContainers();
    } catch (error) {
      const message = (error as Error)?.message ?? String(error);
      this.logger.warn(`[AgentDependencyReclaim] idle pass could not list agent containers: ${ message }`);
      return { ...summary, status: 'failed', error: message };
    }
    this.tracker.retainOnly(containers.map(item => item.id));
    const runningHashes = new Set(containers.filter(item => item.running && item.persistenceHash).map(item => item.persistenceHash as string));
    for (const container of containers) {
      summary.checked += 1;
      const outcome = await this.reclaimOne(container, settings.depsIdleMs, runningHashes).catch((error): string => {
        this.logger.warn(`[AgentDependencyReclaim] ${ container.name } idle reclaim failed: ${ (error as Error)?.message ?? String(error) }`);
        return 'error';
      });
      if (typeof outcome === 'string') {
        summary.skipped[outcome] = (summary.skipped[outcome] ?? 0) + 1;
      } else {
        summary.reclaimed += outcome.removedPaths.length ? 1 : 0;
        summary.bytesFreed += outcome.bytesFreed;
      }
    }
    return summary;
  }

  /** A result when the reclaim ran, otherwise the reason it did not. */
  private async reclaimOne(container: AgentContainerWorkspaceInfo, idleMs: number, runningHashes: Set<string>): Promise<DependencyReclaimResult | string> {
    const now = this.clock.now();
    const cutoffMs = now - idleMs;
    if (this.tracker.busySince(container.id, cutoffMs)) return 'recently-busy';
    const target = this.inventory.targetFor(container);
    if (!target) return 'no-workspace';
    if (container.running) return this.record(container, await this.reclaimer.reclaim(target, { idleCutoffMs: cutoffMs }), now);
    // Stopped: a running sibling for the same hash owns the workspace now; leave the old layer alone.
    if (container.persistenceHash && runningHashes.has(container.persistenceHash)) return 'superseded';
    const attempt = await this.gate.tryRunExclusive(container.persistenceHash ?? container.id, async() => {
      // A wake may have restarted it since the listing; only a still-stopped layer is safe offline.
      const fresh = await this.inventory.inspect(container.id);
      if (!fresh || fresh.running) return 'restarted';
      return this.reclaimer.reclaim(target, { idleCutoffMs: cutoffMs });
    }, 'removal');
    return attempt.ran ? this.record(container, attempt.value, now) : 'gate-held';
  }

  private record(container: AgentContainerWorkspaceInfo, result: DependencyReclaimResult | string, now: number): DependencyReclaimResult | string {
    if (typeof result === 'string') return result;
    if (result.skippedReason === 'busy') this.tracker.markBusy(container.id, now);
    return result.skippedReason ?? result;
  }
}
