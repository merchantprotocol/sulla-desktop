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

/** Read-only agent transcript usage readout (`getAgentTranscriptStorageUsage`, owned by the main process). */
export interface AgentTranscriptStorageUsage {
  totalBytes:        number;
  rowCount:          number;
  capBytes:          number | null;
  lastPruneAt:       string | null;
  lastReturnedBytes: number;
}

/** Read-only agent transcript usage channel served next to the retention status. */
export const AGENT_TRANSCRIPT_STORAGE_USAGE_CHANNEL = 'storage-retention:get-agent-transcript-storage-usage';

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
