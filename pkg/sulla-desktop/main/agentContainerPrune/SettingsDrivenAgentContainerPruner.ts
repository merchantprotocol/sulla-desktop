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

interface AgentContainerPruneSettingsView {
  enabled: boolean;
  retentionMs: number;
}

/**
 * Applies the user's storage settings to each scheduled prune pass: the
 * on/off toggle and the retention window. An explicit
 * SULLA_AGENT_PRUNE_RETENTION_MS environment override still wins. When the
 * settings can't be read, the last successfully read settings are reused; with
 * none read yet the pass is a dry run (deletion fails closed).
 * When pruning is turned off, the pass runs as a dry run so nothing is removed.
 */
export class SettingsDrivenAgentContainerPruner implements ScheduledAgentContainerPruner {
  private readonly pruners = new Map<number, AgentContainerPruner>();
  private lastSettings?: AgentContainerPruneSettingsView;

  constructor(
    private readonly settings: () => Promise<AgentContainerPruneSettingsPort>,
    private readonly createPruner: (retentionMs: number) => AgentContainerPruner,
    private readonly defaultRetentionMs: number,
    private readonly retentionOverridden: boolean,
    private readonly logger: AgentContainerPruneLogger,
  ) {}

  async runScheduledPass(): Promise<AgentContainerPruneLastResult> {
    const settings = await this.readSettings();
    if (!settings) {
      const pruner = this.prunerFor(this.defaultRetentionMs);
      this.logger.warn('Storage settings for agent-container pruning have never been read; running a dry pass only.');
      return pruner.runManualPass({ dryRun: true });
    }
    const pruner = this.prunerFor(this.retentionOverridden ? this.defaultRetentionMs : settings.retentionMs);
    if (!settings.enabled) {
      this.logger.info('Agent-container pruning is turned off in storage settings; running a dry pass only.');
      return pruner.runManualPass({ dryRun: true });
    }
    return pruner.runScheduledPass();
  }

  /** Fresh settings, else the last good read, else undefined (the caller fails closed). */
  private async readSettings(): Promise<AgentContainerPruneSettingsView | undefined> {
    try {
      const view = await (await this.settings()).read();
      const retentionMs = Number.isFinite(view.retentionMs) && view.retentionMs > 0 ? view.retentionMs : this.defaultRetentionMs;
      this.lastSettings = { enabled: view.enabled !== false, retentionMs };
      return this.lastSettings;
    } catch (error) {
      const fallback = this.lastSettings ? 'reusing the last settings read' : 'no earlier settings; dry pass only';
      this.logger.warn(`Could not read storage settings for agent-container pruning; ${ fallback }: ${ String(error) }`);
      return this.lastSettings;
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
