// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import {
  AGENT_TRANSCRIPT_STORAGE_USAGE_CHANNEL,
  type AgentTranscriptStorageUsage,
  type StorageRetentionPolicyUpdateInput,
  type StorageRetentionPolicyUpdateResult,
  type StorageRetentionStatusView,
} from '@pkg/shared/storageRetentionSettingsContract';

export { AGENT_TRANSCRIPT_STORAGE_USAGE_CHANNEL };
export type { AgentTranscriptStorageUsage };

export interface StorageRetentionSettingsIpcInvoker {
  invoke(channel: 'storage-retention:get-status'): Promise<StorageRetentionStatusView>;
  invoke(channel: 'storage-retention:update-policy', input: StorageRetentionPolicyUpdateInput): Promise<StorageRetentionPolicyUpdateResult>;
  invoke(channel: typeof AGENT_TRANSCRIPT_STORAGE_USAGE_CHANNEL): Promise<AgentTranscriptStorageUsage>;
}

/** Typed renderer facade for the safe, read/update-only retention channels. */
export class StorageRetentionSettingsClient {
  constructor(private readonly ipc: StorageRetentionSettingsIpcInvoker = ipcRenderer as StorageRetentionSettingsIpcInvoker) {}

  getStatus(): Promise<StorageRetentionStatusView> {
    return this.ipc.invoke('storage-retention:get-status');
  }

  updatePolicy(input: StorageRetentionPolicyUpdateInput): Promise<StorageRetentionPolicyUpdateResult> {
    return this.ipc.invoke('storage-retention:update-policy', input);
  }

  getAgentTranscriptStorageUsage(): Promise<AgentTranscriptStorageUsage> {
    return this.ipc.invoke(AGENT_TRANSCRIPT_STORAGE_USAGE_CHANNEL);
  }
}
