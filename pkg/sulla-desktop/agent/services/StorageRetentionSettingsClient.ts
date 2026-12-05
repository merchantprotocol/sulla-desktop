// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import type {
  StorageRetentionPolicyUpdateInput,
  StorageRetentionPolicyUpdateResult,
  StorageRetentionStatusView,
} from '@pkg/shared/storageRetentionSettingsContract';

export interface StorageRetentionSettingsIpcInvoker {
  invoke(channel: 'storage-retention:get-status'): Promise<StorageRetentionStatusView>;
  invoke(channel: 'storage-retention:update-policy', input: StorageRetentionPolicyUpdateInput): Promise<StorageRetentionPolicyUpdateResult>;
}

/** Typed renderer facade for the two safe, read/update-only retention channels. */
export class StorageRetentionSettingsClient {
  constructor(private readonly ipc: StorageRetentionSettingsIpcInvoker = ipcRenderer as StorageRetentionSettingsIpcInvoker) {}

  getStatus(): Promise<StorageRetentionStatusView> {
    return this.ipc.invoke('storage-retention:get-status');
  }

  updatePolicy(input: StorageRetentionPolicyUpdateInput): Promise<StorageRetentionPolicyUpdateResult> {
    return this.ipc.invoke('storage-retention:update-policy', input);
  }
}
