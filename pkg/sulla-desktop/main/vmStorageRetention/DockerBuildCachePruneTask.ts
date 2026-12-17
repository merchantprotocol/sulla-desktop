// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { DockerDiskUsageParser } from '@pkg/main/storageRetentionAdapters/DockerDiskUsageParser';

import type { GuestScriptRunner } from './GuestShellScripts';
import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import { VmRetentionReceipts, type VmRetentionReceipt, type VmRetentionTask, type VmRetentionTaskContext, type VmRetentionTaskSchedule } from './VmStorageRetentionTypes';

/**
 * `docker builder prune --keep-storage <N>` on the daemon's default builder.
 * BuildKit never removes cache records an active build holds.
 */
export class DockerBuildCachePruneTask implements VmRetentionTask {
  readonly name = 'docker-build-cache';
  readonly weight = 'heavy';

  constructor(private readonly scripts: GuestScriptRunner, private readonly sizes = new DockerDiskUsageParser()) {}

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.dockerTaskEnabled('buildCache'), intervalMs: settings.dockerPruneIntervalMs };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    // At the 90% and 95% tiers keep only the pressure floor so the prune frees more.
    const keepBytes = context.settings.buildCacheKeepBytesFor(context.pressure?.tier);
    const keep = String(keepBytes);
    if (context.dryRun) {
      let output: string;
      try {
        output = await this.scripts.run('sulla-vm-build-cache-df', 'timeout 60 docker system df --format "{{.Type}}\\t{{.Size}}\\t{{.Reclaimable}}"', [], 90_000);
      } catch (error) {
        // `docker system df` can fail on a damaged image store; the estimate is then
        // unknown, but the real prune does not depend on it.
        const text = (error instanceof Error ? error.message : String(error)).replace(/\s+/g, ' ').trim().slice(0, 160);
        return VmRetentionReceipts.completed(0, [`build-cache-size-unavailable:${ text || 'unknown-error' }`, `build-cache-keep:${ keep }`], true);
      }
      const row = output.split('\n').map(line => line.split('\t')).find(cols => cols[0] === 'Build Cache');
      const size = row ? this.sizes.parseBytes(row[1] ?? '') ?? 0 : 0;
      const overKeep = Math.max(0, size - keepBytes);
      return VmRetentionReceipts.completed(overKeep, [`build-cache-bytes:${ size }`, `build-cache-keep:${ keep }`], true);
    }
    const script = [
      'set -u',
      'keep="$1"',
      // Newer CLIs call --keep-storage --reserved-space; older ones only know --keep-storage.
      'out=$(timeout 900 docker builder prune --force --reserved-space "$keep" 2>&1) || out=$(timeout 900 docker builder prune --force --keep-storage "$keep" 2>&1) || { echo "prune-failed"; exit 0; }',
      'printf "%s\\n" "$out" | grep -i "total" | tail -n 1',
    ].join('\n');
    const output = await this.scripts.run('sulla-vm-build-cache-prune', script, [keep], 20 * 60_000);
    if (/^prune-failed$/m.test(output)) return VmRetentionReceipts.blocked('build-cache-prune-failed');
    const total = /total(?: reclaimed space)?:\s*([0-9.]+\s*[A-Za-z]*)/i.exec(output);
    const bytes = total ? this.sizes.parseBytes(total[1]) ?? 0 : 0;
    return VmRetentionReceipts.completed(bytes, [`build-cache-keep:${ keep }`]);
  }
}
