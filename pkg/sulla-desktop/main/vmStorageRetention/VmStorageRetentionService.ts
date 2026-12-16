// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { AgentContainerPruneSettingsReader } from './AgentContainerPruneSettingsReader';
import { RuntimeBackendPinSource, type RuntimeBackendEvents } from './RuntimeBackendPinSource';
import { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import type { VmStorageRetentionRuntime } from './VmStorageRetentionRuntimeFactory';
import type { VmStorageRetentionPassResult } from './VmStorageRetentionTypes';

export interface VmStorageMaintenanceStatus {
  settings: Record<string, boolean | number>;
  defaults: Record<string, boolean | number>;
  lastRun: VmStorageRetentionPassResult | null;
}

export type VmStorageMaintenanceUpdateResult =
  | { ok: true; status: VmStorageMaintenanceStatus }
  | { ok: false; error: string; status: VmStorageMaintenanceStatus };

/**
 * One owner for the runtime so the lifecycle registration and the IPC bridge
 * share the same scheduler (single-flight) and settings listeners.
 */
export class VmStorageRetentionService {
  readonly pins = new RuntimeBackendPinSource();
  private runtime?: Promise<VmStorageRetentionRuntime>;

  constructor(private readonly createRuntime: (pins: RuntimeBackendPinSource) => Promise<VmStorageRetentionRuntime>) {}

  attachBackendEvents(events: RuntimeBackendEvents): void {
    this.pins.attach(events);
  }

  async start(): Promise<void> {
    await (await this.get()).scheduler.start();
  }

  async stop(): Promise<void> {
    if (!this.runtime) return;
    await (await this.runtime).scheduler.stop();
  }

  async status(): Promise<VmStorageMaintenanceStatus> {
    const runtime = await this.get();
    const [settings, state] = await Promise.all([runtime.settings.read(), runtime.state.read()]);
    return {
      settings: settings.toKeyedRecord(),
      defaults: VmStorageMaintenanceSettings.defaults().toKeyedRecord(),
      lastRun:  state.lastRun,
    };
  }

  async updateSettings(patch: unknown): Promise<VmStorageMaintenanceUpdateResult> {
    const runtime = await this.get();
    try {
      await runtime.settings.update(patch);
      return { ok: true, status: await this.status() };
    } catch (error) {
      return { ok: false, error: error instanceof Error ? error.message : 'invalid-settings', status: await this.status() };
    }
  }

  async runNow(options: { dryRun?: boolean } = {}): Promise<VmStorageRetentionPassResult> {
    return (await this.get()).scheduler.runNow({ dryRun: options.dryRun === true });
  }

  /** For the agent-container pruner (S1): user toggle + retention from settings. */
  async agentContainerPruneSettings(): Promise<AgentContainerPruneSettingsReader> {
    const runtime = await this.get();
    // S7: the pruner's low-disk mode reads this scheduler's pressure tier; no second sampler or timer.
    return new AgentContainerPruneSettingsReader(runtime.settings, () => runtime.scheduler.pressureSnapshot());
  }

  private get(): Promise<VmStorageRetentionRuntime> {
    if (!this.runtime) {
      this.runtime = this.createRuntime(this.pins);
      this.runtime.catch(() => { this.runtime = undefined });
    }
    return this.runtime;
  }
}

/** Process-wide instance; all state lives inside it. */
export const vmStorageRetentionService = new VmStorageRetentionService(async pins => {
  const [{ default: Electron }, { default: Logging }, { VmStorageRetentionRuntimeFactory }] = await Promise.all([
    import('electron'),
    import('@pkg/utils/logging'),
    import('./VmStorageRetentionRuntimeFactory'),
  ]);
  return new VmStorageRetentionRuntimeFactory(Electron.app.getPath('userData'), pins, Logging['vm-storage-retention']).create();
});
