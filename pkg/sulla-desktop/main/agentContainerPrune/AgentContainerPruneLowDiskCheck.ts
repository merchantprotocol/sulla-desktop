// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DEFAULT_AGENT_CONTAINER_LOW_DISK_TRIGGER_FREE_BYTES } from './AgentContainerPruneConfig';
import type { AgentContainerDiskUsageProbePort } from './AgentContainerPruner';
import type { DiskUsageProbeOutcome, DiskUsageSnapshot } from './AgentContainerPruneTypes';
import type { AgentContainerPruneSettingsPort } from './SettingsDrivenAgentContainerPruner';

export interface PruneLowDiskReading {
  low: boolean;
  /** Smallest free byte count across the VM data disk and the Docker root, when readable. */
  freeBytes?: number;
  usedPercent?: number;
  triggerFreeBytes: number;
  triggerUsedPercent?: number;
}

/** What the prune scheduler asks before it lets wake admission defer a pass. */
export interface PruneLowDiskCheckPort {
  read(): Promise<PruneLowDiskReading>;
}

/**
 * Decides "VM is low on disk" with the same source and thresholds the pruner
 * uses inside a pass (vmData + dockerRoot readings against
 * storage.lowDisk.* settings), so the scheduler can stop wake admission from
 * deferring the cleanup that would free that space.
 */
export class AgentContainerPruneLowDiskCheck implements PruneLowDiskCheckPort {
  constructor(
    private readonly usage: AgentContainerDiskUsageProbePort,
    private readonly settings: () => Promise<AgentContainerPruneSettingsPort>,
    private readonly defaultTriggerFreeBytes = DEFAULT_AGENT_CONTAINER_LOW_DISK_TRIGGER_FREE_BYTES,
  ) {}

  async read(): Promise<PruneLowDiskReading> {
    const [snapshot, thresholds] = await Promise.all([this.usage.read(), this.readThresholds()]);
    const freeBytes = this.vmFreeBytes(snapshot);
    const usedPercent = this.vmUsedPercent(snapshot);
    const underFree = freeBytes !== undefined && freeBytes <= thresholds.triggerFreeBytes;
    const overUsed = thresholds.triggerUsedPercent !== undefined && usedPercent !== undefined && usedPercent >= thresholds.triggerUsedPercent;

    return { low: underFree || overUsed, freeBytes, usedPercent, ...thresholds };
  }

  private async readThresholds(): Promise<{ triggerFreeBytes: number; triggerUsedPercent?: number }> {
    try {
      const lifecycle = (await (await this.settings()).read()).lifecycle;
      const trigger = lifecycle?.lowDiskTriggerFreeBytes;
      return {
        triggerFreeBytes: typeof trigger === 'number' && Number.isFinite(trigger) && trigger > 0 ? trigger : this.defaultTriggerFreeBytes,
        ...(lifecycle?.lowDiskTriggerUsedPercent !== undefined ? { triggerUsedPercent: lifecycle.lowDiskTriggerUsedPercent } : {}),
      };
    } catch {
      return { triggerFreeBytes: this.defaultTriggerFreeBytes };
    }
  }

  private okReadings(snapshot: DiskUsageSnapshot): Extract<DiskUsageProbeOutcome, { ok: true }>[] {
    return [snapshot.vmData, snapshot.dockerRoot]
      .filter((outcome): outcome is Extract<DiskUsageProbeOutcome, { ok: true }> => !!outcome?.ok);
  }

  private vmFreeBytes(snapshot: DiskUsageSnapshot): number | undefined {
    const readings = this.okReadings(snapshot).map(outcome => outcome.reading.freeBytes).filter(value => Number.isSafeInteger(value) && value >= 0);
    return readings.length ? Math.min(...readings) : undefined;
  }

  private vmUsedPercent(snapshot: DiskUsageSnapshot): number | undefined {
    const readings = this.okReadings(snapshot).map(outcome => outcome.reading.usedPercent).filter(value => Number.isFinite(value));
    return readings.length ? Math.max(...readings) : undefined;
  }
}
