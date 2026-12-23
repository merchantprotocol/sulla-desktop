// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import {
  AgentTranscriptQueryRepository,
  type AgentTranscriptEvent,
} from '../database/models/AgentTranscriptQueryRepository';
import {
  ConversationMessageQueryRepository,
  type ConversationMessageRecord,
} from '../database/models/ConversationMessageQueryRepository';
import { getSullaLogger } from './SullaLogger';

/** One event of a conversation's history, from either Postgres source. */
export interface ConversationHistoryEvent {
  /** Stable per-source identity: `t:<transcript id>` or `c:<conversation_messages id>`. */
  key:      string;
  source:   'transcript' | 'chat';
  threadId: string;
  type:     string;
  role:     string | null;
  ts:       string | null;
  /** The event object as stored (transcript) or rebuilt from the chat row (chat). */
  event:    Record<string, unknown>;
}

/** One conversation that matched a content search. */
export interface ConversationSearchHit {
  id:           string;
  matchedTerms: string[];
  hitCount:     number;
  latestAt:     string | null;
  snippet:      string;
}

/** Turns stored message content (string or content-block array) into display text. */
export class ConversationContentRenderer {
  render(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      const parts: string[] = [];
      for (const block of content as any[]) {
        if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
        else if (block?.type === 'tool_use') parts.push(`[tool_use: ${ block.name || 'tool' }]`);
        else if (block?.type === 'tool_result') parts.push('[tool_result]');
        else if (block?.type === 'image') parts.push('[image]');
      }
      return parts.join('\n');
    }
    if (content === null || content === undefined) return '';
    try { return JSON.stringify(content) } catch { return String(content) }
  }

  /**
   * The text of a stored message event. A row the transcript writer stored
   * as a size stub says so instead of pretending the message was empty.
   */
  messageText(event: Record<string, unknown>): string {
    const stub = this.storageStub(event);
    if (stub) return stub;
    return this.render(event.content);
  }

  storageStub(event: Record<string, unknown>): string | null {
    const storage = event._transcript_storage as { truncated?: unknown; original_byte_size?: unknown } | undefined;
    if (!storage || storage.truncated !== true) return null;
    const bytes = Number(storage.original_byte_size);
    return `[stored without its body: ${ Number.isFinite(bytes) ? `${ bytes } bytes` : 'too large' }]`;
  }
}

/**
 * The single place history readers get a past conversation from. It merges
 * the agent transcript (agent_transcript_messages, keyed by thread id) with
 * the chat store (conversation_messages, keyed by conversation id) so chat
 * tabs never depend on transcript-row retention, and nothing reads
 * `~/sulla/logs` files. Training logs being on or off changes nothing here.
 */
export class ConversationHistoryReader {
  constructor(
    private readonly transcript: AgentTranscriptQueryRepository = new AgentTranscriptQueryRepository(undefined, undefined, getSullaLogger()),
    private readonly chat: ConversationMessageQueryRepository = new ConversationMessageQueryRepository(),
    private readonly renderer: ConversationContentRenderer = new ConversationContentRenderer(),
  ) {}

  /**
   * A conversation's events in order (event time, then source order), from
   * both stores. A message present in both is kept once. `fromEnd` keeps the
   * newest `limit` events.
   */
  async readConversation(id: string, options: { limit?: number; fromEnd?: boolean; eventTypes?: readonly string[] } = {}): Promise<ConversationHistoryEvent[]> {
    if (!id) return [];
    const ids = await this.chat.relatedIds(id);
    const [transcriptLists, chatRecords] = await Promise.all([
      Promise.all(ids.map(threadId => this.transcript.listThreadEvents(threadId, {
        eventTypes: options.eventTypes,
        limit:      options.limit,
        fromEnd:    options.fromEnd,
      }))),
      this.wantsChatRows(options.eventTypes)
        ? this.chat.listByConversation(ids, { limit: options.limit, fromEnd: options.fromEnd })
        : Promise.resolve([] as ConversationMessageRecord[]),
    ]);
    const transcriptEvents = transcriptLists.flat().map(event => this.fromTranscript(event));
    const chatEvents = chatRecords.map(record => this.fromChat(record))
      .filter(event => !options.eventTypes?.length || options.eventTypes.includes(event.type));
    const merged = this.ordered([...transcriptEvents, ...this.withoutDuplicates(chatEvents, transcriptEvents)]);
    const limit = Number(options.limit);
    if (!Number.isFinite(limit) || limit <= 0 || merged.length <= limit) return merged;
    return options.fromEnd ? merged.slice(-limit) : merged.slice(0, limit);
  }

  /** Conversations whose messages mention any term, best match first. */
  async searchConversations(options: {
    terms:                  readonly string[];
    limit:                  number;
    excludeThreadPrefixes?: readonly string[];
    rowLimit?:              number;
  }): Promise<ConversationSearchHit[]> {
    const rowLimit = options.rowLimit ?? 2_000;
    const [transcriptHits, chatHits] = await Promise.all([
      this.transcript.searchMessages({ terms: options.terms, limit: rowLimit, excludeThreadPrefixes: options.excludeThreadPrefixes }),
      this.chat.searchContent({ terms: options.terms, limit: rowLimit }),
    ]);
    const excluded = (id: string) => (options.excludeThreadPrefixes ?? []).some(prefix => id.startsWith(prefix));
    const byConversation = new Map<string, { terms: Set<string>; hitCount: number; latestAt: string | null; snippet: string }>();
    const add = (id: string, terms: string[], at: string | null, snippet: string) => {
      if (excluded(id)) return;
      const hit = byConversation.get(id) ?? { terms: new Set<string>(), hitCount: 0, latestAt: null, snippet: '' };
      for (const term of terms) hit.terms.add(term);
      hit.hitCount += Math.max(1, terms.length);
      if (!hit.latestAt || (at && at > hit.latestAt)) hit.latestAt = at ?? hit.latestAt;
      if (!hit.snippet && snippet) hit.snippet = snippet;
      byConversation.set(id, hit);
    };
    for (const hit of transcriptHits) add(hit.threadId, hit.matchedTerms, hit.eventAt, hit.snippet);
    for (const hit of chatHits) add(hit.threadId ?? hit.conversationId, hit.matchedTerms, hit.createdAt, hit.snippet);
    return [...byConversation.entries()]
      .map(([id, hit]) => ({ id, matchedTerms: [...hit.terms], hitCount: hit.hitCount, latestAt: hit.latestAt, snippet: hit.snippet }))
      .sort((a, b) => b.matchedTerms.length - a.matchedTerms.length || b.hitCount - a.hitCount || (b.latestAt ?? '').localeCompare(a.latestAt ?? ''))
      .slice(0, Math.max(1, options.limit));
  }

  /** Threads with recent message activity in the transcript, newest first. */
  listRecentConversations(options: { limit: number; excludeThreadPrefixes?: readonly string[]; sinceMs?: number }) {
    return this.transcript.listRecentThreads({
      eventTypes:            ['message'],
      limit:                 options.limit,
      sinceMs:               options.sinceMs,
      excludeThreadPrefixes: options.excludeThreadPrefixes,
    });
  }

  /** First user message text per thread (a conversation's title line). */
  async firstUserMessages(threadIds: readonly string[]): Promise<Map<string, ConversationHistoryEvent>> {
    const first = await this.transcript.firstEventPerThread(threadIds, 'message', 'user');
    return new Map([...first.entries()].map(([threadId, event]) => [threadId, this.fromTranscript(event)]));
  }

  /** Message counts per thread from the transcript. */
  countMessages(threadIds: readonly string[]): Promise<Map<string, number>> {
    return this.transcript.countEventsPerThread(threadIds, 'message');
  }

  /** The newest `perThread` events of the given types for each thread. */
  async latestEvents(threadIds: readonly string[], eventTypes: readonly string[], perThread = 1): Promise<Map<string, ConversationHistoryEvent[]>> {
    const latest = await this.transcript.latestEventsPerThread(threadIds, eventTypes, perThread);
    return new Map([...latest.entries()].map(([threadId, events]) => [threadId, events.map(event => this.fromTranscript(event))]));
  }

  /** The completed tool_call event for one tool call id, from either store. */
  async findToolCallResult(threadId: string, toolCallId: string): Promise<Record<string, unknown> | null> {
    const stored = await this.transcript.findToolCallResult(threadId, toolCallId);
    if (stored?.event && !this.renderer.storageStub(stored.event)) return stored.event;
    const ids = await this.chat.relatedIds(threadId);
    const chatRows = await this.chat.listByConversation(ids, { limit: 5_000, fromEnd: true });
    const match = [...chatRows].reverse().find(row => row.toolCallId === toolCallId && row.toolResult !== null && row.toolResult !== undefined);
    if (match) return this.fromChat(match).event;
    return stored?.event ?? null;
  }

  private wantsChatRows(eventTypes?: readonly string[]): boolean {
    return !eventTypes?.length || eventTypes.includes('message') || eventTypes.includes('tool_call');
  }

  private fromTranscript(event: AgentTranscriptEvent): ConversationHistoryEvent {
    const stored = event.event ?? {};
    return {
      key:      `t:${ event.id }`,
      source:   'transcript',
      threadId: event.threadId,
      type:     event.eventType ?? String(stored.type ?? ''),
      role:     event.role ?? (typeof stored.role === 'string' ? stored.role : null),
      ts:       typeof stored.ts === 'string' ? stored.ts : event.eventAt,
      event:    stored,
    };
  }

  private fromChat(record: ConversationMessageRecord): ConversationHistoryEvent {
    const isTool = record.role === 'tool' || (record.toolName !== null && record.toolResult !== null && record.toolResult !== undefined);
    const event: Record<string, unknown> = isTool
      ? {
          ts:   record.createdAt,
          type: 'tool_call',
          toolName: record.toolName ?? 'tool',
          ...(record.toolCallId ? { toolCallId: record.toolCallId } : {}),
          ...(record.toolResult !== null && record.toolResult !== undefined ? { result: record.toolResult } : {}),
        }
      : { ts: record.createdAt, type: 'message', role: record.role, content: record.content ?? '' };
    return {
      key:      `c:${ record.id }`,
      source:   'chat',
      threadId: record.threadId ?? record.conversationId,
      type:     String(event.type),
      role:     isTool ? null : record.role,
      ts:       record.createdAt,
      event,
    };
  }

  /** Drop chat rows that the transcript already holds (same role and text). */
  private withoutDuplicates(chatEvents: ConversationHistoryEvent[], transcriptEvents: ConversationHistoryEvent[]): ConversationHistoryEvent[] {
    const seen = new Map<string, number>();
    for (const event of transcriptEvents) {
      const key = this.identity(event);
      if (key) seen.set(key, (seen.get(key) ?? 0) + 1);
    }
    return chatEvents.filter((event) => {
      const key = this.identity(event);
      const count = key ? seen.get(key) ?? 0 : 0;
      if (!key || count === 0) return true;
      seen.set(key, count - 1);
      return false;
    });
  }

  private identity(event: ConversationHistoryEvent): string | null {
    if (event.type === 'message') return `m\u0000${ event.role ?? '' }\u0000${ this.renderer.messageText(event.event).trim() }`;
    if (event.type === 'tool_call' && typeof event.event.toolCallId === 'string') return `t\u0000${ event.event.toolCallId }`;
    return null;
  }

  private ordered(events: ConversationHistoryEvent[]): ConversationHistoryEvent[] {
    return events
      .map((event, index) => ({ event, index, at: event.ts ? Date.parse(event.ts) : Number.NaN }))
      .sort((a, b) => {
        const aAt = Number.isFinite(a.at) ? a.at : Number.POSITIVE_INFINITY;
        const bAt = Number.isFinite(b.at) ? b.at : Number.POSITIVE_INFINITY;
        return aAt - bAt || a.index - b.index;
      })
      .map(entry => entry.event);
  }
}
