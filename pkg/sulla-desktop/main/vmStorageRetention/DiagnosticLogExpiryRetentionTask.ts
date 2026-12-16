// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { DiagnosticLogExpiryReceipt, DiagnosticLogExpiryRequest } from '@pkg/utils/DiagnosticLogExpiryTask';

import type { VmStorageMaintenanceSettings } from './VmStorageMaintenanceSettings';
import type {
  VmRetentionReceipt,
  VmRetentionTask,
  VmRetentionTaskContext,
  VmRetentionTaskSchedule,
} from './VmStorageRetentionTypes';

/** The S5 expiry port this task drives; `DiagnosticLogExpiryTask` implements it. */
export interface DiagnosticLogExpiryPort {
  expire(request: DiagnosticLogExpiryRequest): Promise<DiagnosticLogExpiryReceipt>;
}

/**
 * S5: keeps application logs inside their age and size budget (default
 * 14 days / 512 MiB). Conversation transcripts and per-conversation logs are
 * never touched: they have no retention and live where the user chooses.
 * Runs on the one existing VM storage maintenance timer; it has no timer of
 * its own. Every unlink re-checks the master switch and the pass's abort
 * signal, so turning maintenance off stops it mid-pass.
 */
export class DiagnosticLogExpiryRetentionTask implements VmRetentionTask {
  readonly name = 'diagnostic-log-expiry';
  readonly weight = 'light';

  constructor(private readonly expiry: DiagnosticLogExpiryPort) {}

  schedule(settings: VmStorageMaintenanceSettings): VmRetentionTaskSchedule {
    return { enabled: settings.diagnosticLogsEnabled, intervalMs: settings.diagnosticLogsIntervalMs };
  }

  async run(context: VmRetentionTaskContext): Promise<VmRetentionReceipt> {
    const receipt = await this.expiry.expire({
      dryRun: context.dryRun,
      policy: context.settings.diagnosticLogBudgets(),
      enabled: async() => {
        if (context.signal?.aborted) return false;
        await context.mutationGuard?.assertAllowed();
        return !context.signal?.aborted;
      },
    });
    return { status: receipt.status, bytesFreed: receipt.bytesFreed, notes: receipt.notes };
  }
}
