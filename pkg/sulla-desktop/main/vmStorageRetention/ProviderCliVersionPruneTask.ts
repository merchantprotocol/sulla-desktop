// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ProviderCliPruneMutationGuard, ProviderCliVersionPruner } from '@pkg/backend/ProviderCliVersionPruner';

import { GuestDirectoryJanitor } from './GuestShellScripts';
import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import { VmRetentionReceipts, type VmRetentionReceipt, type VmRetentionTask, type VmRetentionTaskContext, type VmRetentionTaskSchedule } from './VmStorageRetentionTypes';

const HOUR_MS = 60 * 60 * 1_000;
const OWNERSHIP_UNAVAILABLE = 'ownership-unavailable:';

/** Scheduled wrapper around ProviderCliVersionPruner (selected + one previous per provider). */
export class ProviderCliVersionPruneTask implements VmRetentionTask {
  readonly name = 'provider-cli-versions';
  readonly weight = 'heavy';

  constructor(private readonly pruner: Pick<ProviderCliVersionPruner, 'prune'> | (() => Promise<Pick<ProviderCliVersionPruner, 'prune'>>)) {}

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.enabled, intervalMs: HOUR_MS };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    const pruner = typeof this.pruner === 'function' ? await this.pruner() : this.pruner;
    const results = await pruner.prune({ dryRun: context.dryRun, mutationGuard: this.passGuard(context) });
    const outcomes = results.flatMap(result => result.outcomes);
    const summary = GuestDirectoryJanitor.summarize(outcomes);
    const notes = [
      ...results.map(result => `kept:${ result.provider }:${ result.kept.join(',') || 'none' }${ result.note ? `:${ result.note }` : '' }`),
      ...GuestDirectoryJanitor.notes('provider-cli', outcomes),
    ];
    // Retaining every version because ownership could not be proven is not a
    // completed prune: report it so the next pass retries and the UI shows it.
    const unavailable = results.map(result => result.note).find(note => note?.startsWith(OWNERSHIP_UNAVAILABLE));
    if (unavailable) return VmRetentionReceipts.blocked(`provider-cli-${ unavailable }`, summary.bytes, notes);
    return VmRetentionReceipts.completed(summary.bytes, notes, context.dryRun);
  }

  private passGuard(context: VmRetentionTaskContext): ProviderCliPruneMutationGuard | undefined {
    const guard = context.mutationGuard;
    if (!guard && !context.signal) return undefined;
    return {
      assertMutationAllowed: async() => {
        if (context.signal?.aborted) return false;
        await guard?.assertAllowed();
        return true;
      },
    };
  }
}
