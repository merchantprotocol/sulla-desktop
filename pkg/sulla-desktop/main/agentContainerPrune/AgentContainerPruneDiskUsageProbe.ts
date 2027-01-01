// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'node:path';
import { statfsSync } from 'node:fs';

import { DataDiskHealthParser, DataDiskHealthService } from '@pkg/backend/sullaRuntime/DataDiskHealthService';
import type { execOptions, VMExecutor } from '@pkg/backend/backend';

import type { AgentContainerDockerCommandPort } from './AgentContainerInventory';
import type { DiskUsageProbeOutcome, DiskUsageReading, DiskUsageSnapshot } from './AgentContainerPruneTypes';

export interface VmDiskUsageReadings {
  vmData: DiskUsageProbeOutcome;
  dockerRoot: DiskUsageProbeOutcome;
}

export interface VmDiskUsageProbePort {
  read(): Promise<VmDiskUsageReadings>;
}

export interface GuestRuntimeCommandPort {
  run(args: string[], timeoutMs?: number): Promise<string>;
}

export interface MacDataVolumeDiskUsageProbePort {
  read(): Promise<DiskUsageProbeOutcome>;
}

/** Reuses the existing data-disk health reader plus its strict df parser for Docker's data-root. */
export class VmAgentContainerDiskUsageProbe implements VmDiskUsageProbePort {
  constructor(
    private readonly guest: GuestRuntimeCommandPort,
    private readonly dataDiskHealth: Pick<DataDiskHealthService, 'read'>,
    private readonly parser = new DataDiskHealthParser(),
  ) {}

  async read(): Promise<VmDiskUsageReadings> {
    const [vmData, dockerRoot] = await Promise.all([
      this.readDataDisk(),
      this.readDockerRoot(),
    ]);

    return { vmData, dockerRoot };
  }

  private async readDataDisk(): Promise<DiskUsageProbeOutcome> {
    try {
      const status = await this.dataDiskHealth.read();
      if (status.state === 'unknown' || status.totalBytes === null || status.freeBytes === null) {
        return { ok: false, error: 'DataDiskHealthService returned unknown usage for /mnt/data' };
      }

      return AgentContainerDiskUsageProbe.outcomeFromBytes(status.totalBytes, status.freeBytes);
    } catch (error) {
      return { ok: false, error: `VM data-disk probe failed: ${ String(error) }` };
    }
  }

  private async readDockerRoot(): Promise<DiskUsageProbeOutcome> {
    try {
      const dockerRoot = (await this.guest.run(['docker', 'info', '-f', '{{.DockerRootDir}}'])).trim();
      if (!path.posix.isAbsolute(dockerRoot) || dockerRoot !== path.posix.normalize(dockerRoot) || /[\r\n\0\s]/.test(dockerRoot)) {
        return { ok: false, error: 'Docker reported an invalid data-root path' };
      }
      const output = await this.guest.run(['df', '-P', '-k', dockerRoot]);
      const status = this.parser.parseDfOutput(output, dockerRoot);
      if (status.state === 'unknown' || status.totalBytes === null || status.freeBytes === null) {
        return { ok: false, error: 'Docker data-root filesystem df output was invalid' };
      }

      return AgentContainerDiskUsageProbe.outcomeFromBytes(status.totalBytes, status.freeBytes);
    } catch (error) {
      return { ok: false, error: `Docker data-root probe failed: ${ String(error) }` };
    }
  }
}

export interface StatfsReading {
  blocks: number;
  bavail: number;
  bsize: number;
}

export type StatfsReader = (path: string) => StatfsReading;

/** Reads the host volume that contains Electron userData (normally /System/Volumes/Data on macOS). */
export class MacDataVolumeDiskUsageProbe implements MacDataVolumeDiskUsageProbePort {
  constructor(
    private readonly userDataPath: () => string,
    private readonly readStatfs: StatfsReader = pathValue => statfsSync(pathValue),
  ) {}

  async read(): Promise<DiskUsageProbeOutcome> {
    try {
      const stats = this.readStatfs(this.userDataPath());
      if (![stats.blocks, stats.bavail, stats.bsize].every(value => Number.isFinite(value) && Number.isSafeInteger(value)) ||
        stats.blocks <= 0 || stats.bavail < 0 || stats.bavail > stats.blocks || stats.bsize <= 0) {
        return { ok: false, error: 'Host data-volume statfs returned an invalid capacity' };
      }
      const totalBytes = stats.blocks * stats.bsize;
      const freeBytes = stats.bavail * stats.bsize;

      return AgentContainerDiskUsageProbe.outcomeFromBytes(totalBytes, freeBytes);
    } catch (error) {
      return { ok: false, error: `Host data-volume statfs failed: ${ String(error) }` };
    }
  }
}

/** Combines the VM's Docker/data-root readings with the host data volume. */
export class AgentContainerDiskUsageProbe {
  constructor(
    private readonly vmProbe: VmDiskUsageProbePort,
    private readonly macProbe: MacDataVolumeDiskUsageProbePort,
  ) {}

  async read(simulateUsagePercent?: number): Promise<DiskUsageSnapshot> {
    if (simulateUsagePercent !== undefined) return this.simulatedReadings(simulateUsagePercent);

    const [vm, macData] = await Promise.all([this.vmProbe.read(), this.macProbe.read()]);

    return { ...vm, macData };
  }

  private simulatedReadings(usedPercent: number): DiskUsageSnapshot {
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) {
      const invalid = { ok: false as const, error: `Invalid simulated disk usage percentage: ${ String(usedPercent) }` };

      return { vmData: invalid, dockerRoot: invalid, macData: invalid, simulated: true, simulatedUsagePercent: usedPercent };
    }
    const totalBytes = 1_000_000_000_000;
    const reading = AgentContainerDiskUsageProbe.makeReading(totalBytes, Math.floor(totalBytes * (1 - usedPercent / 100)));
    if (!reading) {
      const invalid = { ok: false as const, error: 'Simulated disk usage could not produce a valid reading' };

      return { vmData: invalid, dockerRoot: invalid, macData: invalid, simulated: true, simulatedUsagePercent: usedPercent };
    }
    const valid = { ok: true as const, reading };

    return { vmData: valid, dockerRoot: valid, macData: valid, simulated: true, simulatedUsagePercent: usedPercent };
  }

  static outcomeFromBytes(totalBytes: number, freeBytes: number): DiskUsageProbeOutcome {
    const reading = AgentContainerDiskUsageProbe.makeReading(totalBytes, freeBytes);

    return reading ? { ok: true, reading } : { ok: false, error: 'Disk usage returned a nonsensical capacity or percentage' };
  }

  private static makeReading(totalBytes: number, freeBytes: number): DiskUsageReading | undefined {
    if (!Number.isFinite(totalBytes) || !Number.isSafeInteger(totalBytes) || totalBytes <= 0 ||
      !Number.isFinite(freeBytes) || !Number.isSafeInteger(freeBytes) || freeBytes < 0 || freeBytes > totalBytes) {
      return undefined;
    }
    const usedPercent = (totalBytes - freeBytes) / totalBytes * 100;
    if (!Number.isFinite(usedPercent) || usedPercent < 0 || usedPercent > 100) return undefined;

    return { usedPercent, totalBytes, freeBytes };
  }
}

/** Narrow adapter for the VM's Docker CLI path. The caller supplies GuestRuntimeTransport.runGuest. */
export class GuestDockerCommandRunner implements AgentContainerDockerCommandPort {
  constructor(private readonly runGuestCommand: (args: string[]) => Promise<string>) {}

  run(args: string[]): Promise<string> {
    return this.runGuestCommand(['docker', ...args]);
  }
}

/** Presents runGuest to DataDiskHealthService as the existing VMExecutor seam. */
export class GuestVmExecutorAdapter implements Pick<VMExecutor, 'execCommand'> {
  constructor(private readonly runGuestCommand: (args: string[]) => Promise<string>) {}

  execCommand(...command: string[]): Promise<void>;
  execCommand(options: execOptions, ...command: string[]): Promise<void>;
  execCommand(options: execOptions & { capture: true }, ...command: string[]): Promise<string>;
  async execCommand(
    optionsOrCommand: string | (execOptions & { capture?: boolean }),
    ...command: string[]
  ): Promise<void | string> {
    const capture = typeof optionsOrCommand === 'object' && optionsOrCommand.capture === true;
    const args = typeof optionsOrCommand === 'string' ? [optionsOrCommand, ...command] : command;
    const output = await this.runGuestCommand(args);

    return capture ? output : undefined;
  }
}
