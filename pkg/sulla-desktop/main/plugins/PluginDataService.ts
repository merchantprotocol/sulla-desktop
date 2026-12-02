// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PluginChatDataMapper, type ChatInventoryFile } from './PluginChatDataMapper';
import type { PluginThreadProjectionStore } from './PluginThreadProjectionStore';

import type { ResultActivityRecord } from '@pkg/shared/agentResults/AgentResultCard';
import type { AgentStateRow } from '@pkg/shared/agentState/AgentStateSnapshot';
import type { DecisionRecord } from '@pkg/shared/decisions';
import type {
  AgentRow, ArtifactItem, DecisionsList, FileItem, ResultItem,
} from '@pkg/shared/plugins/PluginBridgeProtocol';
import type { PluginNavigateKind } from '@pkg/shared/plugins/PluginHostIpc';

/** Main's authoritative agent snapshot (AgentStateProjector). */
export interface PluginAgentSnapshotSource {
  snapshot(): Promise<{ rows: readonly AgentStateRow[] }>;
}

/** Read-only decision access. Deliberately has no resolve/dismiss: plugins can never decide. */
export interface PluginDecisionSource {
  listForConversation(conversationId: string): Promise<DecisionRecord[]>;
}

export interface PluginResultTrackingSource {
  resultTrackingForParentThread(owner: string): Promise<ResultActivityRecord[]>;
}

/** The Files chat inventory (`/v1/agent-files/query`), as used by `files-ui:chat-inventory`. */
export interface PluginChatFilesSource {
  query(input: { threadId: string; runIds: string[] }): Promise<ChatInventoryFile[]>;
}

export interface PluginDataSources {
  agents:     PluginAgentSnapshotSource;
  decisions:  PluginDecisionSource;
  results:    PluginResultTrackingSource;
  files:      PluginChatFilesSource;
  projection: PluginThreadProjectionStore;
}

/**
 * Serves protocol v1 chat lists for exactly ONE thread: the one main bound to the view. Callers
 * pass the binding's thread id; nothing a plugin sends is ever used to pick the thread.
 */
export class PluginDataService {
  constructor(
    private readonly sources: PluginDataSources,
    private readonly mapper: PluginChatDataMapper = new PluginChatDataMapper(),
  ) {}

  async agents(threadId: string): Promise<AgentRow[]> {
    const { rows } = await this.sources.agents.snapshot();
    return this.mapper.agents(rows, threadId);
  }

  async decisions(threadId: string): Promise<DecisionsList> {
    return this.mapper.decisions(await this.sources.decisions.listForConversation(threadId), threadId);
  }

  async results(threadId: string): Promise<ResultItem[]> {
    const [tracked, snapshot] = await Promise.all([
      this.sources.results.resultTrackingForParentThread(threadId),
      this.sources.agents.snapshot(),
    ]);
    const rows = snapshot.rows.filter(row => row.rootThreadId === threadId);
    return this.mapper.results(this.sources.projection.get(threadId).results, tracked, rows);
  }

  async files(threadId: string): Promise<FileItem[]> {
    const { runIds } = this.sources.projection.get(threadId);
    return this.mapper.files(await this.sources.files.query({ threadId, runIds: [...runIds] }));
  }

  artifacts(threadId: string): ArtifactItem[] {
    return this.sources.projection.get(threadId).artifacts.map(item => ({ ...item }));
  }

  /** True only when `id` is an item of that kind in this thread's own data (navigation guard). */
  async owns(threadId: string, kind: PluginNavigateKind, id: string): Promise<boolean> {
    switch (kind) {
    case 'decision': return (await this.decisions(threadId)).items.some(item => item.id === id);
    case 'artifact': return this.artifacts(threadId).some(item => item.id === id);
    case 'file': return (await this.files(threadId)).some(item => item.id === id);
    case 'message': return (await this.messageIds(threadId)).has(id);
    default: return false;
    }
  }

  private async messageIds(threadId: string): Promise<Set<string>> {
    const [results, agents, decisions] = await Promise.all([this.results(threadId), this.agents(threadId), this.decisions(threadId)]);
    return new Set([...results, ...agents, ...decisions.items].map(item => item.messageId).filter((id): id is string => !!id));
  }
}
