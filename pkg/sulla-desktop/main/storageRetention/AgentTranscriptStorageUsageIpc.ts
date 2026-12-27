// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MainProcessIpcContext, MainProcessIpcStep } from '@pkg/main/startup/MainProcessIpcContext';
import { AgentTranscriptPartitionRepository } from '@pkg/agent/database/models/AgentTranscriptPartitionRepository';
import { AgentTranscriptStorageSettingsReader } from '@pkg/agent/services/AgentTranscriptStorageSettingsReader';
import {
  AGENT_TRANSCRIPT_STORAGE_USAGE_CHANNEL,
  type AgentTranscriptStorageUsage,
} from '@pkg/shared/storageRetentionSettingsContract';

/** Builds the read-only transcript usage readout from Postgres and the current Settings cap. */
export class AgentTranscriptStorageUsageService {
  constructor(
    private readonly repository: Pick<AgentTranscriptPartitionRepository, 'readUsage'> = new AgentTranscriptPartitionRepository(),
    private readonly settings: Pick<AgentTranscriptStorageSettingsReader, 'read'> = new AgentTranscriptStorageSettingsReader(),
  ) {}

  async getAgentTranscriptStorageUsage(): Promise<AgentTranscriptStorageUsage> {
    const [usage, limits] = await Promise.all([this.repository.readUsage(), this.settings.read()]);
    return {
      totalBytes:        usage.totalBytes,
      rowCount:          usage.rowCount,
      capBytes:          limits.capBytes,
      lastPruneAt:       usage.lastPruneAt,
      lastReturnedBytes: usage.lastReturnedBytes,
    };
  }
}

/** Main-process handler for 'storage-retention:get-agent-transcript-storage-usage' (no arguments, read-only). */
export class AgentTranscriptStorageUsageIpc implements MainProcessIpcStep {
  readonly name = 'agent-transcript-storage-usage';

  constructor(private readonly service: AgentTranscriptStorageUsageService = new AgentTranscriptStorageUsageService()) {}

  async register(context: MainProcessIpcContext): Promise<void> {
    context.ipc.handle(AGENT_TRANSCRIPT_STORAGE_USAGE_CHANNEL, async() => this.service.getAgentTranscriptStorageUsage());
  }
}
