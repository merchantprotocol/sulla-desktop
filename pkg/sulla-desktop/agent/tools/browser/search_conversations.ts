// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { BaseTool, ToolResponse } from '../base';

import { ConversationThreadStore } from '@pkg/agent/database/models/ConversationThreadStore';
import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { ConversationHistoryReader } from '@pkg/agent/services/ConversationHistoryReader';
import { ToolCallSearchFormatter } from '@pkg/agent/services/ToolCallSearchFormatter';
import { ToolCallSearchRequestParser } from '@pkg/agent/services/ToolCallSearchRequest';
import { ToolCallSearchService } from '@pkg/agent/services/ToolCallSearchService';

/** Max messages returned by the `messages` action before tail-trimming. */
const MESSAGES_DEFAULT_LIMIT = 40;
/** Per-message character cap so one long turn can't swamp the transcript. */
const PER_MESSAGE_CHAR_CAP = 600;
/** Overall transcript character budget (keeps the recall payload compact). */
const TRANSCRIPT_CHAR_BUDGET = 8000;

/**
 * Render a single stored message's content (string OR content-block array) to
 * plain text. Tool-use / tool-result / image blocks are collapsed to short
 * placeholders — the recall agent wants the dialogue, not tool plumbing.
 */
function renderMessageText(content: any): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    const parts: string[] = [];
    for (const block of content) {
      if (block?.type === 'text' && typeof block.text === 'string') parts.push(block.text);
      else if (block?.type === 'tool_use') parts.push(`[tool_use: ${ block.name || 'tool' }]`);
      else if (block?.type === 'tool_result') parts.push('[tool_result]');
      else if (block?.type === 'image') parts.push('[image]');
    }
    return parts.join('\n');
  }
  if (content == null) return '';
  try { return JSON.stringify(content); } catch { return String(content); }
}

/**
 * Build a compact transcript string from a list of {role, content} messages.
 * Keeps the most RECENT messages (that's where decisions/outcomes live), caps
 * each turn, and trims from the front to stay under the char budget.
 */
function buildTranscript(messages: Array<{ role?: string; content?: any }>): string {
  const recent = messages.slice(-MESSAGES_DEFAULT_LIMIT);
  const lines: string[] = [];
  for (const m of recent) {
    const role = (m?.role || 'user').toUpperCase();
    let text = renderMessageText(m?.content).trim();
    if (!text) continue;
    if (text.length > PER_MESSAGE_CHAR_CAP) text = `${ text.slice(0, PER_MESSAGE_CHAR_CAP) }… [truncated]`;
    lines.push(`${ role }: ${ text }`);
  }
  let transcript = lines.join('\n\n');
  if (transcript.length > TRANSCRIPT_CHAR_BUDGET) {
    transcript = `… [earlier turns omitted]\n\n${ transcript.slice(-TRANSCRIPT_CHAR_BUDGET) }`;
  }
  return transcript;
}

/**
 * Search Conversations Tool — search past chat conversations, browser visits,
 * and workflow executions stored in the conversation history database. The
 * "search" action also searches message text and every agent's tool calls
 * (including worker jobs) through the shared ToolCallSearchService. Its
 * optional tag filter returns only matching tagged rows and supports an empty query.
 */
export class SearchConversationsWorker extends BaseTool {
  name = '';
  description = '';

  private readonly searchFormatter = new ToolCallSearchFormatter('action:"messages"');
  private readonly requestParser = new ToolCallSearchRequestParser();

  constructor(
    private readonly history: ConversationHistoryReader = new ConversationHistoryReader(),
    private readonly searchService: ToolCallSearchService = new ToolCallSearchService(),
  ) {
    super();
  }

  /** Title/summary hits (unchanged format), then tool-call and message-text hits. */
  private async search(input: any): Promise<ToolResponse> {
    const safeInput = input ?? {};
    const parsed = this.requestParser.parse(safeInput);
    const titleQuery = parsed.ok ? parsed.request.query : '';
    const titleLimit = parsed.ok ? parsed.request.limit : 0;
    // Title/summary matches can't honour tool, outcome, time, agent or job filters, so a filtered search skips them.
    const filtered = parsed.ok ? this.requestParser.hasFilter(parsed.request) : true;
    const titleFetchLimit = parsed.ok
      ? Math.min(100, titleLimit + parsed.request.excludeConversationIds.length)
      : 0;
    const [titleResults, deep] = await Promise.all([
      titleQuery && !filtered
        ? ConversationHistoryModel.search(titleQuery, titleFetchLimit).catch(() => [] as any[])
        : Promise.resolve([] as any[]),
      this.searchService.searchInput(safeInput),
    ]);

    // Excluded conversations stay out of title hits too (their workers are excluded from the deep search).
    const excluded = new Set([
      ...(parsed.ok ? parsed.request.excludeConversationIds : []),
      ...(deep.ok ? deep.result.request.excludeConversationIds : []),
    ]);
    const effectiveLimit = parsed.ok ? titleLimit : (deep.ok ? deep.result.request.limit : 0);
    const titleHits = titleResults
      .filter((r: any) => !excluded.has(r.id) && !(r.thread_id && excluded.has(r.thread_id)))
      .slice(0, effectiveLimit);
    if (!deep.ok && titleHits.length === 0) return { successBoolean: false, responseString: deep.message };

    const sections: string[] = [];
    if (titleHits.length > 0) {
      const lines = titleHits.map((r: any) => {
        const date = new Date(r.last_active_at || r.created_at).toLocaleString();
        const status = r.status === 'active' ? '' : ` [${ r.status }]`;
        const ref = `id=${ r.id }${ r.thread_id ? ` thread=${ r.thread_id }` : '' }`;

        return `  [${ r.type }] ${ r.title || 'Untitled' } — ${ date }${ status }${ r.url ? ` (${ r.url })` : '' }\n      ${ ref }${ r.summary ? `\n      summary: ${ r.summary }` : '' }`;
      });
      sections.push(`Found ${ titleHits.length } conversation(s). Use action:"messages" with a threadId/id to read a transcript:\n${ lines.join('\n') }`);
    }
    if (deep.ok && !this.searchFormatter.isEmpty(deep.result)) sections.push(this.searchFormatter.format(deep.result));
    else if (deep.ok && deep.result.notes.length) sections.push(`Notes:\n${ deep.result.notes.map(note => `- ${ note }`).join('\n') }`);
    else if (!deep.ok) sections.push(`Message and tool-call search: ${ deep.message }`);

    if (sections.length === 0 || (titleHits.length === 0 && deep.ok && this.searchFormatter.isEmpty(deep.result))) {
      const described = deep.ok ? this.searchFormatter.describe(deep.result) : `"${ titleQuery }"`;
      return { successBoolean: true, responseString: `No conversations, messages or tool calls found matching ${ described }.${ sections.length ? `\n\n${ sections.join('\n\n') }` : '' }` };
    }
    return { successBoolean: true, responseString: sections.join('\n\n') };
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    try {
      const action = (input.action as string) || 'search';

      switch (action) {
      case 'search': return await this.search(input);

      case 'recent': {
        const limit = input.limit || 20;
        const type = input.type || undefined;
        const results = await ConversationHistoryModel.getRecent(limit, type);

        if (results.length === 0) {
          return {
            successBoolean: true,
            responseString: `No recent conversations found${ type ? ` of type "${ type }"` : '' }.`,
          };
        }

        const lines = results.map((r: any) => {
          const date = new Date(r.last_active_at || r.created_at).toLocaleString();
          const ref = `id=${ r.id }${ r.thread_id ? ` thread=${ r.thread_id }` : '' }`;

          return `  [${ r.type }] ${ r.title || 'Untitled' } — ${ date } (${ r.message_count || 0 } msgs)${ r.url ? ` ${ r.url }` : '' }\n      ${ ref }`;
        });

        return {
          successBoolean: true,
          responseString: `${ results.length } recent conversation(s). Use action:"messages" with a threadId/id to read a transcript:\n${ lines.join('\n') }`,
        };
      }

      case 'get': {
        if (!input.id && !input.threadId) {
          return { successBoolean: false, responseString: '"id" or "threadId" is required for get action.' };
        }

        let record;

        if (input.threadId) {
          record = await ConversationHistoryModel.getByThread(input.threadId);
        } else {
          record = await ConversationHistoryModel.getById(input.id);
        }

        if (!record) {
          return {
            successBoolean: true,
            responseString: `No conversation found with ${ input.threadId ? `threadId "${ input.threadId }"` : `id "${ input.id }"` }.`,
          };
        }

        const details = [
          `ID: ${ record.id }`,
          `Type: ${ record.type }`,
          `Title: ${ record.title || 'Untitled' }`,
          `Status: ${ record.status }`,
          `Messages: ${ record.message_count || 0 }`,
          `Created: ${ new Date(record.created_at).toLocaleString() }`,
          `Last Active: ${ new Date(record.last_active_at).toLocaleString() }`,
          record.thread_id ? `Thread ID: ${ record.thread_id }` : null,
          record.url ? `URL: ${ record.url }` : null,
          record.summary ? `Summary: ${ record.summary }` : null,
        ].filter(Boolean);

        return {
          successBoolean: true,
          responseString: details.join('\n'),
        };
      }

      case 'messages': {
        if (!input.id && !input.threadId) {
          return { successBoolean: false, responseString: '"id" or "threadId" is required for messages action.' };
        }

        // Resolve the conversation record (for the title header + to learn the
        // thread_id when only the history id was supplied).
        let record = null as Awaited<ReturnType<typeof ConversationHistoryModel.getByThread>> | null;
        if (input.threadId) {
          record = await ConversationHistoryModel.getByThread(input.threadId);
        } else if (input.id) {
          record = await ConversationHistoryModel.getById(input.id);
        }

        const title = record?.title || 'Untitled';
        // Candidate keys to look up the stored transcript, most-specific first.
        const threadKey = input.threadId || record?.thread_id || record?.id || input.id;
        const stateId   = input.id || record?.id;

        // 1) Primary source: the full desktop thread state from the unified
        //    store (conversation_messages payloads + conversation_history.thread_state).
        //    loadThreadState resolves a history id OR a thread id.
        let messages: Array<{ role?: string; content?: any }> = [];
        try {
          let threadState = null as any;
          if (stateId) threadState = await ConversationThreadStore.loadThreadState(stateId);
          if (!threadState && threadKey && threadKey !== stateId) threadState = await ConversationThreadStore.loadThreadState(threadKey);
          const arr = threadState?.thread?.messages;
          if (Array.isArray(arr)) messages = arr;
        } catch { /* fall through to relay mirror */ }

        // 2) Fallback: the mobile-relay mirror (claude_messages), keyed by conversation_id.
        if (messages.length === 0) {
          const convId = record?.id || input.id || input.threadId;
          if (convId) {
            try {
              const rows = await postgresClient.query<{ role: string; content: string }>(`
                SELECT role, content FROM claude_messages
                WHERE conversation_id = $1 AND deleted_at IS NULL
                ORDER BY created_at ASC
              `, [convId]);
              messages = rows.map(r => ({ role: r.role, content: r.content }));
            } catch { /* table may not exist on this install — non-fatal */ }
          }
        }

        // 3) Agent conversations: the Postgres agent transcript, merged with
        //    any chat-store rows (never the ~/sulla/logs files).
        let fromTranscript = false;
        if (messages.length === 0 && threadKey) {
          const events = await this.history.readConversation(threadKey, { eventTypes: ['message', 'tool_call'], limit: MESSAGES_DEFAULT_LIMIT * 5, fromEnd: true });
          messages = events.flatMap((event) => {
            if (event.type === 'message' && event.role && event.event.content != null) return [{ role: event.role, content: event.event.content }];
            if (event.type === 'tool_call') return [{ role: 'assistant', content: `[tool_call: ${ String(event.event.toolName || 'tool') }]` }];
            return [];
          });
          fromTranscript = events.length > 0;
        }

        if (messages.length === 0) {
          return {
            successBoolean: true,
            responseString: `No stored transcript found for ${ input.threadId ? `threadId "${ input.threadId }"` : `id "${ input.id }"` }.${ record ? ` (Conversation "${ title }" exists but its messages are not retrievable.)` : '' }`,
          };
        }

        const transcript = buildTranscript(messages);
        const header = `Conversation: ${ title }${ record?.last_active_at ? ` — last active ${ new Date(record.last_active_at).toLocaleString() }` : '' } (${ messages.length } ${ fromTranscript ? 'recent transcript entries' : 'messages stored' })`;

        return {
          successBoolean: true,
          responseString: `${ header }\n\n${ transcript }`,
        };
      }

      default:
        return { successBoolean: false, responseString: `Unknown action: ${ action }. Use search, recent, get, or messages.` };
      }
    } catch (error) {
      return { successBoolean: false, responseString: `Conversation search failed: ${ (error as Error).message }` };
    }
  }
}
