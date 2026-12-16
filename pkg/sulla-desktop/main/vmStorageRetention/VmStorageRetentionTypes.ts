// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import type { VmStoragePressureAssessment } from './VmStoragePressurePolicy';

/** Re-read the master maintenance switch before starting a task or mutation. */
export interface VmStorageMutationGuard {
  assertAllowed(): Promise<void>;
}

export class VmStorageMaintenanceDisabledError extends Error {
  constructor() {
    super('VM storage maintenance is disabled.');
    this.name = 'VmStorageMaintenanceDisabledError';
  }
}

export type VmRetentionTaskStatus = 'completed' | 'dry-run' | 'skipped' | 'blocked' | 'failed';

/** What one task did (or, in a dry run, would do) during one pass. */
export interface VmRetentionReceipt {
  status: VmRetentionTaskStatus;
  /** Bytes actually freed, or in a dry run the bytes that would be freed. */
  bytesFreed: number;
  /** Short, path-free reason codes and counts for the summary and the UI. */
  notes: string[];
}

export interface VmRetentionTaskContext {
  dryRun: boolean;
  settings: VmStorageMaintenanceSettings;
  /** Bytes freed by the tasks that already ran in this pass. */
  freedSoFarBytes: number;
  /** True when the pass was started by the user (run now). */
  manual: boolean;
  /** Aborted when maintenance is disabled or the scheduler stops. */
  signal?: AbortSignal;
  /** Re-reads the master setting before an operation that can mutate storage. */
  mutationGuard?: VmStorageMutationGuard;
  /** Most recent typed sample; an unknown reading preserves the last tier without changing it. */
  pressure?: VmStoragePressureAssessment;
}

/** When a task may run. `intervalMs` is measured from the task's last real (non-dry) run. */
export interface VmRetentionTaskSchedule {
  enabled: boolean;
  intervalMs: number;
  /** Optional cadence at any 80/90/95% tier; the tier's run interval applies when this is absent. */
  pressureIntervalMs?: number;
  /** Run regardless of the interval once the pass has freed at least this many bytes. */
  runWhenPassFreedBytes?: number;
}

/**
 * `light` tasks are cheap (small deletes, log rotation) and may run in the
 * first scheduled pass after app start. Anything else is `heavy` (image and
 * build-cache prunes, git repacks, fstrim, large directory deletes) and waits
 * until the scheduler's startup grace has passed.
 */
export type VmRetentionTaskWeight = 'light' | 'heavy';

export interface VmRetentionTask {
  readonly name: string;
  /** Defaults to `heavy` when omitted, so a new task is deferred unless it opts in. */
  readonly weight?: VmRetentionTaskWeight;
  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule;
  run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt>;
}

export interface VmRetentionTaskResult extends VmRetentionReceipt {
  name: string;
  durationMs: number;
}

export interface VmStorageRetentionPassResult {
  startedAt: string;
  finishedAt: string;
  trigger: 'scheduled' | 'manual';
  dryRun: boolean;
  totalBytesFreed: number;
  tasks: VmRetentionTaskResult[];
}

export interface VmStorageRetentionLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

/** One-shot guest shell runner. Implementations run as root in the Sulla VM. */
export interface VmGuestCommandPort {
  run(args: string[], options?: { input?: string; timeoutMs?: number }): Promise<string>;
}

export class VmRetentionReceipts {
  static completed(bytesFreed: number, notes: string[] = [], dryRun = false): VmRetentionReceipt {
    return { status: dryRun ? 'dry-run' : 'completed', bytesFreed: Math.max(0, Math.trunc(bytesFreed) || 0), notes };
  }

  static skipped(note: string): VmRetentionReceipt {
    return { status: 'skipped', bytesFreed: 0, notes: [note] };
  }

  static blocked(note: string, bytesFreed = 0, notes: string[] = []): VmRetentionReceipt {
    return { status: 'blocked', bytesFreed, notes: [note, ...notes] };
  }
}
