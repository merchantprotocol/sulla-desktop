// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { AgentContainerPruneLogger, AgentContainerPruner } from './AgentContainerPruner';
import type { ScheduledAgentContainerPruner } from './AgentContainerPruneScheduler';
import type { AgentContainerLifecycleSettings } from './AgentContainerLifecycleTypes';
import type { AgentContainerPruneLastResult } from './AgentContainerPruneTypes';

/** The user's storage settings for finished agent containers (storage.dockerPrune.*) and the C7 lifecycle. */
export interface AgentContainerPruneSettingsPort {
  read(): Promise<{ enabled: boolean; retentionMs: number; lifecycle?: AgentContainerLifecycleSettings }>;
}

interface AgentContainerPruneSettingsView {
  enabled: boolean;
  retentionMs: number;
  lifecycle?: AgentContainerLifecycleSettings;
}

/**
 * Applies the user's storage settings to each scheduled prune pass: the
 * on/off toggle and the retention window. An explicit
 * SULLA_AGENT_PRUNE_RETENTION_MS environment override still wins. When the
 * settings can't be read, the last successfully read settings are reused; with
 * none read yet the pass is a dry run (deletion fails closed).
 * When pruning is turned off, the pass runs as a dry run so nothing is removed.
 * The C7 lifecycle settings (parked/finished/stopped timers, low disk) ride on
 * the same read; storage.agentLifecycle.enabled=false keeps the legacy timer.
 */
export class SettingsDrivenAgentContainerPruner implements ScheduledAgentContainerPruner {
  private readonly pruners = new Map<string, AgentContainerPruner>();
  private lastSettings?: AgentContainerPruneSettingsView;

  constructor(
    private readonly settings: () => Promise<AgentContainerPruneSettingsPort>,
    private readonly createPruner: (retentionMs: number, lifecycle?: AgentContainerLifecycleSettings) => AgentContainerPruner,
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
    const retentionMs = this.retentionOverridden ? this.defaultRetentionMs : settings.retentionMs;
    const pruner = this.prunerFor(retentionMs, settings.lifecycle && { ...settings.lifecycle, finishedRetentionMs: retentionMs });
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
      this.lastSettings = { enabled: view.enabled !== false, retentionMs, ...(view.lifecycle ? { lifecycle: view.lifecycle } : {}) };
      return this.lastSettings;
    } catch (error) {
      const fallback = this.lastSettings ? 'reusing the last settings read' : 'no earlier settings; dry pass only';
      this.logger.warn(`Could not read storage settings for agent-container pruning; ${ fallback }: ${ String(error) }`);
      return this.lastSettings;
    }
  }

  private prunerFor(retentionMs: number, lifecycle?: AgentContainerLifecycleSettings): AgentContainerPruner {
    const key = JSON.stringify([retentionMs, lifecycle ?? null]);
    let pruner = this.pruners.get(key);
    if (!pruner) {
      pruner = this.createPruner(retentionMs, lifecycle);
      this.pruners.clear();
      this.pruners.set(key, pruner);
    }
    return pruner;
  }
}
