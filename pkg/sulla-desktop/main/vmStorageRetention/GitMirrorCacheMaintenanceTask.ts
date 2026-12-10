// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { GitMirrorMaintenanceResult } from '@pkg/agent/services/gitCache/GitMirrorCache';

import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import { VmRetentionReceipts, type VmRetentionReceipt, type VmRetentionTask, type VmRetentionTaskContext, type VmRetentionTaskSchedule } from './VmStorageRetentionTypes';

export interface GitMirrorMaintainer {
  maintain(options: { dryRun?: boolean }): Promise<GitMirrorMaintenanceResult[]>;
}

const HOUR_MS = 60 * 60 * 1_000;

/** Consolidates git-cache packs. Never prunes objects and never evicts (eviction is unprovable; reported only). */
export class GitMirrorCacheMaintenanceTask implements VmRetentionTask {
  readonly name = 'git-mirror-cache';
  readonly weight = 'heavy';

  constructor(private readonly cache: GitMirrorMaintainer) {}

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.enabled, intervalMs: HOUR_MS };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    const results = await this.cache.maintain({ dryRun: context.dryRun });
    const freed = results.reduce((sum, item) => sum + Math.max(0, item.bytesBefore - item.bytesAfter), 0);
    const count = (status: GitMirrorMaintenanceResult['status']) => results.filter(item => item.status === status).length;
    const unused = results.filter(item => item.unusedForEvictionWindow).map(item => item.repository);
    return VmRetentionReceipts.completed(freed, [
      `mirrors:${ results.length }`,
      `mirrors-repacked:${ count('repacked') }`,
      `mirrors-consolidated:${ count('already-consolidated') }`,
      ...(count('would-repack') ? [`mirrors-would-repack:${ count('would-repack') }`] : []),
      ...(count('busy') ? [`mirrors-busy-skipped:${ count('busy') }`] : []),
      ...(count('failed') ? [`mirrors-failed:${ count('failed') }`] : []),
      ...unused.map(repository => `mirror-unused-30d-not-evicted:${ repository }`),
    ], context.dryRun);
  }
}
