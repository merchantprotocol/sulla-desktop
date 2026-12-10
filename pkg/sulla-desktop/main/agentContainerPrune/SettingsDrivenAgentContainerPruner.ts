// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerPruneLogger, AgentContainerPruner } from './AgentContainerPruner';
import type { ScheduledAgentContainerPruner } from './AgentContainerPruneScheduler';
import type { AgentContainerPruneLastResult } from './AgentContainerPruneTypes';

/** The user's storage settings for finished agent containers (storage.dockerPrune.*). */
export interface AgentContainerPruneSettingsPort {
  read(): Promise<{ enabled: boolean; retentionMs: number }>;
}

/**
 * Applies the user's storage settings to each scheduled prune pass: the
 * on/off toggle and the retention window. An explicit
 * SULLA_AGENT_PRUNE_RETENTION_MS environment override still wins. When the
 * settings can't be read, the pass runs with the built-in defaults.
 * When pruning is turned off, the pass runs as a dry run so nothing is removed.
 */
export class SettingsDrivenAgentContainerPruner implements ScheduledAgentContainerPruner {
  private readonly pruners = new Map<number, AgentContainerPruner>();

  constructor(
    private readonly settings: () => Promise<AgentContainerPruneSettingsPort>,
    private readonly createPruner: (retentionMs: number) => AgentContainerPruner,
    private readonly defaultRetentionMs: number,
    private readonly retentionOverridden: boolean,
    private readonly logger: AgentContainerPruneLogger,
  ) {}

  async runScheduledPass(): Promise<AgentContainerPruneLastResult> {
    const { enabled, retentionMs } = await this.readSettings();
    const pruner = this.prunerFor(this.retentionOverridden ? this.defaultRetentionMs : retentionMs);
    if (!enabled) {
      this.logger.info('Agent-container pruning is turned off in storage settings; running a dry pass only.');
      return pruner.runManualPass({ dryRun: true });
    }
    return pruner.runScheduledPass();
  }

  private async readSettings(): Promise<{ enabled: boolean; retentionMs: number }> {
    try {
      const view = await (await this.settings()).read();
      const retentionMs = Number.isFinite(view.retentionMs) && view.retentionMs > 0 ? view.retentionMs : this.defaultRetentionMs;
      return { enabled: view.enabled !== false, retentionMs };
    } catch (error) {
      this.logger.warn(`Could not read storage settings for agent-container pruning; using defaults: ${ String(error) }`);
      return { enabled: true, retentionMs: this.defaultRetentionMs };
    }
  }

  private prunerFor(retentionMs: number): AgentContainerPruner {
    let pruner = this.pruners.get(retentionMs);
    if (!pruner) {
      pruner = this.createPruner(retentionMs);
      this.pruners.clear();
      this.pruners.set(retentionMs, pruner);
    }
    return pruner;
  }
}
