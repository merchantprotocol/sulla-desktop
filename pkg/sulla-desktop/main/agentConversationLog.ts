// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// agentConversationLog.ts — Read an agent conversation's messages for the
// Agents tab and the agent cards.
//
// conversation_history (Postgres) is the index of every agent conversation.
// The messages come from Postgres too — the agent transcript merged with the
// chat store, through ConversationHistoryReader — never from the ~/sulla/logs
// files, so the Agents tab shows the same conversation whether training logs
// are on or off. This module has no Electron imports so it can be unit tested
// directly.

import {
  ConversationContentRenderer,
  type ConversationHistoryEvent,
} from '@pkg/agent/services/ConversationHistoryReader';

export interface AgentConversationEntry {
  kind:      'user' | 'assistant' | 'tool' | 'event';
  ts:        string;
  text:      string;
  toolName?: string;
  /** Stable identity of the stored event (`t:<transcript id>` or `c:<chat message id>`). */
  key?:      string;
  /** Transcript row id; increases in insertion order. Absent for chat-store rows. */
  offset?:   number;
}

export interface AgentConversationLog {
  entries:   AgentConversationEntry[];
  /** True when older entries were dropped to stay under the read cap. */
  truncated: boolean;
}

/** The stored-history reads the Agents tab needs. */
export interface AgentConversationHistorySource {
  readConversation(id: string, options: { eventTypes?: readonly string[]; limit?: number; fromEnd?: boolean }): Promise<ConversationHistoryEvent[]>;
  latestEvents(threadIds: readonly string[], eventTypes: readonly string[], perThread?: number): Promise<Map<string, ConversationHistoryEvent[]>>;
  firstUserMessages(threadIds: readonly string[]): Promise<Map<string, ConversationHistoryEvent>>;
}

/** Return at most this many (most recent) entries. */
export const MAX_ENTRIES = 1000;

const MAX_TOOL_ARGS_CHARS = 2000;
const PREVIEW_CHARS = 200;
/** Stored event types that produce a display entry. */
const DISPLAY_EVENT_TYPES = ['message', 'tool_call', 'graph_started', 'graph_completed', 'workflow_started', 'workflow_completed'] as const;

/** Maps one stored conversation event to an Agents-tab display entry. */
export class AgentConversationEntryMapper {
  constructor(private readonly renderer: ConversationContentRenderer = new ConversationContentRenderer()) {}

  /** The display entry for a stored event, or null for noise. */
  toEntry(stored: ConversationHistoryEvent): AgentConversationEntry | null {
    const event = stored.event as Record<string, any>;
    const ts = String(event.ts ?? stored.ts ?? '');
    const offset = stored.key.startsWith('t:') ? Number(stored.key.slice(2)) : Number.NaN;
    const identity = { key: stored.key, ...(Number.isSafeInteger(offset) ? { offset } : {}) };

    switch (stored.type) {
    case 'message': {
      const role = stored.role ?? event.role;
      const text = this.renderer.messageText(event);
      if (role === 'user' || role === 'assistant') return { kind: role, ts, text, ...identity };
      if (role === 'system') return { kind: 'event', ts, text, ...identity };
      return null;
    }
    case 'tool_call':
      return {
        kind:     'tool',
        ts,
        toolName: String(event.toolName ?? 'tool'),
        text:     this.renderer.storageStub(event) ?? this.stringifyArgs(event.args),
        ...identity,
      };
    case 'graph_started':
      return { kind: 'event', ts, text: `Started${ event.agentName ? ` — ${ event.agentName }` : '' }`, ...identity };
    case 'graph_completed':
      return { kind: 'event', ts, text: `Finished${ event.status ? ` — ${ event.status }` : '' }`, ...identity };
    case 'workflow_started':
      return { kind: 'event', ts, text: `Workflow started${ event.workflowName ? ` — ${ event.workflowName }` : '' }`, ...identity };
    case 'workflow_completed':
      return { kind: 'event', ts, text: `Workflow finished${ event.status ? ` — ${ event.status }` : '' }${ event.error ? ` (${ event.error })` : '' }`, ...identity };
    default:
      // Streaming markers, node bookkeeping, etc. — not conversation content.
      return null;
    }
  }

  private stringifyArgs(args: unknown): string {
    if (args === undefined || args === null) return '';
    let text: string;
    try {
      text = typeof args === 'string' ? args : JSON.stringify(args, null, 2);
    } catch {
      text = String(args);
    }
    return text.length > MAX_TOOL_ARGS_CHARS ? `${ text.slice(0, MAX_TOOL_ARGS_CHARS) }…` : text;
  }
}

/** Reads agent conversations from stored history (Postgres) for the Agents tab. */
export class AgentConversationLogReader {
  constructor(
    private readonly history: AgentConversationHistorySource,
    private readonly mapper: AgentConversationEntryMapper = new AgentConversationEntryMapper(),
    private readonly renderer: ConversationContentRenderer = new ConversationContentRenderer(),
    private readonly maxEntries = MAX_ENTRIES,
  ) {}

  /** A conversation's newest display entries, oldest first. */
  async read(threadId: string): Promise<AgentConversationLog> {
    if (!threadId) return { entries: [], truncated: false };
    // Read one extra stored event per entry slot: noise events map to nothing.
    const stored = await this.history.readConversation(threadId, {
      eventTypes: DISPLAY_EVENT_TYPES,
      limit:      this.maxEntries + 1,
      fromEnd:    true,
    });
    const entries = stored.flatMap(event => this.mapper.toEntry(event) ?? []);
    return entries.length > this.maxEntries
      ? { entries: entries.slice(-this.maxEntries), truncated: true }
      : { entries, truncated: false };
  }

  /** The newest display entry per thread, batched for the whole set. */
  async latestEntries(threadIds: readonly string[]): Promise<Map<string, AgentConversationEntry>> {
    const latest = await this.history.latestEvents(threadIds, DISPLAY_EVENT_TYPES, 5);
    const out = new Map<string, AgentConversationEntry>();
    for (const [threadId, events] of latest) {
      for (const event of events) {
        const entry = this.mapper.toEntry(event);
        if (entry) { out.set(threadId, entry); break }
      }
    }
    return out;
  }

  /** One-line card text for a conversation's newest display entry, or `fallback` when there is none. */
  activityLine(latest: AgentConversationEntry | undefined, fallback: string): string {
    if (!latest) return fallback;
    const text = latest.text.replace(/\s+/g, ' ').trim();
    return latest.kind === 'tool' ? `${ latest.toolName || 'Tool' }: ${ text || 'running' }` : text || fallback;
  }

  /** First user message per thread, shortened — used as a list preview. */
  async previews(threadIds: readonly string[]): Promise<Map<string, string>> {
    const first = await this.history.firstUserMessages(threadIds);
    const out = new Map<string, string>();
    for (const [threadId, event] of first) {
      const text = this.renderer.messageText(event.event).replace(/\s+/g, ' ').trim();
      if (text) out.set(threadId, text.length > PREVIEW_CHARS ? `${ text.slice(0, PREVIEW_CHARS) }…` : text);
    }
    return out;
  }
}
