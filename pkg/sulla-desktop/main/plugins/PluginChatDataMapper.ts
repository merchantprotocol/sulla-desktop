// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { AgentTreeBuilder } from '@pkg/services/agentState/AgentTreeBuilder';
import { PluginBridgeRedactor } from './PluginBridgeRedactor';
import type { ResultActivityRecord } from '@pkg/shared/agentResults/AgentResultCard';
import type { AgentRowState, AgentStateRow } from '@pkg/shared/agentState/AgentStateSnapshot';
import type { DecisionRecord } from '@pkg/shared/decisions';
import type {
  AgentRow, DecisionItem, DecisionsList, FileItem, PluginAgentStatus, ResultItem,
} from '@pkg/shared/plugins/PluginBridgeProtocol';

/** A Files inventory row as `/v1/agent-files/query` returns it (only the fields we read). */
export interface ChatInventoryFile {
  id?:         unknown;
  path?:       unknown;
  name?:       unknown;
  mime?:       unknown;
  size?:       unknown;
  updated_at?: unknown;
}

/**
 * Maps main-process chat data into the protocol v1 shapes. Output carries no thread ids, file
 * system paths, tokens, payloads or answer data: only the allowlisted fields of each shape.
 */
export class PluginChatDataMapper {
  private static readonly MAX_TEXT = 500;
  private static readonly STATUS: Readonly<Record<AgentRowState, PluginAgentStatus>> = {
    queued:  'running',
    working: 'running',
    quiet:   'running',
    parked:  'parked',
    blocked: 'blocked',
    failed:  'failed',
    lost:    'failed',
    stopped: 'stopped',
    done:    'done',
  };

  private static readonly SETTLED_RESULT = new Set(['completed', 'blocked', 'error', 'failed', 'stopped']);

  constructor(private readonly redactor: PluginBridgeRedactor = new PluginBridgeRedactor()) {}

  /** Agents in the bound chat's tree only (rows whose root thread is that chat), in tree order. */
  agents(rows: readonly AgentStateRow[], threadId: string): AgentRow[] {
    const builder = new AgentTreeBuilder(rows);
    return builder.flatten(builder.forThread(threadId)).map(({ row }) => {
      const agent: AgentRow = {
        id:     row.key,
        label:  this.text(row.label),
        agent:  this.text(row.agentId ?? 'agent'),
        status: PluginChatDataMapper.STATUS[row.state] ?? 'running',
      };
      if (row.lastCheckinSummary && row.lastCheckinAt) agent.lastCheckin = { summary: this.text(row.lastCheckinSummary), at: row.lastCheckinAt };
      if (row.state === 'blocked' && row.stateReason) agent.blockers = [this.text(row.stateReason)];
      return agent;
    });
  }

  /**
   * Read-only decisions visible in the bound chat (same rule as the core For You panel:
   * the chat owns it or is in its recorded ancestry). No options, answers or payloads.
   */
  decisions(records: readonly DecisionRecord[], threadId: string): DecisionsList {
    const seen = new Set<string>();
    const items: DecisionItem[] = [];
    for (const record of records) {
      if (!record?.id || seen.has(record.id) || !this.visibleIn(record, threadId)) continue;
      seen.add(record.id);
      items.push({
        id:        record.id,
        title:     this.text(record.title),
        kind:      record.kind === 'approval' ? 'approval' : 'question',
        status:    this.decisionStatus(record),
        createdAt: new Date(Number(record.createdAt) || 0).toISOString(),
      });
    }
    return { open: items.filter(item => item.status === 'open').length, items };
  }

  decisionStatus(record: Pick<DecisionRecord, 'status' | 'attention'>): DecisionItem['status'] {
    if (['answered', 'approved', 'denied'].includes(record.status) || record.attention === 'answered') return 'answered';
    if (record.status === 'expired') return 'expired';
    if (record.attention === 'dismissed') return 'dismissed';
    return 'open';
  }

  /** Files by name only: the basename of the Files path, never the path itself. */
  files(rows: readonly ChatInventoryFile[]): FileItem[] {
    const seen = new Set<string>();
    const items: FileItem[] = [];
    for (const row of rows) {
      const id = typeof row?.id === 'string' || typeof row?.id === 'number' ? String(row.id) : '';
      if (!id || seen.has(id)) continue;
      seen.add(id);
      const source = typeof row.name === 'string' && row.name ? row.name : String(row.path ?? '');
      const item: FileItem = { id, name: this.text(source.split(/[\\/]/).filter(Boolean).pop() ?? ''), kind: this.text(typeof row.mime === 'string' && row.mime ? row.mime : 'file') };
      const size = Number(row.size);
      if (Number.isFinite(size) && size >= 0) item.size = size;
      const updatedAt = this.text(row.updated_at);
      if (updatedAt) item.updatedAt = updatedAt;
      items.push(item);
    }
    return items;
  }

  /**
   * Results for the chat: the host's transcript results first; settled delegated tasks the host
   * has not shown yet are added from result tracking (titled from the agent row). Tracking status
   * wins for an item with the same `jobId:taskIndex` id.
   */
  results(projected: readonly ResultItem[], tracked: readonly ResultActivityRecord[], rows: readonly AgentStateRow[]): ResultItem[] {
    const byKey = new Map(rows.map(row => [row.key, row]));
    const status = new Map(tracked.map(record => [`${ record.jobId }:${ record.taskIndex }`, this.text(record.status)]));
    const items = projected.map(item => {
      const result: ResultItem = { id: item.id, title: this.text(item.title), at: this.text(item.at) };
      if (item.summary !== undefined) result.summary = this.text(item.summary);
      if (item.status !== undefined) result.status = this.text(item.status);
      if (item.messageId) result.messageId = item.messageId;
      if (status.has(item.id)) result.status = status.get(item.id) as string;
      return result;
    });
    const shown = new Set(items.map(item => item.id));
    for (const record of tracked) {
      const id = `${ record.jobId }:${ record.taskIndex }`;
      if (shown.has(id) || !PluginChatDataMapper.SETTLED_RESULT.has(String(record.status))) continue;
      shown.add(id);
      const row = byKey.get(id);
      items.push({ id, title: this.text(row?.label ?? 'Agent result'), status: this.text(record.status), at: this.text(row?.endedAt ?? row?.lastActivityAt ?? '') });
    }
    return items;
  }

  private visibleIn(record: DecisionRecord, threadId: string): boolean {
    return record.conversationId === threadId || record.relatedConversationIds?.includes(threadId) === true;
  }

  private text(value: unknown): string {
    return this.redactor.redact(value, PluginChatDataMapper.MAX_TEXT);
  }
}
