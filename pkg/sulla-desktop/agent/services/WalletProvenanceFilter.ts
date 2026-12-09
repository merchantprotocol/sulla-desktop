// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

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

/** Excludes only wallet-origin tool calls and matching results from transcript events. */
export class WalletProvenanceFilter {
  private readonly callIdsByThread = new Map<string, Set<string>>();

  constructor(private readonly maxThreads = 1000, private readonly maxCallIdsPerThread = 512) {}

  restoreThreadCallIds(threadId: string, callIds: string[]): void {
    this.callIdsByThread.delete(threadId);
    if (callIds.length === 0) return;
    if (this.callIdsByThread.size >= this.maxThreads) {
      const oldestThread = this.callIdsByThread.keys().next().value;
      if (oldestThread) this.callIdsByThread.delete(oldestThread);
    }
    const boundedIds = callIds.slice(-this.maxCallIdsPerThread);
    this.callIdsByThread.set(threadId, new Set(boundedIds));
  }

  getThreadCallIds(threadId: string): string[] {
    return [...(this.callIdsByThread.get(threadId) ?? [])];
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
    let ids = this.callIdsByThread.get(threadId);
    if (!ids) {
      if (this.callIdsByThread.size >= this.maxThreads) {
        const oldestThread = this.callIdsByThread.keys().next().value;
        if (oldestThread) this.callIdsByThread.delete(oldestThread);
      }
      ids = new Set<string>();
      this.callIdsByThread.set(threadId, ids);
    } else {
      this.callIdsByThread.delete(threadId);
      this.callIdsByThread.set(threadId, ids);
    }
    if (ids.size >= this.maxCallIdsPerThread && !ids.has(callId)) {
      const oldestId = ids.values().next().value;
      if (oldestId) ids.delete(oldestId);
    }
    ids.add(callId);
  }

  private hasCallId(threadId: string, callId: string): boolean {
    return this.callIdsByThread.get(threadId)?.has(callId) ?? false;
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
