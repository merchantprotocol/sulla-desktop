// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import mainEvents from '@pkg/main/mainEvents';
import type { MainProcessIpcContext, MainProcessIpcStep } from '@pkg/main/startup/MainProcessIpcContext';

import { vmStorageRetentionService, type VmStorageRetentionService } from './VmStorageRetentionService';

/**
 * Settings bridge for scheduled VM storage maintenance, beside the existing
 * storage-retention:get-status / update-policy channels (whose per-category
 * limit contract cannot carry these switches and intervals).
 */
export class VmStorageRetentionIpc implements MainProcessIpcStep {
  readonly name = 'vm-storage-retention';

  constructor(
    private readonly service: VmStorageRetentionService = vmStorageRetentionService,
    private readonly events: Parameters<VmStorageRetentionService['attachBackendEvents']>[0] = mainEvents,
  ) {}

  async register(context: MainProcessIpcContext): Promise<void> {
    // Registered early in startup so the runtime backend's first state event is captured.
    this.service.attachBackendEvents(this.events);
    context.ipc.handle('storage-retention:maintenance-status', async() => this.service.status());
    context.ipc.handle('storage-retention:maintenance-update', async(_event: unknown, patch: unknown) => this.service.updateSettings(patch));
    context.ipc.handle('storage-retention:maintenance-run', async(_event: unknown, options?: { dryRun?: boolean }) => this.service.runNow({ dryRun: options?.dryRun === true }));
  }
}
