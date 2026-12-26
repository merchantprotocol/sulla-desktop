// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerLifecycleSettings } from '@pkg/main/agentContainerPrune/AgentContainerLifecycleTypes';
import {
  DEFAULT_AGENT_CONTAINER_LOW_DISK_GRACE_MS,
  DEFAULT_AGENT_CONTAINER_LOW_DISK_USED_PERCENT,
  DEFAULT_AGENT_CONTAINER_RECOVERY_GRACE_MS,
  DEFAULT_AGENT_CONTAINER_SUPERSEDED_GRACE_MS,
  DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS,
} from '@pkg/main/agentContainerPrune/AgentContainerPruneConfig';

import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import type { VmStoragePressureAssessment } from './VmStoragePressurePolicy';

export interface AgentContainerPruneSettingsView {
  /** storage.maintenance.enabled && storage.dockerPrune.enabled && storage.dockerPrune.finishedAgentContainers */
  enabled: boolean;
  /** storage.dockerPrune.agentContainerRetentionHours in ms. */
  retentionMs: number;
  /** C2'/C4' idle-removal settings (storage.agentLifecycle.*, the retention hours and storage.lowDisk.*). */
  lifecycle: AgentContainerLifecycleSettings;
}

/**
 * Port for the agent-container pruner (S1 owns main/agentContainerPrune/**).
 * The pruner can read the user's toggle and retention from here instead of
 * the environment; this class never touches the pruner itself.
 */
export class AgentContainerPruneSettingsReader {
  /**
   * @param pressure The maintenance scheduler's latest pressure assessment
   *   (S7). A measured 95% tier puts the pruner into #3775's low-disk mode;
   *   the pruner's own free-space trigger still applies on its own.
   */
  constructor(
    private readonly settings: { read(): Promise<VmStorageMaintenanceSettings> },
    private readonly pressure?: () => VmStoragePressureAssessment | undefined,
  ) {}

  async read(): Promise<AgentContainerPruneSettingsView> {
    const settings = await this.settings.read();
    const values = settings.values;
    return {
      enabled:     values.maintenanceEnabled && values.dockerPruneEnabled && values.finishedAgentContainers,
      retentionMs: settings.agentContainerRetentionMs,
      lifecycle:   {
        enabled:                 settings.agentLifecycleEnabled,
        idleRetentionMs:         settings.agentContainerRetentionMs,
        lowDiskTriggerFreeBytes: settings.lowDiskTriggerFreeBytes,
        lowDiskTargetFreeBytes:  settings.lowDiskTargetFreeBytes,
        // A terminal job never wakes its container again; never wait longer than the idle retention.
        terminalGraceMs:           Math.min(DEFAULT_AGENT_CONTAINER_TERMINAL_GRACE_MS, settings.agentContainerRetentionMs),
        // Blocked/failed/lost/stopped tasks are recovery sources: hours, not minutes.
        recoveryGraceMs:           Math.min(DEFAULT_AGENT_CONTAINER_RECOVERY_GRACE_MS, settings.agentContainerRetentionMs),
        // Under disk pressure a terminal container must still have been stopped this long.
        lowDiskGraceMs:            Math.min(DEFAULT_AGENT_CONTAINER_LOW_DISK_GRACE_MS, settings.agentContainerRetentionMs),
        supersededGraceMs:         DEFAULT_AGENT_CONTAINER_SUPERSEDED_GRACE_MS,
        lowDiskTriggerUsedPercent: DEFAULT_AGENT_CONTAINER_LOW_DISK_USED_PERCENT,
        ...(this.isPressureLowDisk() ? { pressureLowDisk: true } : {}),
      },
    };
  }

  /** Only a measured tier95 counts; unknown or stale pressure never forces low-disk mode. */
  private isPressureLowDisk(): boolean {
    try {
      const assessment = this.pressure?.();
      return assessment?.status === 'measured' && assessment.tier === 'tier95';
    } catch {
      return false;
    }
  }
}
