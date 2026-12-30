// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../PostgresClient';
import { PromptSnapshotReferenceResolver, type PromptReferenceRow } from '../../services/PromptSnapshotReferenceResolver';

/**
 * One stored transcript event, read back from agent_transcript_messages.
 * `event` is the stored event object exactly as the transcript writer saved it
 * (the same shape SullaLogger emits: `type`, `ts`, `role`, `content`, ...).
 */
export interface AgentTranscriptEvent {
  /** agent_transcript_messages.id as a decimal string; increases in insertion order (a late spool replay gets a higher id). */
  id:        string;
  threadId:  string;
  eventType: string | null;
  role:      string | null;
  eventAt:   string | null;
  agentId:   string | null;
  jobId:     string | null;
  taskIndex: number | null;
  event:     Record<string, unknown> | null;
}

/** A message row that matched a content search, with a short snippet around the first hit. */
export interface AgentTranscriptMessageHit {
  id:           string;
  threadId:     string;
  role:         string | null;
  eventAt:      string | null;
  matchedTerms: string[];
  snippet:      string;
}

/** A thread seen in the transcript within the scanned window. */
export interface AgentTranscriptThreadActivity {
  threadId:    string;
  lastEventAt: string | null;
  eventCount:  number;
}

export interface AgentTranscriptQueryLimits {
  /** Per-statement time limit; every read is bounded so history reads never hang a caller. */
  statementTimeoutMs: number;
  /** Hard cap on rows any single read returns. */
  maxRows:            number;
  /** Hard cap on newest rows scanned when grouping recent activity by thread. */
  maxScanRows:        number;
  /** Max threads per batched per-thread lookup. */
  maxThreads:         number;
  /** Max search terms per content search. */
  maxTerms:           number;
}

export const DEFAULT_AGENT_TRANSCRIPT_QUERY_LIMITS: AgentTranscriptQueryLimits = Object.freeze({
  statementTimeoutMs: 8_000,
  maxRows:            5_000,
  maxScanRows:        200_000,
  maxThreads:         500,
  maxTerms:           8,
});

interface TranscriptRow {
  id:         string;
  thread_id:  string;
  event_type: string | null;
  role:       string | null;
  event_at:   Date | string | null;
  agent_id:   string | null;
  job_id:     string | null;
  task_index: number | null;
  raw_event:  unknown;
}

/** Conversation order key; matches the indexes added by migration 0192. */
const ORDER_KEY = 'COALESCE(event_at, ingested_at)';

const EVENT_COLUMNS = `id::text AS id, thread_id, event_type, role, event_at, agent_id, job_id, task_index, raw_event`;

type TranscriptDatabase = Pick<PostgresClient, 'query' | 'withStatementTimeout'>;

export interface AgentTranscriptQueryReadBarrier {
  flushThreadForRead(threadId: string): Promise<boolean>;
  flushAllForRead(): Promise<boolean>;
}

/**
 * Read side of the Postgres agent transcript. Every reader of past
 * conversations (recall, log search, chat stall trace, Agents tab, resume,
 * tool payload lookup) gets the conversation from here, never from
 * `~/sulla/logs` files, so history is the same whether training logs are on
 * or off and survives those files being deleted or edited.
 *
 * Polling and aggregate reads, plus direct readers such as
 * ToolCallSearchRepository, SessionTelemetryRepository, and
 * TranscriptReadRepository, are eventually consistent (normally up to the
 * 250 ms batch window; longer during outages or replay). Interactive
 * single-thread history, restart-resume recovery, and explicit
 * search_conversation_logs reads use a best-effort barrier.
 *
 * Every query runs under a statement time limit and a row cap.
 */
export class AgentTranscriptQueryRepository {
  constructor(
    private readonly database: TranscriptDatabase = postgresClient,
    private readonly limits: AgentTranscriptQueryLimits = DEFAULT_AGENT_TRANSCRIPT_QUERY_LIMITS,
    private readonly readBarrier: AgentTranscriptQueryReadBarrier | null = null,
    private readonly promptSnapshots: PromptSnapshotReferenceResolver = new PromptSnapshotReferenceResolver(),
  ) {}

  /**
   * Events of one thread in conversation order: event time, then insertion
   * id (a spool replay can insert an older event after newer ones, so id
   * alone is not the order). `fromEnd` keeps the newest `limit` events (still
   * returned oldest-first).
   */
  async listThreadEvents(threadId: string, options: {
    eventTypes?: readonly string[];
    limit?:      number;
    fromEnd?:    boolean;
  } = {}): Promise<AgentTranscriptEvent[]> {
    if (!threadId) return [];
    await this.flushBeforeRead(threadId);
    const params: unknown[] = [threadId];
    const filters = [
      'thread_id = $1',
      "NOT (event_type = 'prompt_snapshot' AND raw_event->>'snapshotSource' = 'cli_event_prompt')",
    ];
    if (options.eventTypes?.length) {
      params.push([...options.eventTypes]);
      filters.push(`event_type = ANY($${ params.length }::text[])`);
    }
    params.push(this.rowCap(options.limit));
    const order = options.fromEnd ? 'DESC' : 'ASC';
    const rows = await this.read<TranscriptRow>(`
      SELECT ${ EVENT_COLUMNS }
      FROM agent_transcript_messages
      WHERE ${ filters.join(' AND ') }
      ORDER BY ${ ORDER_KEY } ${ order }, id ${ order }
      LIMIT $${ params.length }
    `, params);
    const events = await this.events(rows);
    return options.fromEnd ? events.reverse() : events;
  }

  /** The first event per thread matching the type (and optional role). */
  async firstEventPerThread(threadIds: readonly string[], eventType: string, role?: string): Promise<Map<string, AgentTranscriptEvent>> {
    return this.edgeEventPerThread(threadIds, [eventType], 'ASC', 1, role).then(rows => this.firstByThread(rows));
  }

  /**
   * The newest `perThread` events per thread among the given types, newest
   * first. Batched: one statement for the whole thread set.
   */
  async latestEventsPerThread(threadIds: readonly string[], eventTypes: readonly string[], perThread = 1): Promise<Map<string, AgentTranscriptEvent[]>> {
    const rows = await this.edgeEventPerThread(threadIds, eventTypes, 'DESC', Math.max(1, Math.min(perThread, 20)));
    const byThread = new Map<string, AgentTranscriptEvent[]>();
    for (const row of rows) {
      const list = byThread.get(row.threadId) ?? [];
      list.push(row);
      byThread.set(row.threadId, list);
    }
    return byThread;
  }

  /** Number of stored events of one type per thread. */
  async countEventsPerThread(threadIds: readonly string[], eventType: string): Promise<Map<string, number>> {
    const ids = this.threadSet(threadIds);
    if (ids.length === 0) return new Map();
    const rows = await this.read<{ thread_id: string; total: string }>(`
      SELECT thread_id, count(*)::text AS total
      FROM agent_transcript_messages
      WHERE thread_id = ANY($1::text[]) AND event_type = $2
      GROUP BY thread_id
    `, [ids, eventType]);
    return new Map(rows.map(row => [row.thread_id, Number(row.total)]));
  }

  /**
   * Threads with recent transcript activity, newest first. Only the newest
   * `maxScanRows` matching rows are grouped, so the result says whether the
   * scan reached its cap.
   */
  async listRecentThreads(options: {
    eventTypes?:            readonly string[];
    sinceMs?:               number;
    limit?:                 number;
    excludeThreadPrefixes?: readonly string[];
    /** Opt in only for command reads that promise to include immediately logged rows. */
    readYourWrites?:        boolean;
  } = {}): Promise<{ threads: AgentTranscriptThreadActivity[]; scanCapped: boolean }> {
    if (options.readYourWrites) await this.flushAllBeforeRead();
    const params: unknown[] = [];
    const filters: string[] = [];
    if (options.eventTypes?.length) {
      params.push([...options.eventTypes]);
      filters.push(`event_type = ANY($${ params.length }::text[])`);
    }
    if (options.sinceMs !== undefined && Number.isFinite(options.sinceMs)) {
      params.push(new Date(options.sinceMs).toISOString());
      filters.push(`COALESCE(event_at, ingested_at) >= $${ params.length }::timestamptz`);
    }
    if (options.excludeThreadPrefixes?.length) {
      params.push(options.excludeThreadPrefixes.map(prefix => `${ this.escapeLike(prefix) }%`));
      filters.push(`NOT (thread_id LIKE ANY($${ params.length }::text[]))`);
    }
    params.push(this.limits.maxScanRows);
    const scanParam = params.length;
    params.push(this.rowCap(options.limit));
    const rows = await this.read<{ thread_id: string; last_event_at: Date | string | null; event_count: string; scanned: string }>(`
      WITH scanned AS (
        SELECT thread_id, COALESCE(event_at, ingested_at) AS seen_at
        FROM agent_transcript_messages
        ${ filters.length ? `WHERE ${ filters.join(' AND ') }` : '' }
        ORDER BY COALESCE(event_at, ingested_at) DESC, id DESC
        LIMIT $${ scanParam }
      )
      SELECT thread_id, max(seen_at) AS last_event_at, count(*)::text AS event_count,
             (SELECT count(*) FROM scanned)::text AS scanned
      FROM scanned
      GROUP BY thread_id
      ORDER BY max(seen_at) DESC
      LIMIT $${ params.length }
    `, params);
    return {
      threads: rows.map(row => ({
        threadId:    row.thread_id,
        lastEventAt: this.iso(row.last_event_at),
        eventCount:  Number(row.event_count),
      })),
      scanCapped: rows.length > 0 && Number(rows[0].scanned) >= this.limits.maxScanRows,
    };
  }

  /**
   * Message rows whose content contains any of the terms (case-insensitive),
   * newest first. Each hit reports which terms matched and a snippet around
   * the earliest one.
   */
  async searchMessages(options: {
    terms:                  readonly string[];
    limit?:                 number;
    excludeThreadPrefixes?: readonly string[];
    snippetRadius?:         number;
  }): Promise<AgentTranscriptMessageHit[]> {
    const terms = this.normalizeTerms(options.terms);
    if (terms.length === 0) return [];
    const params: unknown[] = [terms];
    const termFilters = terms.map((term) => {
      params.push(`%${ this.escapeLike(term) }%`);
      return `(raw_event->>'content') ILIKE $${ params.length }`;
    });
    const filters = [`event_type = 'message'`, `(${ termFilters.join(' OR ') })`];
    if (options.excludeThreadPrefixes?.length) {
      params.push(options.excludeThreadPrefixes.map(prefix => `${ this.escapeLike(prefix) }%`));
      filters.push(`NOT (thread_id LIKE ANY($${ params.length }::text[]))`);
    }
    params.push(Math.max(20, Math.min(options.snippetRadius ?? 160, 2_000)));
    const radiusParam = params.length;
    params.push(this.rowCap(options.limit));
    const rows = await this.read<{
      id: string; thread_id: string; role: string | null; event_at: Date | string | null;
      matched_terms: string[] | null; snippet: string | null;
    }>(`
      WITH hits AS (
        SELECT id, thread_id, role, event_at, raw_event->>'content' AS content
        FROM agent_transcript_messages
        WHERE ${ filters.join(' AND ') }
        ORDER BY id DESC
        LIMIT $${ params.length }
      )
      SELECT hits.id::text AS id, hits.thread_id, hits.role, hits.event_at,
             matched.terms AS matched_terms,
             substr(hits.content, GREATEST(1, matched.first_pos - $${ radiusParam }::int), $${ radiusParam }::int * 2) AS snippet
      FROM hits
      CROSS JOIN LATERAL (
        SELECT array_agg(term) FILTER (WHERE pos > 0) AS terms,
               min(pos) FILTER (WHERE pos > 0) AS first_pos
        FROM (
          SELECT term, strpos(lower(hits.content), term) AS pos
          FROM unnest($1::text[]) AS term
        ) positions
      ) matched
      ORDER BY hits.id DESC
    `, params);
    return rows.map(row => ({
      id:           row.id,
      threadId:     row.thread_id,
      role:         row.role,
      eventAt:      this.iso(row.event_at),
      matchedTerms: row.matched_terms ?? [],
      snippet:      row.snippet ?? '',
    }));
  }

  /**
   * Events whose stored JSON contains the keyword (case-insensitive), newest
   * first; optionally scoped to one thread and/or a time window.
   */
  async searchEvents(options: { keyword: string; threadId?: string; sinceMs?: number; limit?: number }): Promise<AgentTranscriptEvent[]> {
    const keyword = options.keyword.trim();
    if (!keyword) return [];
    if (options.threadId) await this.flushBeforeRead(options.threadId);
    else await this.flushAllBeforeRead();
    const params: unknown[] = [`%${ this.escapeLike(keyword) }%`];
    let snapshotThreadFilter = '';
    const filters = [
      `(
        m.raw_event::text ILIKE $1
        OR matched_cli_prompts.id IS NOT NULL
      )`,
      "NOT (m.event_type = 'prompt_snapshot' AND m.raw_event->>'snapshotSource' = 'cli_event_prompt')",
    ];
    if (options.threadId) {
      params.push(options.threadId);
      filters.push(`m.thread_id = $${ params.length }`);
      snapshotThreadFilter = `AND thread_id = $${ params.length }`;
    }
    if (options.sinceMs !== undefined && Number.isFinite(options.sinceMs)) {
      params.push(new Date(options.sinceMs).toISOString());
      filters.push(`COALESCE(m.event_at, m.ingested_at) >= $${ params.length }::timestamptz`);
    }
    params.push(this.rowCap(options.limit));
    const rows = await this.read<TranscriptRow>(`
      WITH matching_prompt_snapshots AS MATERIALIZED (
        SELECT DISTINCT thread_id, raw_event->>'snapshotId' AS snapshot_id
        FROM agent_transcript_messages
        WHERE event_type = 'prompt_snapshot'
          AND raw_event->>'snapshotSource' = 'cli_event_prompt'
          AND raw_event::text ILIKE $1
          ${ snapshotThreadFilter }
      )
      SELECT m.id::text AS id, m.thread_id, m.event_type, m.role, m.event_at, m.agent_id, m.job_id, m.task_index, m.raw_event
      FROM agent_transcript_messages m
      LEFT JOIN (
        SELECT DISTINCT prompt_event.id
        FROM (
          SELECT id, thread_id, raw_event
          FROM agent_transcript_messages
          WHERE event_type = 'cli_event'
            AND raw_event->>'direction' = 'prompt'
        ) AS prompt_event
        CROSS JOIN LATERAL (
          SELECT prompt_event.raw_event->>'promptRef' AS snapshot_id
          WHERE NULLIF(prompt_event.raw_event->>'promptRef', '') IS NOT NULL
          UNION
          SELECT field_ref.snapshot_id
          FROM jsonb_each_text(
            CASE WHEN jsonb_typeof(prompt_event.raw_event->'promptFieldRefs') = 'object'
              THEN prompt_event.raw_event->'promptFieldRefs'
              ELSE '{}'::jsonb
            END
          ) AS field_ref(field_name, snapshot_id)
        ) AS prompt_ref
        INNER JOIN matching_prompt_snapshots AS prompt_snapshot
          ON prompt_snapshot.thread_id = prompt_event.thread_id
         AND prompt_snapshot.snapshot_id = prompt_ref.snapshot_id
      ) AS matched_cli_prompts ON matched_cli_prompts.id = m.id
      WHERE ${ filters.join(' AND ') }
      ORDER BY COALESCE(m.event_at, m.ingested_at) DESC, m.id DESC
      LIMIT $${ params.length }
    `, params);
    return this.events(rows);
  }

  /** Events of one type, newest first, optionally per thread and/or since a time. */
  async listEventsByType(eventType: string, options: { threadId?: string; sinceMs?: number; limit?: number } = {}): Promise<AgentTranscriptEvent[]> {
    if (options.threadId) await this.flushBeforeRead(options.threadId);
    else await this.flushAllBeforeRead();
    const params: unknown[] = [eventType];
    const filters = ['event_type = $1'];
    if (options.threadId) {
      params.push(options.threadId);
      filters.push(`thread_id = $${ params.length }`);
    }
    if (options.sinceMs !== undefined && Number.isFinite(options.sinceMs)) {
      params.push(new Date(options.sinceMs).toISOString());
      filters.push(`COALESCE(event_at, ingested_at) >= $${ params.length }::timestamptz`);
    }
    params.push(this.rowCap(options.limit));
    const rows = await this.read<TranscriptRow>(`
      SELECT ${ EVENT_COLUMNS }
      FROM agent_transcript_messages
      WHERE ${ filters.join(' AND ') }
      ORDER BY ${ ORDER_KEY } DESC, id DESC
      LIMIT $${ params.length }
    `, params);
    return this.events(rows);
  }

  /** The newest completed `tool_call` event (one carrying `result`) for a tool call id. */
  async findToolCallResult(threadId: string, toolCallId: string): Promise<AgentTranscriptEvent | null> {
    if (!threadId || !toolCallId) return null;
    await this.flushBeforeRead(threadId);
    const rows = await this.read<TranscriptRow>(`
      SELECT ${ EVENT_COLUMNS }
      FROM agent_transcript_messages
      WHERE thread_id = $1 AND event_type = 'tool_call'
        AND raw_event->>'toolCallId' = $2 AND raw_event ? 'result'
      ORDER BY id DESC
      LIMIT 1
    `, [threadId, toolCallId]);
    if (!rows[0]) return null;
    return (await this.events(rows))[0] ?? null;
  }

  private async edgeEventPerThread(
    threadIds: readonly string[], eventTypes: readonly string[], order: 'ASC' | 'DESC', perThread: number, role?: string,
  ): Promise<AgentTranscriptEvent[]> {
    const ids = this.threadSet(threadIds);
    if (ids.length === 0 || eventTypes.length === 0) return [];
    const params: unknown[] = [ids, [...eventTypes], perThread];
    let roleFilter = '';
    if (role) {
      params.push(role);
      roleFilter = `AND m.role = $${ params.length }`;
    }
    const rows = await this.read<TranscriptRow>(`
      SELECT edge.id, edge.thread_id, edge.event_type, edge.role, edge.event_at, edge.agent_id, edge.job_id,
             edge.task_index, edge.raw_event
      FROM unnest($1::text[]) AS wanted(thread_id)
      CROSS JOIN LATERAL (
        SELECT m.id::text AS id, m.thread_id, m.event_type, m.role, m.event_at, m.agent_id, m.job_id, m.task_index, m.raw_event,
               COALESCE(m.event_at, m.ingested_at) AS seen_at
        FROM agent_transcript_messages m
        WHERE m.thread_id = wanted.thread_id AND m.event_type = ANY($2::text[]) ${ roleFilter }
        ORDER BY COALESCE(m.event_at, m.ingested_at) ${ order }, m.id ${ order }
        LIMIT $3
      ) edge
      ORDER BY edge.thread_id, edge.seen_at ${ order }, edge.id::bigint ${ order }
    `, params);
    return this.events(rows);
  }

  private firstByThread(events: AgentTranscriptEvent[]): Map<string, AgentTranscriptEvent> {
    const byThread = new Map<string, AgentTranscriptEvent>();
    for (const event of events) if (!byThread.has(event.threadId)) byThread.set(event.threadId, event);
    return byThread;
  }

  private read<T>(text: string, params: unknown[]): Promise<T[]> {
    return this.database.withStatementTimeout(this.limits.statementTimeoutMs, () => this.database.query<T>(text, params));
  }

  private async flushBeforeRead(threadId: string): Promise<void> {
    try {
      await this.readBarrier?.flushThreadForRead(threadId);
    } catch {
      // Read committed rows; spool-backed rows remain queued for replay.
    }
  }

  private async flushAllBeforeRead(): Promise<void> {
    try {
      await this.readBarrier?.flushAllForRead();
    } catch {
      // Read committed rows; a retrying lane must not fail a read.
    }
  }

  private rowCap(requested: number | undefined): number {
    const value = Number(requested);
    if (!Number.isFinite(value) || value <= 0) return this.limits.maxRows;
    return Math.max(1, Math.min(Math.floor(value), this.limits.maxRows));
  }

  private threadSet(threadIds: readonly string[]): string[] {
    return [...new Set(threadIds.filter(id => typeof id === 'string' && id.length > 0))].slice(0, this.limits.maxThreads);
  }

  private normalizeTerms(terms: readonly string[]): string[] {
    return [...new Set(terms.map(term => term.trim().toLowerCase()).filter(Boolean))].slice(0, this.limits.maxTerms);
  }

  private escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, character => `\\${ character }`);
  }

  private iso(value: Date | string | null): string | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    return String(value);
  }

  private toEvent(row: TranscriptRow): AgentTranscriptEvent {
    const raw = row.raw_event;
    return {
      id:        String(row.id),
      threadId:  row.thread_id,
      eventType: row.event_type,
      role:      row.role,
      eventAt:   this.iso(row.event_at),
      agentId:   row.agent_id,
      jobId:     row.job_id,
      taskIndex: row.task_index === null || row.task_index === undefined ? null : Number(row.task_index),
      event:     raw && typeof raw === 'object' && !Array.isArray(raw) ? raw as Record<string, unknown> : null,
    };
  }

  private async events(rows: readonly TranscriptRow[]): Promise<AgentTranscriptEvent[]> {
    const events = rows.map(row => this.toEvent(row));
    const references = this.promptSnapshots.missingSnapshots(events);
    let snapshotRows: PromptReferenceRow[] = [];
    if (references.length > 0) {
      const threadIds = [...new Set(references.map(reference => reference.threadId))];
      const snapshotIds = [...new Set(references.map(reference => reference.snapshotId))];
      const snapshots = await this.read<{ thread_id: string; raw_event: unknown }>(`
        SELECT thread_id, raw_event
        FROM agent_transcript_messages
        WHERE event_type = 'prompt_snapshot'
          AND raw_event->>'snapshotSource' = 'cli_event_prompt'
          AND thread_id = ANY($1::text[])
          AND raw_event->>'snapshotId' = ANY($2::text[])
      `, [threadIds, snapshotIds]);
      snapshotRows = snapshots.map(snapshot => ({ threadId: snapshot.thread_id, event: snapshot.raw_event }));
    }
    return this.promptSnapshots.resolve(events, snapshotRows);
  }
}
