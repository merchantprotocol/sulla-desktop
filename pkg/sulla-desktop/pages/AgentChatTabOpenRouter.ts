// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { BrowserTab } from '@pkg/composables/useBrowserTabs';
import type { AgentStateRow, AgentTaskTabStatus } from '@pkg/shared/agentState/AgentStateSnapshot';
import { AgentTaskTabMetadataProjector } from '@pkg/agent/services/AgentTaskTabMetadataProjector';

export interface AgentChatTabCommand {
  threadId: string;
  agentId: string;
  agentName?: string;
  title?: string;
  parentThreadId?: string;
  parentAgentId?: string;
  parentAgentName?: string;
  contractId: string;
  depth?: number;
  focus?: boolean;
  jobId?: string;
  taskIndex?: number;
  status?: AgentTaskTabStatus;
  finishedAt?: string | null;
  readOnly?: boolean;
  finishNote?: string | null;
}

export interface AgentChatTabOpenPorts {
  tabs(): readonly BrowserTab[];
  createTab(url: string, options: { mode: 'chat'; title: string; agentChat: NonNullable<BrowserTab['agentChat']> }): BrowserTab;
  updateTab(tabId: string, patch: { title?: string; agentChat: NonNullable<BrowserTab['agentChat']> }): void;
  persistThreadId(tabId: string, threadId: string): void;
  focusTab(tabId: string): void;
}

/** Deduplicates concurrent opens, then reuses/focuses the one tab for a task contract. */
export class AgentChatTabOpenRouter {
  private readonly opening = new Map<string, Promise<BrowserTab | null>>();
  private latestStateVersion = -1;

  constructor(private readonly ports: AgentChatTabOpenPorts,
    private readonly metadata: AgentTaskTabMetadataProjector = new AgentTaskTabMetadataProjector()) {}

  open(command: AgentChatTabCommand): Promise<BrowserTab | null> {
    if (!command.threadId?.trim() || !command.agentId?.trim() || !command.contractId?.trim()) return Promise.resolve(null);
    const existingOpen = this.opening.get(command.contractId);
    if (existingOpen) return existingOpen;

    const pending = Promise.resolve().then(() => this.openOrFocus(command));
    this.opening.set(command.contractId, pending);
    void pending.finally(() => {
      if (this.opening.get(command.contractId) === pending) this.opening.delete(command.contractId);
    }).catch(() => undefined);
    return pending;
  }

  updateTaskStates(rows: readonly AgentStateRow[], version?: number): void {
    if (typeof version === 'number') {
      if (version < this.latestStateVersion) return;
      this.latestStateVersion = version;
    }
    for (const tab of this.ports.tabs()) {
      const current = tab.agentChat;
      if (!current?.jobId || current.taskIndex === undefined) continue;
      const row = rows.find(candidate => candidate.jobId === current.jobId && candidate.taskIndex === current.taskIndex);
      if (!row?.taskStatus) continue;
      const projected = this.metadata.project({
        jobId: row.jobId,
        taskIndex: row.taskIndex,
        status: row.taskStatus,
        finishedAt: row.endedAt,
        live: row.canMessage,
      });
      if (current.status === projected.status && current.finishedAt === projected.finishedAt
        && current.readOnly === projected.readOnly && current.finishNote === projected.finishNote) continue;
      this.ports.updateTab(tab.id, { agentChat: { ...current, ...projected } });
    }
  }

  private openOrFocus(command: AgentChatTabCommand): BrowserTab {
    const name = command.agentName?.trim() || command.agentId;
    const contractParts = command.contractId.split('#');
    const isTaskContract = contractParts.length === 2 && contractParts[0].length > 0
      && /^\d+$/.test(contractParts[1]);
    const jobId = command.jobId || (isTaskContract ? contractParts[0] : undefined);
    const parsedTaskIndex = isTaskContract ? Number(contractParts[1]) : undefined;
    const taskIndex = command.taskIndex ?? parsedTaskIndex;
    const hasTaskIdentity = !!jobId && Number.isInteger(taskIndex) && (taskIndex ?? -1) >= 0;
    const metadata = {
      threadId: command.threadId,
      agentId: command.agentId,
      agentName: name,
      parentThreadId: command.parentThreadId || '',
      parentAgentId: command.parentAgentId || '',
      parentAgentName: command.parentAgentName || command.parentAgentId || 'parent agent',
      contractId: command.contractId,
      depth: Number(command.depth) || 1,
      ...(jobId ? { jobId } : {}),
      ...(taskIndex !== undefined ? { taskIndex } : {}),
      ...(command.status || hasTaskIdentity ? { status: command.status || 'running' } : {}),
      finishedAt: command.finishedAt ?? null,
      readOnly: !hasTaskIdentity || command.readOnly === true,
      finishNote: command.finishNote ?? null,
    };
    const existing = this.ports.tabs().find(tab => tab.mode === 'chat' && (
      tab.agentChat?.contractId === command.contractId
      || (hasTaskIdentity && taskIndex === 0 && tab.agentChat?.contractId === jobId)
    ));
    const tab = existing
      ? (this.ports.updateTab(existing.id, { title: command.title?.trim() || name, agentChat: metadata }), existing)
      : this.ports.createTab('about:blank', { mode: 'chat', title: command.title?.trim() || name, agentChat: metadata });

    this.ports.persistThreadId(tab.id, command.threadId);
    if (command.focus === true) this.ports.focusTab(tab.id);
    return tab;
  }
}
