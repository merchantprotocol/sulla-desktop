// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MessageTimestampPolicy } from '@pkg/shared/MessageTimestampPolicy';
import type { Message, NoticeMessage } from '../models/Message';
import { asMessageId } from '../types/chat';

import type { RemoteThreadBinding } from '../models/Thread';

type Row = { id: string; content?: string; role: string; status?: string; created_at: string; updated_at?: string };
type Page = { messages: Row[]; removedMessageIds?: string[]; nextCursor: string; hasMore: boolean };
type Reply = { status: number; page?: Page };
type Request = (thread: string, cursor: string, ids: string[], reconcileOnly: boolean) => Promise<Reply>;

export class RemoteChatHistory {
  constructor(
    private readonly fetchPage: Request,
    private readonly timestamps: MessageTimestampPolicy = new MessageTimestampPolicy(),
  ) {}

  /** Turn the one approved, non-actionable remote tool card into a stable transcript card. */
  toolCard(id: string, content: string, createdAt: number): NoticeMessage | undefined {
    if (!/^(?:relay_outcome_[a-f0-9]{64}|msg_[a-f0-9]{32})$/.test(id)) return undefined;
    try {
      const card = JSON.parse(content)?.sullaCard;
      if (card?.version !== 1) return undefined;
      if (card.kind === 'run_outcome' && typeof card.runId === 'string'
          && /^[A-Za-z0-9_.:-]{1,200}$/.test(card.runId)
          && ['completed', 'failed', 'stopped'].includes(card.outcome)) {
        const outcome = card.outcome as 'completed' | 'failed' | 'stopped';
        return { id: asMessageId(id), kind: 'notice', createdAt, title: 'Remote run outcome',
          text: `Run ${ outcome }`, remoteRunOutcome: { runId: card.runId, outcome } };
      }
      const allowedKinds = ['tool_question', 'tool_approval', 'citation', 'file_patch', 'proactive', 'workflow_document', 'sub_agent_activity', 'html', 'tool'];
      if (card.kind !== 'remote_tool_card' || !allowedKinds.includes(card.cardKind)
          || typeof card.title !== 'string' || card.title.length > 256
          || typeof card.summary !== 'string' || card.summary.length > 4000
          || (card.status !== undefined && !['running', 'success', 'failed'].includes(card.status))) return undefined;
      const status = card.status as 'running' | 'success' | 'failed' | undefined;
      return { id: asMessageId(id), kind: 'notice', createdAt, title: card.title, text: card.summary,
        remoteToolCard: { cardKind: card.cardKind, title: card.title, summary: card.summary, ...(status ? { status } : {}) } };
    } catch { return undefined }
  }

  async catchUp(binding: RemoteThreadBinding, cached: readonly Message[], alive: () => boolean): Promise<{ cursor: string; messages: Message[]; removed: string[]; confirmed: string[] } | undefined> {
    let cursor = binding.cursor ?? 'start';
    const rows = new Map(cached.filter(message => message.kind !== 'streaming').map(message => [String(message.id), message]));
    const revisions = new Map<string, number>();
    const removed = new Set<string>();
    const unconfirmed = new Set(binding.unconfirmedMessageIds ?? []);
    const cachedIds = [...rows.keys()].filter(id => !unconfirmed.has(id) && /^[A-Za-z0-9_.:-]{1,200}$/.test(id));
    const apply = (page: Page) => {
      for (const id of page.removedMessageIds ?? []) { rows.delete(id); removed.add(id) }
      for (const row of page.messages) {
        if (typeof row.id !== 'string' || typeof row.content !== 'string') continue;
        const parsedCreatedAt = Date.parse(row.created_at);
        if (!this.timestamps.isValidTimestamp(parsedCreatedAt)) continue;
        const revision = Date.parse(row.updated_at ?? row.created_at);
        if ((revisions.get(row.id) ?? 0) > revision) continue;
        const existing = rows.get(row.id);
        const createdAt = this.timestamps.earliest(parsedCreatedAt, existing?.createdAt) ?? parsedCreatedAt;
        const base = { id: asMessageId(row.id), text: row.content, createdAt };
        if (row.role === 'user') rows.set(row.id, { ...base, kind: 'user' });
        else if (row.role === 'assistant') rows.set(row.id, { ...base, kind: 'sulla', model: '' });
        else if (row.role === 'tool') {
          const card = this.toolCard(row.id, row.content, createdAt);
          if (!card) continue;
          rows.set(row.id, card);
        } else continue; // Never render unapproved tool/card payloads as actions.
        removed.delete(row.id);
        revisions.set(row.id, revision);
      }
    };
    for (let index = 0; index < 4096; index++) {
      const result = await this.fetchPage(binding.threadId, cursor, [], false);
      if (!alive()) return;
      if (result.status === 400 && index === 0 && cursor !== 'start') {
        cursor = 'start';
        continue;
      }
      if (result.status !== 200 || !result.page || !Array.isArray(result.page.messages) || !result.page.nextCursor) return;
      apply(result.page);
      if (result.page.hasMore && cursor === result.page.nextCursor) return;
      cursor = result.page.nextCursor;
      if (result.page.hasMore) continue;
      for (let offset = 0; offset < cachedIds.length; offset += 96) {
        const batch = await this.fetchPage(binding.threadId, cursor, cachedIds.slice(offset, offset + 96), true);
        if (!alive() || batch.status !== 200 || !batch.page || !Array.isArray(batch.page.messages)) return;
        apply(batch.page);
      }
      return { cursor, removed: [...removed], confirmed: [...revisions.keys()].filter(id => !removed.has(id)), messages: [...rows.values()].sort((a, b) => a.createdAt - b.createdAt || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)) };
    }
  }
}
