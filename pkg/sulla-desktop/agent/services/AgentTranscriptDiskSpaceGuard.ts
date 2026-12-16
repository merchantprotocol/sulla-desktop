// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { GuestServiceSecretInstallState } from '@pkg/backend/GuestServiceSecretInstallState';
import { DATA_DISK_MOUNT_PATH, DataDiskHealthParser } from '@pkg/backend/sullaRuntime/DataDiskHealthService';

import type { AgentTranscriptStoragePolicy } from './AgentTranscriptStoragePolicy';

export type TranscriptDiskPressureMode = 'normal' | 'emergency' | 'critical' | 'unknown';

export type TranscriptFreeSpaceReading =
  | { state: 'measured'; totalBytes: number; availableBytes: number }
  | { state: 'unknown' };

export interface TranscriptFreeSpaceProbe {
  read(): Promise<TranscriptFreeSpaceReading>;
}

export interface TranscriptVmGuestCommandPort {
  run(args: string[], timeoutMs: number): Promise<string>;
}

export interface TranscriptStorageGuardLogger {
  warn(message: string, ...args: unknown[]): void;
  error?(message: string, ...args: unknown[]): void;
}

/**
 * Runs guest commands through GuestRuntimeTransport, loaded on first use.
 * The transport pulls in Electron-host modules (bundled seed scripts, app paths),
 * so a static import would drag them into every graph that loads the logger,
 * including the sulla-tools container image.
 */
export class LazyGuestRuntimeCommandPort implements TranscriptVmGuestCommandPort {
  async run(args: string[], timeoutMs: number): Promise<string> {
    const { runGuest } = await import('./GuestRuntimeTransport');

    return runGuest(args, undefined, timeoutMs);
  }
}

/** Measures only the VM filesystem holding PostgreSQL's named Docker volume. */
export class PostgresVolumeFreeSpaceProbe implements TranscriptFreeSpaceProbe {
  private static readonly COMMAND_TIMEOUT_MS = 10_000;
  private readonly parser: Pick<DataDiskHealthParser, 'parseDfOutput'>;

  constructor(
    private readonly guest: TranscriptVmGuestCommandPort = new LazyGuestRuntimeCommandPort(),
    parser = new DataDiskHealthParser(),
    private readonly volumeName = GuestServiceSecretInstallState.POSTGRES_DATA_VOLUME,
  ) {
    this.parser = parser;
  }

  async read(): Promise<TranscriptFreeSpaceReading> {
    try {
      const mountPoint = await this.readPostgresVolumeMountPoint();
      const expectedMountPoint = `/var/lib/docker/volumes/${ this.volumeName }/_data`;
      if (mountPoint !== expectedMountPoint) return { state: 'unknown' };

      // `df` runs inside the VM. Confirm the inspected Postgres volume is on
      // the mounted VM data disk, not merely on any filesystem that happens
      // to contain a Docker path (for example, guest root after mount failure).
      const output = await this.guest.run(
        ['df', '-P', '-k', DATA_DISK_MOUNT_PATH, mountPoint],
        PostgresVolumeFreeSpaceProbe.COMMAND_TIMEOUT_MS,
      );
      const dataDisk = this.readFilesystemEvidence(output, DATA_DISK_MOUNT_PATH);
      const postgresVolume = this.readFilesystemEvidence(output, mountPoint);
      if (!dataDisk || !postgresVolume
        || dataDisk.mountPoint !== DATA_DISK_MOUNT_PATH
        || dataDisk.device !== postgresVolume.device) {
        return { state: 'unknown' };
      }

      return { state: 'measured', totalBytes: postgresVolume.totalBytes, availableBytes: postgresVolume.availableBytes };
    } catch {
      return { state: 'unknown' };
    }
  }

  private async readPostgresVolumeMountPoint(): Promise<string | null> {
    const output = await this.guest.run([
      'docker', 'volume', 'inspect', '--format', '{{.Name}} {{.Mountpoint}}', this.volumeName,
    ], PostgresVolumeFreeSpaceProbe.COMMAND_TIMEOUT_MS);
    const parts = output.trim().split(/\s+/);
    const [volumeName, mountPoint, extra] = parts;
    if (volumeName !== this.volumeName || !mountPoint || extra !== undefined || !/^\/\S+$/.test(mountPoint)) {
      return null;
    }
    return mountPoint;
  }

  private readFilesystemEvidence(
    output: string,
    queriedPath: string,
  ): { device: string; mountPoint: string; totalBytes: number; availableBytes: number } | null {
    const status = this.parser.parseDfOutput(output, queriedPath);
    if (status.state === 'unknown' || status.totalBytes === null || status.freeBytes === null) return null;

    const lines = output.split(/\r?\n/).map(line => line.trim()).filter(Boolean);
    const mountRows = lines.slice(1)
      .map(line => ({ line, mountPoint: line.split(/\s+/).at(-1) ?? '' }))
      .filter(({ mountPoint }) => queriedPath === mountPoint || queriedPath.startsWith(`${ mountPoint }/`))
      .sort((left, right) => right.mountPoint.length - left.mountPoint.length);
    const row = mountRows[0];
    if (!row) return null;

    const columns = row.line.split(/\s+/);
    if (columns.length !== 6 || !columns[0] || columns[5] !== row.mountPoint) return null;
    return {
      device: columns[0],
      mountPoint: row.mountPoint,
      totalBytes: status.totalBytes,
      availableBytes: status.freeBytes,
    };
  }
}

/** Keeps writes flowing on unknown telemetry and only pauses at measured critical pressure. */
export class AgentTranscriptDiskSpaceGuard {
  private static readonly PROBE_CACHE_MS = 15_000;
  private static readonly UNKNOWN_WARNING_INTERVAL_MS = 5 * 60_000;

  private cachedMode: TranscriptDiskPressureMode = 'unknown';
  private lastProbeAt = Number.NEGATIVE_INFINITY;
  private lastUnknownWarningAt = Number.NEGATIVE_INFINITY;
  private criticalPauseActive = false;
  private emergencyPressureActive = false;

  constructor(
    private readonly probe: TranscriptFreeSpaceProbe,
    private readonly policy: AgentTranscriptStoragePolicy,
    private readonly logger: TranscriptStorageGuardLogger,
    private readonly clock: { now(): Date },
  ) {}

  async canIngest(): Promise<boolean> {
    return await this.observe() !== 'critical';
  }

  async observe(): Promise<TranscriptDiskPressureMode> {
    const nowMs = this.clock.now().getTime();
    if (nowMs - this.lastProbeAt < AgentTranscriptDiskSpaceGuard.PROBE_CACHE_MS) return this.cachedMode;
    this.lastProbeAt = nowMs;

    let reading: TranscriptFreeSpaceReading;
    try {
      reading = await this.probe.read();
    } catch {
      reading = { state: 'unknown' };
    }

    if (!this.isMeasuredReading(reading)) {
      this.warnUnknown(nowMs);
      // Do not clear a previously measured critical pause until a measured
      // recovery threshold is crossed; unknown telemetry never escalates.
      this.cachedMode = this.criticalPauseActive ? 'critical' : 'unknown';
      return this.cachedMode;
    }

    const freeBytes = reading.availableBytes;
    if (this.criticalPauseActive && freeBytes < this.policy.criticalDiskResumeBytes) {
      this.cachedMode = 'critical';
      return this.cachedMode;
    }
    if (this.criticalPauseActive) {
      this.criticalPauseActive = false;
      this.logger.warn(`[AgentTranscriptStorage] VM Postgres volume recovered to ${ this.toMiB(freeBytes) } MiB free; resuming transcript inserts from the spool`);
    }

    if (freeBytes < this.policy.criticalDiskFloorBytes) {
      this.criticalPauseActive = true;
      this.emergencyPressureActive = true;
      this.cachedMode = 'critical';
      const warning = `[AgentTranscriptStorage] CRITICAL: VM Postgres volume has ${ this.toMiB(freeBytes) } MiB free; pausing transcript inserts; rows wait in the transcript spool and nothing is dropped.`;
      if (this.logger.error) this.logger.error(warning);
      else this.logger.warn(warning);
      return this.cachedMode;
    }

    if (freeBytes < this.policy.diskFloorBytes) {
      if (!this.emergencyPressureActive) {
        this.logger.warn(`[AgentTranscriptStorage] Low measured VM Postgres volume space (${ this.toMiB(freeBytes) } MiB free); the transcript trim keeps only 3 days of history until space recovers; inserts pause only below the critical floor.`);
      }
      this.emergencyPressureActive = true;
      this.cachedMode = 'emergency';
      return this.cachedMode;
    }

    if (this.emergencyPressureActive) {
      this.emergencyPressureActive = false;
      this.logger.warn(`[AgentTranscriptStorage] VM Postgres volume recovered above its emergency floor (${ this.toMiB(freeBytes) } MiB free); low-space warning cleared`);
    }
    this.cachedMode = 'normal';
    return this.cachedMode;
  }

  isPaused(): boolean {
    return this.criticalPauseActive;
  }

  private isMeasuredReading(reading: TranscriptFreeSpaceReading): reading is Extract<TranscriptFreeSpaceReading, { state: 'measured' }> {
    return Boolean(reading && typeof reading === 'object' && reading.state === 'measured'
      && Number.isSafeInteger(reading.totalBytes) && reading.totalBytes > 0
      && Number.isSafeInteger(reading.availableBytes) && reading.availableBytes >= 0
      && reading.availableBytes <= reading.totalBytes);
  }

  private warnUnknown(nowMs: number): void {
    if (nowMs - this.lastUnknownWarningAt < AgentTranscriptDiskSpaceGuard.UNKNOWN_WARNING_INTERVAL_MS) return;
    this.lastUnknownWarningAt = nowMs;
    this.logger.warn('[AgentTranscriptStorage] VM Postgres volume disk usage is unknown; allowing transcript inserts unless a prior measured critical pause is still active');
  }

  private toMiB(bytes: number): number {
    return Math.floor(bytes / 1024 / 1024);
  }
}
