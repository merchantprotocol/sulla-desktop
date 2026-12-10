// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ProviderCliVersionPruner } from '@pkg/backend/ProviderCliVersionPruner';

import { GuestDirectoryJanitor } from './GuestShellScripts';
import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import { VmRetentionReceipts, type VmRetentionReceipt, type VmRetentionTask, type VmRetentionTaskContext, type VmRetentionTaskSchedule } from './VmStorageRetentionTypes';

const HOUR_MS = 60 * 60 * 1_000;

/** Scheduled wrapper around ProviderCliVersionPruner (selected + one previous per provider). */
export class ProviderCliVersionPruneTask implements VmRetentionTask {
  readonly name = 'provider-cli-versions';
  readonly weight = 'heavy';

  constructor(private readonly pruner: Pick<ProviderCliVersionPruner, 'prune'>) {}

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.enabled, intervalMs: HOUR_MS };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    const results = await this.pruner.prune({ dryRun: context.dryRun });
    const outcomes = results.flatMap(result => result.outcomes);
    const summary = GuestDirectoryJanitor.summarize(outcomes);
    return VmRetentionReceipts.completed(summary.bytes, [
      ...results.map(result => `kept:${ result.provider }:${ result.kept.join(',') || 'none' }${ result.note ? `:${ result.note }` : '' }`),
      ...GuestDirectoryJanitor.notes('provider-cli', outcomes),
    ], context.dryRun);
  }
}
