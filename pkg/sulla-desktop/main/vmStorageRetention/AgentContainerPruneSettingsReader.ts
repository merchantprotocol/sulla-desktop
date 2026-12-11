// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerLifecycleSettings } from '@pkg/main/agentContainerPrune/AgentContainerLifecycleTypes';

import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';

export interface AgentContainerPruneSettingsView {
  /** storage.maintenance.enabled && storage.dockerPrune.enabled && storage.dockerPrune.finishedAgentContainers */
  enabled: boolean;
  /** storage.dockerPrune.agentContainerRetentionHours in ms. */
  retentionMs: number;
  /** C2/C4/C5/C6 save-then-remove timers (storage.agentLifecycle.* and storage.lowDisk.*). */
  lifecycle: AgentContainerLifecycleSettings;
}

/**
 * Port for the agent-container pruner (S1 owns main/agentContainerPrune/**).
 * The pruner can read the user's toggle and retention from here instead of
 * the environment; this class never touches the pruner itself.
 */
export class AgentContainerPruneSettingsReader {
  constructor(private readonly settings: { read(): Promise<VmStorageMaintenanceSettings> }) {}

  async read(): Promise<AgentContainerPruneSettingsView> {
    const settings = await this.settings.read();
    const values = settings.values;
    return {
      enabled:     values.maintenanceEnabled && values.dockerPruneEnabled && values.finishedAgentContainers,
      retentionMs: settings.agentContainerRetentionMs,
      lifecycle:   {
        enabled:                 settings.agentLifecycleEnabled,
        parkedSaveAfterMs:       settings.parkedSaveAfterMs,
        finishedRetentionMs:     settings.agentContainerRetentionMs,
        stoppedRemoveMs:         settings.stoppedRemoveMs,
        lowDiskTriggerFreeBytes: settings.lowDiskTriggerFreeBytes,
        lowDiskTargetFreeBytes:  settings.lowDiskTargetFreeBytes,
      },
    };
  }
}
