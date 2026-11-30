// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { stripProtocolTagsForUi } from '../utils/stripProtocolTags';

export interface CodexToolEvent {
  toolUseId:   string;
  toolName:    string;
  input?:      unknown;
  result?:     unknown;
  error?:      string;
  resultChars: number;
  isError?:    boolean;
}

/** Converts completed Codex JSON items into complete tool transcript events. */
export class CodexToolEventEmitter {
  emit(eventType: string, item: any, callback?: (event: CodexToolEvent) => void): void {
    if (eventType !== 'item.completed' || !callback) return;
    const event = this.eventForItem(item);
    if (!event) return;
    try { callback(event) } catch { /* provider callbacks are best-effort */ }
  }

  /** The call event for a started Codex item: the same name and input its completion reports. */
  started(item: any): Pick<CodexToolEvent, 'toolUseId' | 'toolName' | 'input'> | null {
    const event = this.eventForItem(item);
    return event && { toolUseId: event.toolUseId, toolName: event.toolName, input: event.input };
  }

  private eventForItem(item: any): CodexToolEvent | null {
    const kind = item?.item_type ?? item?.type;
    const toolUseId = item?.id ?? item?.call_id;
    if (typeof toolUseId !== 'string' || !toolUseId) return null;

    const failed = item?.status === 'failed' || item?.status === 'error' || Boolean(item?.error) ||
      (typeof item?.exit_code === 'number' && item.exit_code !== 0);
    const error = typeof item?.error === 'string'
      ? item.error
      : item?.error === undefined ? undefined : JSON.stringify(item.error, null, 2) ?? String(item.error);

    switch (kind) {
    case 'command_execution': {
      const result = item.aggregated_output ?? (item.stdout !== undefined && item.stderr !== undefined
        ? { stdout: item.stdout, stderr: item.stderr } : item.output ?? item.stderr ?? item.stdout);
      return {
        toolUseId,
        toolName:    'command_execution',
        input:       { command: item.command, cwd: item.cwd },
        result,
        error:       error ?? (failed && typeof item.stderr === 'string' ? item.stderr : undefined),
        resultChars: this.serializedLength(result),
        isError:     failed || (typeof item.exit_code === 'number' && item.exit_code !== 0) || undefined,
      };
    }
    case 'mcp_tool_call': {
      const server = typeof item.server === 'string' && item.server ? `${ item.server }/` : '';
      const tool = typeof item.tool === 'string' && item.tool ? item.tool : 'mcp_tool_call';
      const result = item.result ?? item.output;
      return {
        toolUseId,
        toolName:    `${ server }${ tool }`,
        input:       item.arguments ?? item.input,
        result,
        error:       error ?? (failed && result !== undefined ? this.toText(result) : undefined),
        resultChars: this.serializedLength(result ?? item.error),
        isError:     failed || undefined,
      };
    }
    case 'web_search': {
      const result = item.result ?? item.output;
      return {
        toolUseId,
        toolName:    'web_search',
        input:       { query: item.query },
        result,
        error:       error ?? (failed && result !== undefined ? this.toText(result) : undefined),
        resultChars: this.serializedLength(result),
        isError:     failed || undefined,
      };
    }
    case 'file_change': {
      const result = item.changes ?? item.output ?? item.result;
      return {
        toolUseId,
        toolName:    'file_change',
        input:       { changes: item.changes },
        result,
        error:       error ?? (failed && result !== undefined ? this.toText(result) : undefined),
        resultChars: this.serializedLength(result),
        isError:     failed || undefined,
      };
    }
    default:
      return null;
    }
  }

  private toText(value: unknown): string {
    return typeof value === 'string' ? value : JSON.stringify(value, null, 2) ?? String(value);
  }

  private serializedLength(value: unknown): number {
    if (typeof value === 'string') return value.length;
    if (value === undefined || value === null) return 0;
    try { return JSON.stringify(value).length }
    catch { return String(value).length }
  }
}

export interface CodexConversationMessageSink {
  logMessage(conversationId: string, role: 'assistant', content: string, kind?: 'reasoning'): void;
}

/** Persists only completed Codex prose using the conversation logger's normal assistant-message path. */
export class CodexConversationMessageLogger {
  private readonly loggedItemIds = new Set<string>();

  constructor(
    private readonly conversationId: string | undefined,
    private readonly sink: CodexConversationMessageSink,
  ) {}

  /** Deltas are intentionally ignored; a completed item is the durable message boundary. */
  recordProviderEvent(event: unknown): boolean {
    if (!this.conversationId) return false;
    const envelope = this.asRecord(event);
    if (!envelope) return false;

    if (envelope.type === 'item.completed') {
      const item = this.asRecord(envelope.item);
      if (!item) return false;
      const kind = item.item_type ?? item.type;
      const text = kind === 'agent_message' ? this.asText(item.text)
        : kind === 'reasoning' ? this.reasoningSummary(item.summary) : '';
      return this.logAssistantMessage(kind, item.id ?? item.call_id, text);
    }

    // Older Codex JSONL uses an explicit completed agent_message event after any deltas.
    const legacy = this.asRecord(envelope.msg);
    if (legacy?.type !== 'agent_message') return false;
    return this.logAssistantMessage('agent_message', envelope.id ?? legacy.id, this.asText(legacy.message));
  }

  private logAssistantMessage(kind: unknown, itemId: unknown, text: string): boolean {
    if (kind !== 'agent_message' && kind !== 'reasoning') return false;
    if (!this.conversationId) return false;
    const content = stripProtocolTagsForUi(text);
    if (!content) return false;

    const key = typeof itemId === 'string' && itemId ? `${ kind }:${ itemId }` : undefined;
    if (key && this.loggedItemIds.has(key)) return false;
    try {
      if (kind === 'reasoning') this.sink.logMessage(this.conversationId, 'assistant', content, 'reasoning');
      else this.sink.logMessage(this.conversationId, 'assistant', content);
      if (key) this.loggedItemIds.add(key);
      return true;
    } catch {
      return false; // transcript logging must never interrupt a worker run
    }
  }

  private reasoningSummary(value: unknown): string {
    if (typeof value === 'string') return value;
    if (!Array.isArray(value)) return '';
    return value.map(entry => {
      if (typeof entry === 'string') return entry;
      const summary = this.asRecord(entry);
      return typeof summary?.text === 'string' ? summary.text : '';
    }).filter(Boolean).join('\n');
  }

  private asText(value: unknown): string { return typeof value === 'string' ? value : '' }

  private asRecord(value: unknown): Record<string, unknown> | undefined {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  }
}
