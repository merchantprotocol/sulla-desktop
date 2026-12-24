// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { SharedWorkspaceLayout } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceLayout';
import type { WorkspaceGuestCommands } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceTypes';

export interface DiskSnapshot {
  /** `du -sk -x` of the guest workspace root (checkout, worktrees, state); hard links counted once. */
  workspaceRootBytes:  number;
  /** The workspace container's writable layer (`docker inspect --size` SizeRw). */
  containerLayerBytes: number;
  /** The shared package store volume. */
  storeVolumeBytes:    number;
  /** Sum of the three: what W3 compares before/after. */
  totalBytes:          number;
  /** df "used" on the data disk; advisory only (other agents write too). */
  dataDiskUsedBytes:   number;
}

/**
 * Measures the disk one shared workspace really occupies. Every number is a
 * direct kernel/Docker reading (du, docker inspect --size, df), not an
 * estimate, so "MB per extra agent" is the measured delta divided by N.
 */
export class WorkspaceDiskProbe {
  constructor(private readonly guest: WorkspaceGuestCommands, private readonly dataPath = '/mnt/data') {}

  async snapshot(layout: SharedWorkspaceLayout, storeVolume: string): Promise<DiskSnapshot> {
    // Flush dirty pages so du sees what git just wrote.
    await this.guest.run(['sync']).catch(() => undefined);
    const root = await this.duBytes(layout.root);
    const layer = Number((await this.guest.run(['docker', 'inspect', '--size', '-f', '{{.SizeRw}}', layout.containerName], undefined, 120_000).catch(() => '0')).trim()) || 0;
    const mount = (await this.guest.run(['docker', 'volume', 'inspect', '-f', '{{.Mountpoint}}', storeVolume]).catch(() => '')).trim();
    const store = mount ? await this.duBytes(mount) : 0;
    const df = (await this.guest.run(['df', '-Pk', this.dataPath])).trim().split('\n')[1]?.trim().split(/\s+/) ?? [];
    return {
      workspaceRootBytes:  root,
      containerLayerBytes: layer,
      storeVolumeBytes:    store,
      totalBytes:          root + layer + store,
      dataDiskUsedBytes:   Number(df[2] ?? 0) * 1024,
    };
  }

  /** Disk of per-agent sandbox containers (writable layers) for the given jobs, for W8/W3 in sandboxed mode. */
  async sandboxLayers(jobIds: string[]): Promise<{ containers: number; bytes: number }> {
    let containers = 0;
    let bytes = 0;
    for (const jobId of jobIds) {
      const names = (await this.guest.run(['docker', 'ps', '-a', '--filter', `label=com.sulla.job-id=${ jobId }`, '--format', '{{.Names}}'])).trim().split('\n').filter(Boolean);
      for (const name of names) {
        containers++;
        bytes += Number((await this.guest.run(['docker', 'inspect', '--size', '-f', '{{.SizeRw}}', name], undefined, 120_000).catch(() => '0')).trim()) || 0;
      }
    }
    return { containers, bytes };
  }

  private async duBytes(target: string): Promise<number> {
    const out = await this.guest.run(['sh', '-c', '[ -e "$1" ] || { echo 0; exit 0; }; du -sxk "$1" | cut -f1', 'sulla-acceptance-du', target], undefined, 10 * 60_000);
    return (Number(out.trim()) || 0) * 1024;
  }
}
