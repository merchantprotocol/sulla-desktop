// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MacLinkChatEgressGuard } from './MacLinkChatEgressGuard';

type Frame = Record<string, unknown>;
type HistoryPage = { messages: Frame[]; removedMessageIds?: string[]; nextCursor: string; hasMore: boolean };

const TOOL_CARD_KINDS: readonly string[] = ['tool_question', 'tool_approval', 'citation', 'file_patch', 'proactive', 'workflow_document', 'sub_agent_activity', 'html', 'tool'];
const ID = /^[A-Za-z0-9_.:%-]{1,200}$/;

/** Converts local tool-card history to a small safe v1 transcript envelope before egress guards run. */
export class MacLinkChatHistoryRedactor {
  constructor(private readonly secretGuard: MacLinkChatEgressGuard) {}

  frame(value: Frame): Frame | undefined {
    const result = { ...value };
    for (const key of ['content', 'message', 'reason', 'delta']) {
      if (typeof result[key] === 'string') result[key] = this.secretGuard.sanitizeText(result[key] as string);
    }
    if (result.type === 'card') {
      const content = this.toolCardContent(result.content);
      if (!content) return undefined;
      result.content = content;
    }
    return result;
  }

  text(value: unknown): string | undefined {
    return typeof value === 'string' ? this.secretGuard.sanitizeText(value) : undefined;
  }

  historyPage(value: unknown): HistoryPage | undefined {
    if (!this.isRecord(value) || !Array.isArray(value.messages)
        || typeof value.nextCursor !== 'string' || value.nextCursor.length > 2048 || typeof value.hasMore !== 'boolean') return undefined;
    const messages = value.messages.slice(0, 100).flatMap(raw => {
      if (!this.isRecord(raw) || typeof raw.id !== 'string' || !ID.test(raw.id)
          || typeof raw.content !== 'string' || (raw.role !== 'user' && raw.role !== 'assistant' && raw.role !== 'tool')) return [];
      const content = raw.role === 'tool' ? this.toolCardContent(raw.content) : this.secretGuard.sanitizeText(raw.content);
      if (!content) return [];
      return [{ id: raw.id, content, role: raw.role,
        ...(typeof raw.status === 'string' ? { status: raw.status.slice(0, 64) } : {}),
        ...(typeof raw.created_at === 'string' ? { created_at: raw.created_at } : {}),
        ...(typeof raw.updated_at === 'string' ? { updated_at: raw.updated_at } : {}),
        ...(raw.contentTruncated === true && Number.isSafeInteger(raw.contentLength) && Number(raw.contentLength) > content.length
          ? { contentTruncated: true, contentLength: Number(raw.contentLength) } : {}) }];
    });
    const removedMessageIds = Array.isArray(value.removedMessageIds)
      ? [...new Set(value.removedMessageIds.filter((id): id is string => typeof id === 'string' && ID.test(id)))].slice(0, 96)
      : undefined;
    return { messages, ...(removedMessageIds ? { removedMessageIds } : {}), nextCursor: value.nextCursor, hasMore: value.hasMore };
  }

  toolCardContent(value: unknown): string | undefined {
    if (typeof value !== 'string') return undefined;
    let card: unknown;
    try { card = JSON.parse(value)?.sullaCard }
    catch { return undefined }
    if (!this.isRecord(card) || card.version !== 1 || typeof card.kind !== 'string') return undefined;
    if (card.kind === 'run_outcome') {
      if (typeof card.runId !== 'string' || !ID.test(card.runId)
          || !['completed', 'failed', 'stopped'].includes(String(card.outcome))) return undefined;
      return JSON.stringify({ sullaCard: { version: 1, kind: 'run_outcome', runId: card.runId, outcome: card.outcome } });
    }
    if (!TOOL_CARD_KINDS.includes(card.kind)) return undefined;
    const toolCard = this.isRecord(card.toolCard) ? card.toolCard : undefined;
    const title = this.firstText(card.title, card.headline, toolCard?.toolName, card.kind.replace(/_/g, ' ')).slice(0, 256);
    const summary = this.firstText(card.summary, card.content, card.body, card.description,
      card.question, card.reason, card.output, card.error, toolCard?.description, toolCard?.desc,
      toolCard?.output, toolCard?.result, toolCard?.error).slice(0, 4000);
    const status = toolCard?.status === 'running' || toolCard?.status === 'success' || toolCard?.status === 'failed'
      ? toolCard.status : undefined;
    return JSON.stringify({ sullaCard: { version: 1, kind: 'remote_tool_card', cardKind: card.kind, title, summary,
      ...(status ? { status } : {}) } });
  }

  private firstText(...values: unknown[]): string {
    const value = values.find(candidate => typeof candidate === 'string' && candidate.trim());
    return typeof value === 'string' ? this.secretGuard.sanitizeText(value) : '';
  }

  private isRecord(value: unknown): value is Frame { return !!value && typeof value === 'object' && !Array.isArray(value) }
}
