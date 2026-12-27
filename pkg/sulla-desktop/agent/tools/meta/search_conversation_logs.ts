// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

import {
  AgentTranscriptQueryRepository,
  type AgentTranscriptEvent,
} from '../../database/models/AgentTranscriptQueryRepository';
import { ConversationMessageQueryRepository } from '../../database/models/ConversationMessageQueryRepository';
import { getSullaLogger } from '../../services/SullaLogger';
import { BaseTool, ToolResponse } from '../base';
import {
  ChatStallTraceRecordProjector,
  type ChatStallTraceEpisode,
  type ChatStallTraceProjection,
} from './ChatStallTraceRecordProjector';

/** Events shown per thread when a thread is read without a keyword. */
const THREAD_TAIL_EVENTS = 10;

/** Renders one stored transcript event as a single searchable result line. */
class ConversationLogLineFormatter {
  line(event: AgentTranscriptEvent): string {
    let body: string;
    try { body = JSON.stringify(event.event ?? {}) } catch { body = '{}' }
    return `${ event.threadId } #${ event.id } ${ event.eventAt ?? '' } ${ event.eventType ?? 'event' }: ${ body }`;
  }
}

/**
 * Read-only search over stored conversation history for the Conversation
 * Reader. Everything comes from Postgres — the agent transcript
 * (agent_transcript_messages) plus the chat store (conversation_messages) —
 * never from `~/sulla/logs` files, so results are the same whether training
 * logs are on or off and after those files are deleted or edited.
 *  - thread_id: that conversation's newest events, or its events matching
 *    `keyword`.
 *  - no thread_id: threads with activity in the recency window (since /
 *    days), or events in that window matching `keyword`.
 *  - diagnostic_mode chat_stall_trace: validated, payload-free chat stall
 *    trace metadata from the transcript's `chat_stall_trace` events.
 * Every query has a time limit and a row cap; capped results say so.
 */
export class SearchConversationLogsWorker extends BaseTool {
  name = '';
  description = '';

  private readonly traceProjector = new ChatStallTraceRecordProjector();
  private readonly formatter = new ConversationLogLineFormatter();

  constructor(
    private readonly transcript: AgentTranscriptQueryRepository = new AgentTranscriptQueryRepository(undefined, undefined, getSullaLogger()),
    private readonly chatMessages: ConversationMessageQueryRepository = new ConversationMessageQueryRepository(),
  ) {
    super();
  }

  protected async _validatedCall(input: any): Promise<ToolResponse> {
    const threadId = typeof input.thread_id === 'string' ? input.thread_id.trim() : '';
    const rawKeyword = typeof input.keyword === 'string' ? input.keyword : '';
    const diagnosticMode = input.diagnostic_mode;
    if (diagnosticMode !== undefined && diagnosticMode !== 'chat_stall_trace') {
      return { successBoolean: false, responseString: 'Unsupported diagnostic mode.' };
    }
    if (diagnosticMode === 'chat_stall_trace' && rawKeyword.length > 512) {
      return { successBoolean: true, responseString: 'No chat stall trace records matched the provided filter.' };
    }
    const keyword = rawKeyword.trim().toLowerCase();
    const days = input.days !== undefined && Number.isFinite(Number(input.days)) ? Number(input.days) : undefined;
    const since = typeof input.since === 'string' ? input.since.trim() : '';
    const limit = this.resolveLimit(input.limit);

    let cutoffMs: number | undefined;
    if (!threadId) {
      if (since) {
        const t = Date.parse(since);
        if (!Number.isNaN(t)) cutoffMs = t;
      } else if (days !== undefined) {
        cutoffMs = Date.now() - days * 24 * 60 * 60 * 1000;
      }
    }

    try {
      if (diagnosticMode === 'chat_stall_trace') {
        return await this.searchChatStallTrace(threadId, cutoffMs, keyword, rawKeyword, limit);
      }
      if (threadId) return keyword ? await this.searchThread(threadId, keyword, limit) : await this.readThreadTail(threadId);
      return keyword ? await this.searchWindow(keyword, cutoffMs, limit) : await this.listWindow(cutoffMs, limit);
    } catch (err: any) {
      return {
        successBoolean: false,
        responseString: diagnosticMode === 'chat_stall_trace'
          ? 'Could not read chat stall trace records from the database.'
          : `Conversation history search failed: ${ err?.message || err }`,
      };
    }
  }

  private async readThreadTail(threadId: string): Promise<ToolResponse> {
    const events = await this.transcript.listThreadEvents(threadId, { limit: THREAD_TAIL_EVENTS, fromEnd: true });
    if (events.length === 0) {
      const chat = await this.chatMessages.listByConversation(await this.chatMessages.relatedIds(threadId), { limit: THREAD_TAIL_EVENTS, fromEnd: true });
      if (chat.length === 0) return { successBoolean: true, responseString: `No stored conversation history found for thread ${ threadId }.` };
      const lines = chat.map(row => `${ row.conversationId } ${ row.createdAt ?? '' } message ${ row.role }: ${ row.content ?? '' }`);
      return { successBoolean: true, responseString: `── ${ threadId } (chat messages, newest ${ chat.length }) ──\n${ lines.join('\n') }` };
    }
    return {
      successBoolean: true,
      responseString: `── ${ threadId } (newest ${ events.length } transcript event(s)) ──\n${ events.map(event => this.formatter.line(event)).join('\n') }`,
    };
  }

  private async searchThread(threadId: string, keyword: string, limit: number | undefined): Promise<ToolResponse> {
    const ids = await this.chatMessages.relatedIds(threadId);
    const transcriptMatches = (await Promise.all(ids.map(id => this.transcript.searchEvents({ keyword, threadId: id, limit }))))
      .flat()
      .map(event => this.formatter.line(event));
    const chatMatches = (await this.chatMessages.listByConversation(ids))
      .filter(row => (row.content ?? '').toLowerCase().includes(keyword))
      .map(row => `${ row.conversationId } ${ row.createdAt ?? '' } message ${ row.role }: ${ row.content ?? '' }`);
    return this.matchResponse(keyword, [...transcriptMatches, ...chatMatches], limit, `thread ${ threadId }`);
  }

  private async searchWindow(keyword: string, cutoffMs: number | undefined, limit: number | undefined): Promise<ToolResponse> {
    const [events, chatHits] = await Promise.all([
      this.transcript.searchEvents({ keyword, sinceMs: cutoffMs, limit }),
      this.chatMessages.searchContent({ terms: [keyword], limit }),
    ]);
    const chatLines = chatHits
      .filter(hit => cutoffMs === undefined || (hit.createdAt !== null && Date.parse(hit.createdAt) >= cutoffMs))
      .map(hit => `${ hit.threadId ?? hit.conversationId } ${ hit.createdAt ?? '' } message ${ hit.role }: …${ hit.snippet }…`);
    const window = cutoffMs !== undefined ? `since ${ new Date(cutoffMs).toISOString() }` : 'all stored conversations';
    return this.matchResponse(keyword, [...events.map(event => this.formatter.line(event)), ...chatLines], limit, window);
  }

  private async listWindow(cutoffMs: number | undefined, limit: number | undefined): Promise<ToolResponse> {
    const { threads, scanCapped } = await this.transcript.listRecentThreads({ sinceMs: cutoffMs, limit, readYourWrites: true });
    if (threads.length === 0) {
      return {
        successBoolean: true,
        responseString: cutoffMs !== undefined
          ? `No conversation activity since ${ new Date(cutoffMs).toISOString() }.`
          : 'No stored conversation activity found.',
      };
    }
    const lines = threads.map(thread => `${ thread.threadId } — last event ${ thread.lastEventAt ?? 'unknown' } (${ thread.eventCount } event(s) in window)`);
    const coverage = scanCapped ? '\n(Coverage: only the most recent transcript activity was scanned; narrow with since/days or a keyword.)' : '';
    return {
      successBoolean: true,
      responseString: `${ threads.length } thread(s) with conversation activity in the recency window:\n${ lines.join('\n') }${ coverage }`,
    };
  }

  private matchResponse(keyword: string, matches: string[], limit: number | undefined, scope: string): ToolResponse {
    const shown = limit === undefined ? matches : matches.slice(0, limit);
    if (shown.length === 0) {
      return { successBoolean: true, responseString: `No stored events matching "${ keyword }" found in ${ scope }.` };
    }
    return { successBoolean: true, responseString: `${ shown.length } matching event(s) for "${ keyword }":\n${ shown.join('\n') }` };
  }

  private async searchChatStallTrace(
    requestedThreadId: string,
    cutoffMs: number | undefined,
    keyword: string,
    rawKeyword: string,
    limit: number | undefined,
  ): Promise<ToolResponse> {
    const rows = await this.transcript.listEventsByType('chat_stall_trace', {
      threadId: requestedThreadId || undefined,
      sinceMs:  cutoffMs,
    });
    const timeline: ChatStallTraceProjection[] = [];
    const seenEvents = new Set<string>();

    for (const row of rows) {
      const projected = this.traceProjector.project(row.event, row.threadId, requestedThreadId || undefined);
      if (!projected) continue;
      const identity = JSON.stringify([projected.threadId, projected.eventId]);
      if (seenEvents.has(identity)) continue;
      seenEvents.add(identity);
      if (keyword && !this.matchesTraceKeyword(projected, keyword, rawKeyword)) continue;
      this.keepMostRecent(timeline, projected, limit);
    }

    timeline.sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts) || a.eventId.localeCompare(b.eventId));
    const episodes = this.buildEpisodes(timeline);
    if (timeline.length === 0) {
      return {
        successBoolean: true,
        responseString: requestedThreadId
          ? 'No chat stall trace records matched for the requested thread.'
          : 'No chat stall trace records matched in the stored conversation history.',
      };
    }

    return {
      successBoolean: true,
      responseString: JSON.stringify({ mode: 'chat_stall_trace', episodes, timeline }, null, 2),
    };
  }

  private matchesTraceKeyword(record: ChatStallTraceProjection, keyword: string, rawKeyword: string): boolean {
    if (JSON.stringify(record).toLowerCase().includes(keyword)) return true;
    if (rawKeyword.length === 0 || rawKeyword.length > 512) return false;
    const lookup = /^[a-f0-9]{64}$/i.test(rawKeyword)
      ? rawKeyword.toLowerCase()
      : createHash('sha256').update(rawKeyword, 'utf8').digest('hex');
    return [record.runId, record.clientRunId, record.callId].some(identifier => identifier === lookup);
  }

  private resolveLimit(value: unknown): number | undefined {
    if (value === undefined || value === null) return undefined;
    const limit = Number(value);
    if (!Number.isFinite(limit) || limit <= 0) return undefined;
    return Math.max(1, Math.floor(limit));
  }

  private buildEpisodes(timeline: ChatStallTraceProjection[]): ChatStallTraceEpisode[] {
    const episodes: ChatStallTraceEpisode[] = [];
    const active = new Map<string, ChatStallTraceEpisode>();
    for (const event of timeline) {
      if ((event.phase !== 'stall_enter' && event.phase !== 'stall_clear') || !event.indicator) continue;
      const run = event.runId ?? event.clientRunId;
      const key = run ? `${ event.threadId }:${ run }:${ event.indicator }` : undefined;
      if (event.phase === 'stall_enter' && event.transition === 'entered') {
        const episode: ChatStallTraceEpisode = {
          eventId: event.eventId,
          threadId: event.threadId,
          ...(event.runId !== undefined ? { runId: event.runId } : {}),
          ...(event.clientRunId !== undefined ? { clientRunId: event.clientRunId } : {}),
          indicator: event.indicator,
          startedAt: event.ts,
          ...(event.quietMs !== undefined ? { quietMs: event.quietMs } : {}),
          ...(event.lastActivityAt !== undefined ? { lastActivityAt: event.lastActivityAt } : {}),
        };
        episodes.push(episode);
        if (key) active.set(key, episode);
      } else if (event.phase === 'stall_clear' && event.transition === 'cleared') {
        const episode = key ? active.get(key) : undefined;
        if (!key || !episode) continue;
        episode.clearEventId = event.eventId;
        episode.clearedAt = event.ts;
        active.delete(key);
      }
    }
    return episodes;
  }

  private keepMostRecent(timeline: ChatStallTraceProjection[], candidate: ChatStallTraceProjection, limit?: number): void {
    if (limit === undefined) {
      timeline.push(candidate);
      return;
    }
    let lower = 0;
    let upper = timeline.length;
    while (lower < upper) {
      const middle = Math.floor((lower + upper) / 2);
      const candidateIsNewer = Date.parse(candidate.ts) > Date.parse(timeline[middle].ts)
        || (candidate.ts === timeline[middle].ts && candidate.eventId.localeCompare(timeline[middle].eventId) < 0);
      if (candidateIsNewer) upper = middle;
      else lower = middle + 1;
    }
    if (lower >= limit) return;
    timeline.splice(lower, 0, candidate);
    if (timeline.length > limit) timeline.pop();
  }
}
