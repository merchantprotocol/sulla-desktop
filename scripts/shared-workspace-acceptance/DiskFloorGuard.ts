// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { WorkspaceGuestCommands } from '../../pkg/sulla-desktop/agent/services/workspaces/SharedWorkspaceTypes';

export interface DiskReading { path: string; freeBytes: number }

/** Raised instead of measuring when the VM is short on disk; the harness exits without starting anything. */
export class DiskFloorError extends Error {}

/**
 * Refuses to run (and to start each new load level or attach batch) when the
 * VM data disk or Docker's root has less than the floor free. Measurement
 * load must never be what fills Jonathon's disk.
 */
export class DiskFloorGuard {
  private dockerRoot: string | null = null;

  constructor(private readonly guest: WorkspaceGuestCommands, private readonly minFreeBytes: number, private readonly dataPath = '/mnt/data') {}

  async readings(): Promise<DiskReading[]> {
    const unique = [...new Set([this.dataPath, await this.resolveDockerRoot()])];
    const readings: DiskReading[] = [];
    for (const target of unique) {
      // An unreadable path reads as 0 free, so the guard refuses rather than guessing.
      const output = await this.guest.run(['df', '-Pk', target]).catch(() => '');
      const row = output.trim().split('\n')[1]?.trim().split(/\s+/) ?? [];
      readings.push({ path: target, freeBytes: (Number(row[3]) || 0) * 1024 });
    }
    return readings;
  }

  async assertRoom(when: string): Promise<DiskReading[]> {
    const readings = await this.readings();
    const short = readings.find(reading => !(reading.freeBytes >= this.minFreeBytes));
    if (short) {
      throw new DiskFloorError(`Refusing to ${ when }: ${ short.path } has ${ (short.freeBytes / 1e9).toFixed(2) } GB free, floor is ${ (this.minFreeBytes / 1e9).toFixed(2) } GB`);
    }
    return readings;
  }

  private async resolveDockerRoot(): Promise<string> {
    if (this.dockerRoot) return this.dockerRoot;
    const root = (await this.guest.run(['docker', 'info', '-f', '{{.DockerRootDir}}']).catch(() => '')).trim();
    this.dockerRoot = root || '/var/lib/docker';
    return this.dockerRoot;
  }
}
