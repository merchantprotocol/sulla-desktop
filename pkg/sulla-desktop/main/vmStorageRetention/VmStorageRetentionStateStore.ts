// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { VmStorageRetentionPassResult } from './VmStorageRetentionTypes';

export const VM_STORAGE_RETENTION_STATE_FILE = 'vm-storage-retention-state.json';

export interface VmStorageRetentionState {
  version: 1;
  /** Last real (non-dry) completion time per task name, epoch ms. */
  taskLastRunAt: Record<string, number>;
  /** Most recent pass, real or dry run. */
  lastRun: VmStorageRetentionPassResult | null;
}

/** Durable read model in userData: per-task last run times and the last pass result. */
export class VmStorageRetentionStateStore {
  constructor(private readonly filePath: string) {}

  static inDirectory(directory: string): VmStorageRetentionStateStore {
    return new VmStorageRetentionStateStore(path.join(directory, VM_STORAGE_RETENTION_STATE_FILE));
  }

  async read(): Promise<VmStorageRetentionState> {
    try {
      const parsed = JSON.parse(await fs.readFile(this.filePath, 'utf8')) as Partial<VmStorageRetentionState>;
      const taskLastRunAt: Record<string, number> = {};
      if (parsed && typeof parsed.taskLastRunAt === 'object' && parsed.taskLastRunAt) {
        for (const [name, value] of Object.entries(parsed.taskLastRunAt)) {
          if (typeof value === 'number' && Number.isFinite(value)) taskLastRunAt[name] = value;
        }
      }
      return { version: 1, taskLastRunAt, lastRun: parsed?.lastRun && typeof parsed.lastRun === 'object' ? parsed.lastRun : null };
    } catch {
      return { version: 1, taskLastRunAt: {}, lastRun: null };
    }
  }

  async write(state: VmStorageRetentionState, shouldCommit: () => boolean = () => true): Promise<void> {
    const temp = `${ this.filePath }.${ process.pid }.${ randomUUID() }.tmp`;
    await fs.mkdir(path.dirname(this.filePath), { recursive: true });
    try {
      await fs.writeFile(temp, JSON.stringify(state, null, 2), { mode: 0o600 });
      // Check immediately before dispatching rename so a superseded generation cannot publish stale memento state.
      if (!shouldCommit()) return;
      await fs.rename(temp, this.filePath);
    } finally {
      await fs.rm(temp, { force: true }).catch(() => undefined);
    }
  }
}
