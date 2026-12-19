// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { WalletCallIdRegistry } from './WalletCallIdRegistry';

const WALLET_ORIGIN = /(?:https?:\/\/)?(?:localhost|127\.0\.0\.1):4777(?:[/:?#\s"'`]|$)/i;

export interface WalletFilterResult {
  skip: boolean;
  event: unknown;
  excluded: number;
}

interface SanitizedValue {
  value: unknown;
  removed: number;
}

/**
 * Excludes only wallet-origin tool calls and matching results from transcript events.
 * Wallet call ids live in a WalletCallIdRegistry; pass a shared, persisted one
 * so results logged later (or in a later run) are still recognized.
 */
export class WalletProvenanceFilter {
  constructor(private readonly registry: WalletCallIdRegistry = new WalletCallIdRegistry()) {}

  restoreThreadCallIds(threadId: string, callIds: string[]): void {
    this.registry.replace(threadId, callIds);
  }

  /** Adds ids saved elsewhere (Postgres) without forgetting ids already known. */
  mergeThreadCallIds(threadId: string, callIds: readonly string[]): void {
    this.registry.merge(threadId, callIds);
  }

  /** True when the thread's Postgres-saved ids must be merged (again) before relying on them. */
  needsThreadRestore(threadId: string): boolean {
    return this.registry.needsRestore(threadId);
  }

  /** Merges the thread's Postgres-saved ids and records that it was restored. */
  restoreFromStore(threadId: string, callIds: readonly string[]): void {
    this.registry.merge(threadId, callIds);
    this.registry.markRestored(threadId);
  }

  /**
   * The wallet-origin pattern as a regex source that Postgres (`~*`) and
   * JavaScript both accept, for read-side seals over stores that have no
   * write-time wallet filter (conversation_messages).
   */
  static originPatternSource(): string {
    return WALLET_ORIGIN.source;
  }

  /** Read-side check: true when a stored value (or any nested value) names the wallet origin. */
  touchesWallet(value: unknown): boolean {
    return this.containsWalletOrigin(value);
  }

  getThreadCallIds(threadId: string): string[] {
    return this.registry.ids(threadId);
  }

  filter(threadId: string, event: unknown): WalletFilterResult {
    const record = this.asRecord(event);
    if (!record) return { skip: false, event, excluded: 0 };

    if (record.type === 'tool_call') {
      const ids = this.callIds(record);
      const walletCall = ['args', 'arguments', 'input'].some(key => this.containsWalletOrigin(record[key]));
      const repeatedWalletCall = ids.some(id => this.hasCallId(threadId, id));
      if (walletCall || repeatedWalletCall) {
        ids.forEach(id => this.rememberCallId(threadId, id));
        return { skip: true, event: null, excluded: 1 };
      }
      return { skip: false, event, excluded: 0 };
    }

    if (record.type !== 'cli_event' && record.type !== 'llm_call') {
      if (this.isWalletResult(record, threadId)) return { skip: true, event: null, excluded: 1 };
      return { skip: false, event, excluded: 0 };
    }

    this.rememberWalletCalls(threadId, record);
    const sanitized = this.removeWalletEntries(threadId, record, '');
    if (sanitized.removed === 0) return { skip: false, event, excluded: 0 };

    const sanitizedRecord = this.asRecord(sanitized.value);
    if (record.type === 'cli_event') {
      const cliEvent = this.asRecord(sanitizedRecord?.event);
      if (!cliEvent || !this.hasNonWalletPayload(cliEvent)) {
        return { skip: true, event: null, excluded: sanitized.removed };
      }
    }

    if (!sanitizedRecord) return { skip: true, event: null, excluded: sanitized.removed };
    const priorCount = typeof record.wallet_excluded === 'number' ? record.wallet_excluded : 0;
    return {
      skip: false,
      event: { ...sanitizedRecord, wallet_excluded: priorCount + sanitized.removed },
      excluded: sanitized.removed,
    };
  }

  shouldSkipMalformedLine(threadId: string, rawLine: string): boolean {
    // The line cannot be safely parsed, so exclude only recognized transcript
    // tool-event records that visibly name the wallet origin.
    const toolEvent = /"type"\s*:\s*"(?:tool_call|cli_event|llm_call)"/i.test(rawLine);
    if (toolEvent && WALLET_ORIGIN.test(rawLine)) {
      for (const callId of this.extractMalformedCallIds(rawLine)) this.rememberCallId(threadId, callId);
      return true;
    }
    return this.extractMalformedResultIds(rawLine).some(callId => this.hasCallId(threadId, callId));
  }

  private rememberWalletCalls(threadId: string, value: unknown, parentKey = ''): void {
    if (Array.isArray(value)) {
      value.forEach(item => this.rememberWalletCalls(threadId, item, parentKey));
      return;
    }
    const record = this.asRecord(value);
    if (!record) return;

    if (this.isWalletCall(record, parentKey)) {
      this.callIds(record).forEach(id => this.rememberCallId(threadId, id));
    }
    for (const [key, child] of Object.entries(record)) this.rememberWalletCalls(threadId, child, key);
  }

  private removeWalletEntries(threadId: string, value: unknown, parentKey: string): SanitizedValue {
    if (Array.isArray(value)) {
      let removed = 0;
      const retained: unknown[] = [];
      for (const item of value) {
        const itemRecord = this.asRecord(item);
        if (itemRecord && this.isWalletEntry(itemRecord, parentKey, threadId)) {
          removed += 1;
          continue;
        }
        const child = this.removeWalletEntries(threadId, item, parentKey);
        removed += child.removed;
        if (child.value !== undefined) retained.push(child.value);
      }
      return { value: retained, removed };
    }

    const record = this.asRecord(value);
    if (!record) return { value, removed: 0 };
    if (this.isWalletEntry(record, parentKey, threadId)) return { value: undefined, removed: 1 };

    let removed = 0;
    const sanitized: Record<string, unknown> = {};
    for (const [key, childValue] of Object.entries(record)) {
      const child = this.removeWalletEntries(threadId, childValue, key);
      removed += child.removed;
      if (child.value !== undefined) sanitized[key] = child.value;
    }
    return { value: sanitized, removed };
  }

  private isWalletEntry(record: Record<string, unknown>, parentKey: string, threadId: string): boolean {
    return this.isWalletCall(record, parentKey) || this.isTrackedCall(record, threadId) || this.isWalletResult(record, threadId);
  }

  private isWalletCall(record: Record<string, unknown>, parentKey: string): boolean {
    const type = typeof record.type === 'string' ? record.type.toLowerCase() : '';
    const embeddedCall = /^(?:tool_calls|toolcalls)$/.test(parentKey.toLowerCase())
      && this.callIds(record).length > 0
      && ['function', 'arguments', 'args', 'input', 'command', 'toolName', 'tool_name', 'name'].some(key => Object.prototype.hasOwnProperty.call(record, key));
    const callType = embeddedCall
      || ['tool_use', 'tool_call', 'function_call', 'command_execution', 'mcp_tool_call', 'web_search', 'file_change'].includes(type);
    if (!callType) return false;

    const targetKeys = ['input', 'args', 'arguments', 'params', 'command', 'cmd', 'script', 'url', 'uri', 'request', 'body', 'function'];
    const input: Record<string, unknown> = {};
    for (const key of targetKeys) {
      if (Object.prototype.hasOwnProperty.call(record, key)) input[key] = record[key];
    }
    return this.containsWalletOrigin(Object.keys(input).length > 0 ? input : record);
  }

  private isTrackedCall(record: Record<string, unknown>, threadId: string): boolean {
    const type = typeof record.type === 'string' ? record.type.toLowerCase() : '';
    if (!['tool_use', 'tool_call', 'function_call', 'command_execution', 'mcp_tool_call', 'web_search', 'file_change'].includes(type)) return false;
    return this.callIds(record).some(id => this.hasCallId(threadId, id));
  }

  private isWalletResult(record: Record<string, unknown>, threadId: string): boolean {
    const resultType = typeof record.type === 'string' && /(?:tool|function)_?result/i.test(record.type);
    const resultId = this.firstString(record, ['tool_use_id', 'tool_call_id', 'toolCallId', 'call_id']);
    if (resultId && this.hasCallId(threadId, resultId)) return true;

    const roleResult = record.role === 'tool' || record.role === 'function';
    return Boolean(resultType && resultId && this.hasCallId(threadId, resultId)) || Boolean(roleResult && resultId && this.hasCallId(threadId, resultId));
  }

  private callIds(record: Record<string, unknown>): string[] {
    const id = this.firstString(record, ['toolCallId', 'tool_call_id', 'call_id', 'id']);
    return id ? [id] : [];
  }

  private firstString(record: Record<string, unknown>, keys: string[]): string | null {
    for (const key of keys) if (typeof record[key] === 'string') return record[key] as string;
    return null;
  }

  private rememberCallId(threadId: string, callId: string): void {
    this.registry.remember(threadId, callId);
  }

  private hasCallId(threadId: string, callId: string): boolean {
    return this.registry.has(threadId, callId);
  }

  private extractMalformedCallIds(rawLine: string): string[] {
    return this.extractRegexIds(rawLine, /"(?:toolCallId|tool_call_id|call_id|id)"\s*:\s*"([^"\\]+)"/g);
  }

  private extractMalformedResultIds(rawLine: string): string[] {
    return this.extractRegexIds(rawLine, /"(?:tool_use_id|tool_call_id|toolCallId|call_id)"\s*:\s*"([^"\\]+)"/g);
  }

  private extractRegexIds(rawLine: string, pattern: RegExp): string[] {
    return [...rawLine.matchAll(pattern)].map(match => match[1]).filter(Boolean);
  }

  private containsWalletOrigin(value: unknown): boolean {
    if (typeof value === 'string') return WALLET_ORIGIN.test(value);
    if (Array.isArray(value)) return value.some(item => this.containsWalletOrigin(item));
    const record = this.asRecord(value);
    if (!record) return false;
    const host = typeof record.host === 'string' ? record.host : record.hostname;
    if ((host === 'localhost' || host === '127.0.0.1') && Number(record.port) === 4777) return true;
    return Object.values(record).some(item => this.containsWalletOrigin(item));
  }

  private hasNonWalletPayload(event: Record<string, unknown>): boolean {
    const ignored = new Set([
      'type', 'subtype', 'session_id', 'sessionId', 'message_id', 'messageId', 'timestamp', 'ts',
      'thread_id', 'threadId', 'id', 'item_id', 'parent_tool_use_id', 'tool_use_id', 'tool_call_id',
      'toolCallId', 'call_id', 'event_id', 'seq', 'role', 'model', 'stop_reason', 'stop_sequence',
      'usage', 'cost', 'duration_ms',
    ]);
    const hasPayload = (value: unknown, key = ''): boolean => {
      if (value === null || value === undefined) return false;
      if (Array.isArray(value)) return value.some(item => hasPayload(item));
      const record = this.asRecord(value);
      if (record) return Object.entries(record).some(([childKey, child]) => !ignored.has(childKey) && hasPayload(child, childKey));
      if (typeof value === 'string') return value.length > 0 && !ignored.has(key);
      return typeof value === 'number' || typeof value === 'boolean';
    };
    return hasPayload(event);
  }

  private asRecord(value: unknown): Record<string, unknown> | null {
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
  }
}
