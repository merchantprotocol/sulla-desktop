// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { LogSecretScrubber } from '@pkg/agent/services/LogSecretScrubber';

import type { AgentTaskTranscriptEntry } from './AgentTaskTranscriptTypes';

export type AgentTaskTranscriptLogKind = 'user' | 'assistant' | 'thinking' | 'tool';

/**
 * Maps one conversation-log event to a transcript entry. `kind` is cheap and never scrubs, so
 * the page reader can skip non-transcript lines; `build` scrubs and runs only for visible entries.
 */
export class AgentTaskTranscriptLogEventMapper {
  private static readonly PREVIEW_BYTES = 4 * 1024;

  constructor(private readonly secrets: LogSecretScrubber = new LogSecretScrubber()) {}

  kind(event: any): AgentTaskTranscriptLogKind | null {
    if (!event || typeof event !== 'object') return null;
    if (event.type === 'message') {
      const role = String(event.role ?? '').toLowerCase();
      if (role === 'user') return 'user';
      if (role === 'assistant') return this.isReasoningSubtype(event) ? 'thinking' : 'assistant';
    }
    if (event.type === 'thinking' || event.type === 'reasoning') return 'thinking';
    const codex = this.codexText(event);
    if (codex) return codex.kind;
    if (event.type === 'tool_call') return 'tool';
    return null;
  }

  /** Epoch milliseconds for ordering, or null when the logged ts is missing or unparseable. */
  order(event: any): number | null {
    const raw = event?.ts ?? event?.timestamp;
    if (typeof raw === 'number') return Number.isFinite(raw) ? raw : null;
    if (typeof raw !== 'string' || !raw) return null;
    const parsed = /^-?\d+(?:\.\d+)?$/.test(raw) ? Number(raw) : Date.parse(raw);
    return Number.isFinite(parsed) ? parsed : null;
  }

  build(event: any, kind: AgentTaskTranscriptLogKind, offset: number, threadId: string, taskLive: boolean, brief: boolean): AgentTaskTranscriptEntry {
    const id = `log:${ String(offset).padStart(20, '0') }`;
    const order = this.order(event);
    const ts = order === null ? '' : this.isoOrEmpty(order);
    if (kind === 'tool') return this.toolEntry(event, id, ts, order, offset, threadId, taskLive);
    const role = String(event.role ?? '').toLowerCase();
    const codex = event.type === 'message' && (role === 'user' || role === 'assistant') ? null : this.codexText(event);
    const raw = codex
      ? codex.text
      : event.type === 'message'
        ? this.contentText(event.content ?? event.text ?? event.message ?? event.thinking)
        : this.contentText(event.text ?? event.thinking ?? event.content ?? event.message);
    return { id, ts, kind: kind === 'user' && brief ? 'brief' : kind, text: this.secrets.scrub(raw) };
  }

  /** Full redacted args/result for one tool step. */
  payload(event: any): { args: string; result: string } {
    return { args: this.secrets.stringify(event.args, 2), result: this.secrets.stringify(event.result, 2) };
  }

  private toolEntry(event: any, id: string, ts: string, order: number | null, offset: number, threadId: string, taskLive: boolean): AgentTaskTranscriptEntry {
    const argsPreview = this.preview(event.args);
    const resultPreview = this.preview(event.result);
    const status = this.isFailure(event.result) ? 'error' : event.result === undefined && taskLive ? 'running' : 'ok';
    const startedAt = typeof event.startedAt === 'string'
      ? Date.parse(event.startedAt)
      : typeof event.startedAt === 'number' ? event.startedAt : Number.NaN;
    const durationMs = typeof event.durationMs === 'number' && Number.isFinite(event.durationMs)
      ? event.durationMs
      : order !== null && Number.isFinite(startedAt) && order >= startedAt ? order - startedAt : null;
    return {
      id,
      ts,
      kind: 'tool',
      tool: {
        callId: this.secrets.scrub(String(event.toolCallId ?? event.callId ?? `${ threadId }:${ offset }`)),
        name: this.secrets.scrub(String(event.toolName ?? event.name ?? 'tool')),
        argsPreview: argsPreview.text,
        resultPreview: resultPreview.text,
        status,
        durationMs,
        hasMore: argsPreview.hasMore || resultPreview.hasMore,
      },
    };
  }

  private isFailure(result: unknown): boolean {
    if (result === null || typeof result !== 'object' || Array.isArray(result)) return false;
    const record = result as Record<string, unknown>;
    return Object.prototype.hasOwnProperty.call(record, 'error') || record.success === false || record.is_error === true || record.isError === true;
  }

  private isReasoningSubtype(event: any): boolean {
    const subtype = String(event.kind ?? event.subtype ?? event.messageType ?? '').toLowerCase();
    return subtype === 'thinking' || subtype === 'reasoning';
  }

  private codexText(event: any): { kind: 'assistant' | 'thinking'; text: string } | null {
    const codexKind = event.item?.item_type ?? event.item?.type;
    const codexItem = event.type === 'item.completed' && (codexKind === 'agent_message' || codexKind === 'reasoning') ? event.item : null;
    const legacyMessage = event.msg?.type === 'agent_message' ? event.msg : null;
    const text = event.type === 'agent_message'
      ? event.content ?? event.text ?? event.message
      : codexItem && codexKind === 'reasoning' ? this.contentText(codexItem.summary)
        : codexItem?.text ?? legacyMessage?.message;
    return typeof text === 'string' && text ? { kind: codexKind === 'reasoning' ? 'thinking' : 'assistant', text } : null;
  }

  private contentText(value: unknown): string {
    if (typeof value === 'string') return value;
    if (Array.isArray(value)) return value.map(item => this.contentText(item?.text ?? item?.content ?? item)).filter(Boolean).join('\n');
    if (value === undefined || value === null) return '';
    try { return JSON.stringify(this.secrets.redact(value), null, 2) ?? '' } catch { return String(value) }
  }

  private preview(value: unknown): { text: string; hasMore: boolean } {
    const full = this.secrets.stringify(value, 2);
    if (Buffer.byteLength(full, 'utf8') <= AgentTaskTranscriptLogEventMapper.PREVIEW_BYTES) return { text: full, hasMore: false };
    let text = '';
    let bytes = 0;
    for (const character of full) {
      const size = Buffer.byteLength(character, 'utf8');
      if (bytes + size > AgentTaskTranscriptLogEventMapper.PREVIEW_BYTES) break;
      text += character;
      bytes += size;
    }
    return { text, hasMore: true };
  }

  private isoOrEmpty(order: number): string {
    try { return new Date(order).toISOString() } catch { return '' }
  }
}
