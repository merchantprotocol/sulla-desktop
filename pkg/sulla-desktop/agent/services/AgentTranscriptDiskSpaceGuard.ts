// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { statfs } from 'node:fs/promises';

import type { AgentTranscriptStoragePolicy } from './AgentTranscriptStoragePolicy';

export interface TranscriptFreeSpaceProbe {
  availableBytes(): Promise<number>;
}

export interface TranscriptStorageGuardLogger {
  warn(message: string, ...args: unknown[]): void;
}

/** Checks the Postgres/VM data volume without reading any data files. */
export class SystemTranscriptFreeSpaceProbe implements TranscriptFreeSpaceProbe {
  constructor(private readonly directories: string[]) {}

  async availableBytes(): Promise<number> {
    let lastError: unknown;
    for (const directory of this.directories) {
      try {
        const stats = await statfs(directory);
        return Number(stats.bavail) * Number(stats.bsize);
      } catch (error) {
        lastError = error;
      }
    }
    throw lastError ?? new Error('No transcript storage volume is available to inspect');
  }
}

/** One warning per low-space episode; resume only after the hysteresis threshold is crossed. */
export class AgentTranscriptDiskSpaceGuard {
  private paused = false;

  constructor(
    private readonly probe: TranscriptFreeSpaceProbe,
    private readonly policy: AgentTranscriptStoragePolicy,
    private readonly logger: TranscriptStorageGuardLogger,
  ) {}

  async canIngest(): Promise<boolean> {
    let availableBytes: number;
    let probeFailed = false;
    try {
      availableBytes = await this.probe.availableBytes();
    } catch {
      availableBytes = 0;
      probeFailed = true;
    }

    if (this.paused) {
      if (availableBytes < this.policy.diskResumeBytes) return false;
      this.paused = false;
      this.logger.warn(`[AgentTranscriptStorage] disk guard resumed at ${ Math.floor(availableBytes / 1024 / 1024) } MiB free`);
      return true;
    }

    if (availableBytes < this.policy.diskFloorBytes) {
      this.paused = true;
      const available = probeFailed
        ? 'disk-space probe failed'
        : `${ Math.floor(availableBytes / 1024 / 1024) } MiB free`;
      this.logger.warn(`[AgentTranscriptStorage] ingestion paused: ${ available }; floor is ${ Math.floor(this.policy.diskFloorBytes / 1024 / 1024) } MiB`);
      return false;
    }
    return true;
  }

  isPaused(): boolean {
    return this.paused;
  }
}
