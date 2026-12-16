// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../PostgresClient';
import { ToolCallOutcomeClassifier } from '../../services/ToolCallOutcomeClassifier';

/** Scope and filters shared by every tool-call and message search statement. */
export interface ToolCallSearchScope {
  /** Lower-cased terms; a row must contain every term. Empty = no text filter. */
  terms:              readonly string[];
  /** Tool name filter: exact, namespaced suffix, `prefix/` or a shell `sulla <tool>` command. */
  tool?:              string;
  failedOnly?:        boolean;
  since?:             Date;
  before?:            Date;
  agent?:             string;
  jobId?:             string;
  /** Thread / conversation ids of the one conversation to search (already expanded to related ids). */
  threadIds?:         readonly string[];
  excludeThreadIds?:  readonly string[];
  excludeJobIds?:     readonly string[];
}

/** Where a stored tool call came from. */
export type ToolCallShape = 'tool_call' | 'claude_cli' | 'codex_cli' | 'chat';

/** One tool call as read from Postgres, trimmed in SQL. */
export interface ToolCallRow {
  shape:      ToolCallShape;
  rowId:      string;
  threadId:   string;
  /** conversation_history id for chat rows. */
  conversationId: string | null;
  jobId:      string | null;
  agentId:    string | null;
  provider:   string | null;
  at:         string | null;
  toolName:   string | null;
  callId:     string | null;
  argsText:   string | null;
  argsLength: number;
  hasResult:  boolean;
  resultText: string | null;
  resultLength: number;
  /** The object the outcome classifier reads (result object, Codex item, chat tool_result). */
  outcome:    unknown;
  /** Transcript size stub, when the writer stored the event without its body. */
  storage:    { truncated?: boolean; original_byte_size?: number } | null;
}

/** Keyset position (order time + row id/seq) of the oldest row a source scanned. */
export interface ToolCallScanKey {
  at: string;
  id: string;
}

/** Per-source position of a paged scan: undefined = start at the newest row, null = source exhausted. */
export interface ToolCallScanCursor {
  toolCall?: ToolCallScanKey | null;
  cli?:      ToolCallScanKey | null;
  chat?:     ToolCallScanKey | null;
}

/** One chunk of a newest-first paged scan. */
export interface ToolCallSearchPage {
  rows:        ToolCallRow[];
  /** A source matched more rows in this chunk than it returned. */
  fetchCapped: boolean;
  /** Matches among this chunk's scanned rows across sources, before de-duplication and the wallet seal. */
  matchTotal:  number;
  /** Rows examined in this chunk across sources. */
  scanned:     number;
  /** Where the next (older) chunk starts. */
  next:        ToolCallScanCursor;
  /** Every source reached its oldest row. */
  exhausted:   boolean;
}

/** A follow-up fact about the candidate calls: a canonical tool_call row, a Claude result block or a wallet call id. */
export interface ToolCallCompanionRow {
  kind:         'tool_call' | 'claude_result' | 'wallet';
  threadId:     string;
  callId:       string;
  resultText:   string | null;
  resultLength: number;
  isError:      boolean;
}

/** One message (not tool call) that matched the text search. */
export interface MessageSearchRow {
  source:   'transcript' | 'chat';
  threadId: string;
  conversationId: string | null;
  role:     string | null;
  at:       string | null;
  snippet:  string;
}

/** Display facts about one conversation or worker thread. */
export interface ThreadDescriptionRow {
  key:            string;
  conversationId: string | null;
  title:          string | null;
  firstUser:      string | null;
  /** First user message in conversation_messages (chat conversations with no transcript rows). */
  chatFirstUser:  string | null;
  cliPrompt:      string | null;
  jobId:          string | null;
  jobLabel:       string | null;
  agentId:        string | null;
  transcriptCount: number;
  chatCount:      number;
}

export interface ToolCallSearchLimits {
  statementTimeoutMs: number;
  /** Most rows one chunk may examine per source (the caller sizes chunks to its time budget). */
  maxChunkRows:       number;
  /** Matches returned per source per chunk. */
  fetchRows:          number;
  /** Characters of arguments / results returned per call. */
  argsChars:          number;
  resultChars:        number;
  maxThreads:         number;
  maxDescendants:     number;
  maxDepth:           number;
}

export const DEFAULT_TOOL_CALL_SEARCH_LIMITS: ToolCallSearchLimits = Object.freeze({
  statementTimeoutMs: 6_000,
  maxChunkRows:       8_000,
  fetchRows:          120,
  argsChars:          4_000,
  resultChars:        2_000,
  maxThreads:         200,
  maxDescendants:     2_000,
  maxDepth:           8,
});

/** Positional SQL parameters ($1, $2, …) for one statement. */
class SqlParameterList {
  readonly values: unknown[] = [];

  add(value: unknown): string {
    this.values.push(value);
    return `$${ this.values.length }`;
  }
}

type SearchDatabase = Pick<PostgresClient, 'query' | 'withStatementTimeout'>;

interface RawCallRow {
  shape: ToolCallShape; row_id: string; thread_id: string; conversation_id: string | null; job_id: string | null;
  agent_id: string | null; provider: string | null; at: Date | string | null; tool_name: string | null; call_id: string | null;
  args_text: string | null; args_len: number | string | null; has_result: boolean; result_text: string | null;
  result_len: number | string | null; outcome: unknown; storage: unknown;
  match_total: number | string | null; tc_scanned: number | string | null; cli_scanned: number | string | null; chat_scanned: number | string | null;
  tc_last: string | null; cli_last: string | null; chat_last: string | null;
}

/**
 * Read side of tool-call search over agent_transcript_messages (tool_call and
 * cli_event rows) and conversation_messages tool rows. Every statement runs
 * under a statement time limit. Scans are paged newest-first by keyset on the
 * indexed order key (event_type, COALESCE(event_at, ingested_at), id): each
 * chunk examines at most `chunkRows` rows per source before the text and JSON
 * filters run, so a rare term never walks the whole table in one statement,
 * and the caller decides how many chunks fit its time budget. Arguments and
 * results are trimmed in SQL so MB-sized payloads never reach Node whole.
 */
export class ToolCallSearchRepository {
  constructor(
    private readonly database: SearchDatabase = postgresClient,
    private readonly limits: ToolCallSearchLimits = DEFAULT_TOOL_CALL_SEARCH_LIMITS,
    private readonly outcomes: ToolCallOutcomeClassifier = new ToolCallOutcomeClassifier(),
  ) {}

  /**
   * One chunk of tool calls matching the scope, newest first, from all stored
   * shapes in one statement, starting below `cursor`. `walletPattern` (a POSIX
   * regex owned by WalletProvenanceFilter) drops chat rows that touch the
   * wallet: conversation_messages has no write-time wallet seal.
   */
  async searchToolCalls(
    scope: ToolCallSearchScope,
    walletPattern: string,
    options: { cursor?: ToolCallScanCursor; chunkRows: number; timeoutMs?: number },
  ): Promise<ToolCallSearchPage> {
    const cursor = options.cursor ?? {};
    const chunkRows = Math.max(1, Math.min(Math.floor(options.chunkRows), this.limits.maxChunkRows));
    const p = new SqlParameterList();
    const fetch = p.add(this.limits.fetchRows);
    const argsCap = p.add(this.limits.argsChars);
    const resultCap = p.add(this.limits.resultChars);
    const wallet = p.add(walletPattern);
    const transcriptScope = this.transcriptScope(scope, p);
    const filters = (shapeAlias: string) => this.callFilters(scope, p, shapeAlias);
    const chunk = p.add(chunkRows);
    const chatScope = this.chatScope(scope, p);
    const toolCallFrom = this.keyset(cursor.toolCall, p, 'COALESCE(event_at, ingested_at)', 'id');
    const cliFrom = this.keyset(cursor.cli, p, 'COALESCE(event_at, ingested_at)', 'id');
    const chatFrom = this.keyset(cursor.chat, p, 'm.created_at', 'm.seq');

    const project = (branch: string) => `
      SELECT b.shape, b.row_id, b.thread_id, b.conversation_id, b.job_id, b.agent_id, b.provider, b.at, b.tool_name, b.call_id,
             left(b.args_full, ${ argsCap }::int) AS args_text, length(b.args_full) AS args_len,
             b.has_result, left(b.result_full, ${ resultCap }::int) AS result_text, length(b.result_full) AS result_len,
             b.outcome, b.storage, count(*) OVER () AS match_total
      FROM (SELECT x.*, COALESCE(x.args_json::text, '') AS args_full FROM ${ branch } x) b
      WHERE ${ filters('b') }
      ORDER BY b.at DESC NULLS LAST, b.row_id DESC
      LIMIT ${ fetch }::int + 1`;

    const rows = await this.read<RawCallRow>(`
      WITH tc_scan AS (
        SELECT id, thread_id, job_id, agent_id, provider, COALESCE(event_at, ingested_at) AS at, raw_event
        FROM agent_transcript_messages
        WHERE event_type = 'tool_call' ${ transcriptScope } ${ toolCallFrom }
        ORDER BY COALESCE(event_at, ingested_at) DESC, id DESC
        LIMIT ${ chunk }::int
      ),
      tc AS (
        SELECT 'tool_call'::text AS shape, r.id::text AS row_id, r.thread_id, NULL::text AS conversation_id, r.job_id, r.agent_id,
               r.provider, r.at, r.raw_event->>'toolName' AS tool_name, r.raw_event->>'toolCallId' AS call_id,
               r.raw_event->'args' AS args_json, (r.raw_event->'result') IS NOT NULL AS has_result,
               ${ this.textOf("r.raw_event->'result'") } AS result_full,
               CASE WHEN jsonb_typeof(r.raw_event->'result') = 'object' THEN r.raw_event->'result' END AS outcome,
               r.raw_event->'_transcript_storage' AS storage
        FROM tc_scan r
      ),
      cli_scan AS (
        SELECT id, thread_id, job_id, agent_id, raw_event->>'provider' AS provider, COALESCE(event_at, ingested_at) AS at, raw_event->'event' AS ev
        FROM agent_transcript_messages
        WHERE event_type = 'cli_event' ${ transcriptScope } ${ cliFrom }
        ORDER BY COALESCE(event_at, ingested_at) DESC, id DESC
        LIMIT ${ chunk }::int
      ),
      cli AS (
        SELECT 'claude_cli'::text AS shape, r.id::text || ':' || block.ordinality AS row_id, r.thread_id, NULL::text AS conversation_id,
               r.job_id, r.agent_id, r.provider, r.at, block.value->>'name' AS tool_name, block.value->>'id' AS call_id,
               block.value->'input' AS args_json, FALSE AS has_result, NULL::text AS result_full, NULL::jsonb AS outcome, NULL::jsonb AS storage
        FROM cli_scan r
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(r.ev->'message'->'content') = 'array' THEN r.ev->'message'->'content' ELSE '[]'::jsonb END
        ) WITH ORDINALITY AS block(value, ordinality)
        WHERE r.ev->>'type' = 'assistant' AND block.value->>'type' = 'tool_use'
        UNION ALL
        SELECT 'codex_cli'::text, r.id::text, r.thread_id, NULL::text, r.job_id, r.agent_id, r.provider, r.at,
               CASE r.ev->'item'->>'type'
                 WHEN 'mcp_tool_call' THEN concat_ws('/', NULLIF(r.ev->'item'->>'server', ''), COALESCE(NULLIF(r.ev->'item'->>'tool', ''), 'mcp_tool_call'))
                 WHEN 'function_call' THEN COALESCE(NULLIF(r.ev->'item'->>'name', ''), 'function_call')
                 ELSE r.ev->'item'->>'type' END,
               COALESCE(r.ev->'item'->>'id', r.ev->'item'->>'call_id'),
               CASE r.ev->'item'->>'type'
                 WHEN 'command_execution' THEN jsonb_strip_nulls(jsonb_build_object('command', r.ev->'item'->'command', 'cwd', r.ev->'item'->'cwd'))
                 WHEN 'web_search' THEN jsonb_build_object('query', r.ev->'item'->'query')
                 WHEN 'file_change' THEN jsonb_build_object('changes', r.ev->'item'->'changes')
                 ELSE COALESCE(r.ev->'item'->'arguments', r.ev->'item'->'input') END,
               r.ev->>'type' = 'item.completed',
               CASE WHEN r.ev->>'type' = 'item.completed' THEN ${ this.textOf("COALESCE(r.ev->'item'->'result', r.ev->'item'->'aggregated_output', r.ev->'item'->'output', r.ev->'item'->'error')") } END,
               jsonb_strip_nulls(jsonb_build_object('status', r.ev->'item'->'status', 'exit_code', r.ev->'item'->'exit_code', 'error', r.ev->'item'->'error')),
               NULL::jsonb
        FROM cli_scan r
        WHERE r.ev->>'type' IN ('item.started', 'item.completed')
          AND r.ev->'item'->>'type' IN ('command_execution', 'mcp_tool_call', 'function_call', 'web_search', 'file_change')
      ),
      chat_scan AS (
        SELECT m.id, m.seq, m.conversation_id, COALESCE(ch.thread_id, m.conversation_id) AS thread_id, ch.agent_id, m.created_at AS at,
               m.tool_name, m.tool_call_id, m.tool_calls, m.tool_result, m.content
        FROM conversation_messages m
        LEFT JOIN conversation_history ch ON ch.id = m.conversation_id
        WHERE m.deleted_at IS NULL AND m.tool_name IS NOT NULL ${ chatScope } ${ chatFrom }
        ORDER BY m.created_at DESC, m.seq DESC
        LIMIT ${ chunk }::int
      ),
      chat AS (
        SELECT 'chat'::text AS shape, r.id::text AS row_id, r.thread_id, r.conversation_id, NULL::text AS job_id, r.agent_id,
               NULL::text AS provider, r.at, r.tool_name, r.tool_call_id AS call_id,
               (SELECT c->'arguments' FROM jsonb_array_elements(CASE WHEN jsonb_typeof(r.tool_calls) = 'array' THEN r.tool_calls ELSE '[]'::jsonb END) c
                 ORDER BY (c->>'id' = r.tool_call_id) DESC NULLS LAST LIMIT 1) AS args_json,
               (r.tool_result IS NOT NULL OR r.content IS NOT NULL) AS has_result,
               COALESCE(${ this.textOf("r.tool_result->'output'") }, ${ this.textOf("r.tool_result->'error'") }, r.content) AS result_full,
               CASE WHEN jsonb_typeof(r.tool_result) = 'object' THEN r.tool_result END AS outcome,
               NULL::jsonb AS storage
        FROM chat_scan r
        WHERE NOT (concat_ws(' ', r.tool_calls::text, r.tool_result::text, r.content) ~* ${ wallet })
      )
      SELECT u.*, s.*
      FROM (
        SELECT (SELECT count(*) FROM tc_scan)::int AS tc_scanned,
               (SELECT count(*) FROM cli_scan)::int AS cli_scanned,
               (SELECT count(*) FROM chat_scan)::int AS chat_scanned,
               (SELECT at::text || '|' || id::text FROM tc_scan ORDER BY at ASC, id ASC LIMIT 1) AS tc_last,
               (SELECT at::text || '|' || id::text FROM cli_scan ORDER BY at ASC, id ASC LIMIT 1) AS cli_last,
               (SELECT at::text || '|' || seq::text FROM chat_scan ORDER BY at ASC, seq ASC LIMIT 1) AS chat_last
      ) s
      LEFT JOIN (
        (${ project('tc') })
        UNION ALL
        (${ project('cli') })
        UNION ALL
        (${ project('chat') })
      ) u ON TRUE
    `, p.values, options.timeoutMs);

    const stats = rows[0];
    const scanned = Number(stats?.tc_scanned ?? 0) + Number(stats?.cli_scanned ?? 0) + Number(stats?.chat_scanned ?? 0);
    const next: ToolCallScanCursor = {
      toolCall: this.nextKey(cursor.toolCall, stats?.tc_scanned, stats?.tc_last, chunkRows),
      cli:      this.nextKey(cursor.cli, stats?.cli_scanned, stats?.cli_last, chunkRows),
      chat:     this.nextKey(cursor.chat, stats?.chat_scanned, stats?.chat_last, chunkRows),
    };
    const matched = rows.filter(row => row.shape !== null && row.shape !== undefined);
    const counts = new Map<string, number>();
    for (const row of matched) counts.set(this.branchOf(row), (counts.get(this.branchOf(row)) ?? 0) + 1);
    const fetchCapped = [...counts.values()].some(count => count > this.limits.fetchRows);
    const matchTotals = new Map<string, number>();
    for (const row of matched) matchTotals.set(this.branchOf(row), Number(row.match_total ?? 0));
    const matchTotal = [...matchTotals.values()].reduce((sum, value) => sum + value, 0);
    const kept = this.trimPerBranch(matched)
      .sort((a, b) => this.millis(b.at) - this.millis(a.at) || b.row_id.localeCompare(a.row_id));
    return {
      rows:      kept.map(row => this.toCallRow(row)),
      fetchCapped,
      matchTotal,
      scanned,
      next,
      exhausted: next.toolCall === null && next.cli === null && next.chat === null,
    };
  }

  /**
   * For candidate calls: the canonical tool_call rows that already record them
   * (CLI providers log each finished call as a tool_call row with a scoped id
   * ending in `-<raw id>`), Claude tool_result blocks for unfinished-looking
   * cli calls, and the wallet call ids saved for those threads.
   */
  async findCompanions(
    threadIds: readonly string[],
    callIds: readonly string[],
    scopedSuffixes: readonly string[],
    options: { since?: Date; walletThreadIds?: readonly string[]; timeoutMs?: number } = {},
  ): Promise<ToolCallCompanionRow[]> {
    const threads = this.idSet(threadIds);
    const walletThreads = this.idSet(options.walletThreadIds ?? threadIds);
    const ids = this.idSet(callIds, 1_000);
    if (threads.length === 0 && walletThreads.length === 0) return [];
    const p = new SqlParameterList();
    const threadParam = p.add(threads);
    const walletThreadParam = p.add(walletThreads);
    const since = p.add((options.since ?? new Date(0)).toISOString());
    const idParam = p.add(ids);
    const suffixParam = p.add(scopedSuffixes.slice(0, 1_000).map(suffix => `%-${ this.escapeLike(suffix) }`));
    const resultCap = p.add(this.limits.resultChars);
    const cap = p.add(this.limits.fetchRows * 20);
    const rows = await this.read<{ kind: ToolCallCompanionRow['kind']; thread_id: string; call_id: string; result_text: string | null; result_len: number | string | null; is_error: boolean | null }>(`
      (SELECT 'tool_call'::text AS kind, thread_id, raw_event->>'toolCallId' AS call_id, NULL::text AS result_text, 0 AS result_len, NULL::boolean AS is_error
       FROM agent_transcript_messages
       WHERE thread_id = ANY(${ threadParam }::text[]) AND event_type = 'tool_call'
         AND COALESCE(event_at, ingested_at) >= ${ since }::timestamptz
         AND (raw_event->>'toolCallId' = ANY(${ idParam }::text[]) OR raw_event->>'toolCallId' LIKE ANY(${ suffixParam }::text[]))
       LIMIT ${ cap }::int)
      UNION ALL
      (SELECT 'claude_result'::text, r.thread_id, block.value->>'tool_use_id',
              left(${ this.textOf("block.value->'content'") }, ${ resultCap }::int), length(${ this.textOf("block.value->'content'") }),
              (block.value->>'is_error') = 'true'
       FROM agent_transcript_messages r
       CROSS JOIN LATERAL jsonb_array_elements(
         CASE WHEN jsonb_typeof(r.raw_event->'event'->'message'->'content') = 'array' THEN r.raw_event->'event'->'message'->'content' ELSE '[]'::jsonb END
       ) AS block(value)
       WHERE r.thread_id = ANY(${ threadParam }::text[]) AND r.event_type = 'cli_event'
         AND COALESCE(r.event_at, r.ingested_at) >= ${ since }::timestamptz
         AND r.raw_event->'event'->>'type' = 'user' AND block.value->>'type' = 'tool_result'
         AND block.value->>'tool_use_id' = ANY(${ idParam }::text[])
       LIMIT ${ cap }::int)
      UNION ALL
      (SELECT 'wallet'::text, c.thread_id, wallet_id, NULL::text, 0, NULL::boolean
       FROM agent_transcript_cursors c
       CROSS JOIN LATERAL unnest(c.wallet_call_ids) AS wallet_id
       WHERE c.thread_id = ANY(${ walletThreadParam }::text[]) AND cardinality(c.wallet_call_ids) > 0
       LIMIT ${ cap }::int)
    `, p.values, options.timeoutMs);
    return rows.map(row => ({
      kind:         row.kind,
      threadId:     row.thread_id,
      callId:       row.call_id ?? '',
      resultText:   row.result_text,
      resultLength: Number(row.result_len ?? 0),
      isError:      row.is_error === true,
    }));
  }

  /** Message rows (not tool calls) containing every term, newest first, from both stores. */
  async searchMessages(scope: ToolCallSearchScope, walletPattern: string, options: { snippetRadius?: number; timeoutMs?: number } = {}): Promise<{ rows: MessageSearchRow[]; capped: boolean }> {
    const snippetRadius = options.snippetRadius ?? 160;
    if (scope.terms.length === 0) return { rows: [], capped: false };
    const p = new SqlParameterList();
    const first = p.add(scope.terms[0]);
    const radius = p.add(snippetRadius);
    const wallet = p.add(walletPattern);
    const fetch = p.add(this.limits.fetchRows);
    const transcriptScope = this.transcriptScope(scope, p);
    const chatScope = this.chatScope(scope, p);
    const transcriptTerms = this.termPredicates(scope.terms, p, "(raw_event->>'content')");
    const chatTerms = this.termPredicates(scope.terms, p, 'm.content');
    const rows = await this.read<{ source: 'transcript' | 'chat'; thread_id: string; conversation_id: string | null; role: string | null; at: Date | string | null; snippet: string | null }>(`
      (SELECT 'transcript'::text AS source, thread_id, NULL::text AS conversation_id, role, COALESCE(event_at, ingested_at) AS at,
              substr(raw_event->>'content', GREATEST(1, strpos(lower(raw_event->>'content'), ${ first }) - ${ radius }::int), ${ radius }::int * 2) AS snippet
       FROM agent_transcript_messages
       WHERE event_type = 'message' AND ${ transcriptTerms } ${ transcriptScope }
         AND NOT ((raw_event->>'content') ~* ${ wallet })
       ORDER BY COALESCE(event_at, ingested_at) DESC, id DESC
       LIMIT ${ fetch }::int + 1)
      UNION ALL
      (SELECT 'chat'::text, COALESCE(ch.thread_id, m.conversation_id), m.conversation_id, m.role, m.created_at,
              substr(m.content, GREATEST(1, strpos(lower(m.content), ${ first }) - ${ radius }::int), ${ radius }::int * 2)
       FROM conversation_messages m
       LEFT JOIN conversation_history ch ON ch.id = m.conversation_id
       WHERE m.deleted_at IS NULL AND m.tool_name IS NULL AND ${ chatTerms } ${ chatScope }
         AND NOT (m.content ~* ${ wallet })
       ORDER BY m.created_at DESC, m.seq DESC
       LIMIT ${ fetch }::int + 1)
    `, p.values, options.timeoutMs);
    const capped = rows.filter(row => row.source === 'transcript').length > this.limits.fetchRows
      || rows.filter(row => row.source === 'chat').length > this.limits.fetchRows;
    return {
      capped,
      rows: rows.map(row => ({
        source:         row.source,
        threadId:       row.thread_id,
        conversationId: row.conversation_id,
        role:           row.role,
        at:             this.iso(row.at),
        snippet:        row.snippet ?? '',
      })),
    };
  }

  /** Titles, first user lines, worker labels and message counts for each thread key, in one statement. */
  async describeThreads(keys: readonly string[], timeoutMs?: number): Promise<Map<string, ThreadDescriptionRow>> {
    const ids = this.idSet(keys);
    if (ids.length === 0) return new Map();
    const rows = await this.read<{
      key: string; conversation_id: string | null; title: string | null; first_user: string | null; chat_first_user: string | null; cli_prompt: string | null;
      job_id: string | null; job_label: string | null; agent_id: string | null; transcript_count: string; chat_count: string;
    }>(`
      SELECT w.key, ch.id AS conversation_id, NULLIF(btrim(ch.title), '') AS title,
             fu.text AS first_user, cu.text AS chat_first_user, cp.prompt AS cli_prompt,
             COALESCE(task.job_id, tj.job_id) AS job_id, task.label AS job_label,
             COALESCE(task.agent_id, tj.agent_id, ch.agent_id) AS agent_id,
             (SELECT count(*) FROM agent_transcript_messages m WHERE m.thread_id = k.tkey AND m.event_type = 'message')::text AS transcript_count,
             (SELECT count(*) FROM conversation_messages cm WHERE cm.conversation_id = ch.id AND cm.deleted_at IS NULL)::text AS chat_count
      FROM unnest($1::text[]) AS w(key)
      LEFT JOIN LATERAL (
        SELECT id, thread_id, title, agent_id FROM conversation_history
        WHERE id = w.key OR thread_id = w.key
        ORDER BY (id = w.key) DESC LIMIT 1
      ) ch ON TRUE
      CROSS JOIN LATERAL (SELECT COALESCE(ch.thread_id, w.key) AS tkey) k
      LEFT JOIN LATERAL (
        SELECT job_id, label, agent_id FROM agent_job_tasks WHERE thread_id = k.tkey ORDER BY job_id DESC LIMIT 1
      ) task ON TRUE
      LEFT JOIN LATERAL (
        SELECT job_id, agent_id FROM agent_transcript_messages
        WHERE thread_id = k.tkey AND (job_id IS NOT NULL OR agent_id IS NOT NULL)
        ORDER BY id DESC LIMIT 1
      ) tj ON TRUE
      LEFT JOIN LATERAL (
        SELECT left(CASE jsonb_typeof(raw_event->'content')
                      WHEN 'string' THEN raw_event->>'content'
                      WHEN 'array' THEN (SELECT b->>'text' FROM jsonb_array_elements(raw_event->'content') b WHERE b->>'type' = 'text' LIMIT 1)
                    END, 400) AS text
        FROM agent_transcript_messages
        WHERE thread_id = k.tkey AND event_type = 'message' AND role = 'user'
        ORDER BY COALESCE(event_at, ingested_at) ASC, id ASC LIMIT 1
      ) fu ON TRUE
      LEFT JOIN LATERAL (
        SELECT left(cm.content, 400) AS text
        FROM conversation_messages cm
        WHERE cm.conversation_id = ch.id AND cm.deleted_at IS NULL AND cm.role = 'user' AND NULLIF(btrim(cm.content), '') IS NOT NULL
        ORDER BY cm.seq ASC LIMIT 1
      ) cu ON TRUE
      LEFT JOIN LATERAL (
        SELECT left(raw_event->'event'->>'prompt', 400) AS prompt
        FROM agent_transcript_messages
        WHERE thread_id = k.tkey AND event_type = 'cli_event' AND raw_event->>'direction' = 'prompt'
        ORDER BY COALESCE(event_at, ingested_at) ASC, id ASC LIMIT 1
      ) cp ON TRUE
    `, [ids], timeoutMs);
    return new Map(rows.map(row => [row.key, {
      key:             row.key,
      conversationId:  row.conversation_id,
      title:           row.title,
      firstUser:       row.first_user,
      chatFirstUser:   row.chat_first_user,
      cliPrompt:       row.cli_prompt,
      jobId:           row.job_id,
      jobLabel:        row.job_label,
      agentId:         row.agent_id,
      transcriptCount: Number(row.transcript_count),
      chatCount:       Number(row.chat_count),
    }]));
  }

  /**
   * Every thread and job id under the given conversations: the ids themselves,
   * their related conversation_history ids/thread ids, and (recursively) the
   * task threads of every agent job launched from any of those threads.
   * Bounded by depth and row caps. Jobs already purged by retention cannot be
   * resolved; their transcript rows are still excluded by thread id when the
   * thread is known.
   */
  async resolveDescendants(ids: readonly string[]): Promise<{ threadIds: string[]; jobIds: string[]; capped: boolean }> {
    const seed = this.idSet(ids, 50);
    if (seed.length === 0) return { threadIds: [], jobIds: [], capped: false };
    const rows = await this.read<{ thread_id: string | null; job_id: string | null }>(`
      WITH RECURSIVE seed AS (
        SELECT s AS thread_id FROM unnest($1::text[]) AS s
        UNION SELECT ch.id FROM conversation_history ch WHERE ch.id = ANY($1::text[]) OR ch.thread_id = ANY($1::text[])
        UNION SELECT ch.thread_id FROM conversation_history ch
              WHERE (ch.id = ANY($1::text[]) OR ch.thread_id = ANY($1::text[])) AND ch.thread_id IS NOT NULL
      ),
      tree(thread_id, job_id, depth) AS (
        SELECT thread_id, NULL::text, 0 FROM seed
        UNION
        SELECT t.thread_id, j.job_id, tree.depth + 1
        FROM tree
        JOIN agent_jobs j ON j.parent_thread_id = tree.thread_id
        LEFT JOIN agent_job_tasks t ON t.job_id = j.job_id
        WHERE tree.depth < $2::int AND tree.thread_id IS NOT NULL
      )
      SELECT DISTINCT thread_id, job_id FROM tree LIMIT $3::int
    `, [seed, this.limits.maxDepth, this.limits.maxDescendants + 1]);
    const threadIds = new Set<string>(seed);
    const jobIds = new Set<string>();
    for (const row of rows) {
      if (row.thread_id) threadIds.add(row.thread_id);
      if (row.job_id) jobIds.add(row.job_id);
    }
    return { threadIds: [...threadIds], jobIds: [...jobIds], capped: rows.length > this.limits.maxDescendants };
  }

  /** The thread ids naming one conversation or job: related history ids, thread ids, and a job's task threads. */
  async resolveConversation(id: string): Promise<string[]> {
    if (!id) return [];
    const rows = await this.read<{ id: string | null }>(`
      SELECT $1::text AS id
      UNION SELECT ch.id FROM conversation_history ch WHERE ch.id = $1 OR ch.thread_id = $1
      UNION SELECT ch.thread_id FROM conversation_history ch WHERE (ch.id = $1 OR ch.thread_id = $1) AND ch.thread_id IS NOT NULL
      UNION SELECT t.thread_id FROM agent_job_tasks t WHERE t.job_id = $1 AND t.thread_id IS NOT NULL
      LIMIT 50
    `, [id]);
    return [...new Set(rows.map(row => row.id).filter((value): value is string => Boolean(value)))];
  }

  /** Keyset condition for rows older than `key`; an exhausted source scans nothing. */
  private keyset(key: ToolCallScanKey | null | undefined, p: SqlParameterList, timeColumn: string, idColumn: string): string {
    if (key === null) return 'AND FALSE';
    if (!key) return '';
    return `AND (${ timeColumn }, ${ idColumn }) < (${ p.add(key.at) }::timestamptz, ${ p.add(key.id) }::bigint)`;
  }

  /** The next start position of a source: null once a chunk came back short (nothing older remains). */
  private nextKey(
    current: ToolCallScanKey | null | undefined,
    scanned: number | string | null | undefined,
    last: string | null | undefined,
    chunkRows: number,
  ): ToolCallScanKey | null {
    if (current === null) return null;
    if (Number(scanned ?? 0) < chunkRows || !last) return null;
    const split = last.lastIndexOf('|');
    return { at: last.slice(0, split), id: last.slice(split + 1) };
  }

  private transcriptScope(scope: ToolCallSearchScope, p: SqlParameterList): string {
    const parts: string[] = [];
    if (scope.since) parts.push(`COALESCE(event_at, ingested_at) >= ${ p.add(scope.since.toISOString()) }::timestamptz`);
    if (scope.before) parts.push(`COALESCE(event_at, ingested_at) < ${ p.add(scope.before.toISOString()) }::timestamptz`);
    if (scope.threadIds?.length) parts.push(`thread_id = ANY(${ p.add(this.idSet(scope.threadIds)) }::text[])`);
    if (scope.jobId) {
      const job = p.add(scope.jobId);
      parts.push(`(job_id = ${ job } OR thread_id IN (SELECT t.thread_id FROM agent_job_tasks t WHERE t.job_id = ${ job } AND t.thread_id IS NOT NULL))`);
    }
    if (scope.agent) {
      const agent = p.add(scope.agent);
      parts.push(`(agent_id = ${ agent } OR thread_id IN (SELECT t.thread_id FROM agent_job_tasks t WHERE t.agent_id = ${ agent } AND t.thread_id IS NOT NULL LIMIT 5000))`);
    }
    if (scope.excludeThreadIds?.length) parts.push(`NOT (thread_id = ANY(${ p.add([...scope.excludeThreadIds]) }::text[]))`);
    if (scope.excludeJobIds?.length) parts.push(`(job_id IS NULL OR NOT (job_id = ANY(${ p.add([...scope.excludeJobIds]) }::text[])))`);
    return parts.map(part => `AND ${ part }`).join(' ');
  }

  private chatScope(scope: ToolCallSearchScope, p: SqlParameterList): string {
    const parts: string[] = [];
    if (scope.since) parts.push(`m.created_at >= ${ p.add(scope.since.toISOString()) }::timestamptz`);
    if (scope.before) parts.push(`m.created_at < ${ p.add(scope.before.toISOString()) }::timestamptz`);
    if (scope.threadIds?.length) {
      const ids = p.add(this.idSet(scope.threadIds));
      parts.push(`(m.conversation_id = ANY(${ ids }::text[]) OR ch.thread_id = ANY(${ ids }::text[]))`);
    }
    if (scope.jobId) {
      parts.push(`ch.thread_id IN (SELECT t.thread_id FROM agent_job_tasks t WHERE t.job_id = ${ p.add(scope.jobId) } AND t.thread_id IS NOT NULL)`);
    }
    if (scope.agent) parts.push(`ch.agent_id = ${ p.add(scope.agent) }`);
    if (scope.excludeThreadIds?.length) {
      const ids = p.add([...scope.excludeThreadIds]);
      parts.push(`NOT (m.conversation_id = ANY(${ ids }::text[]) OR COALESCE(ch.thread_id, '') = ANY(${ ids }::text[]))`);
    }
    return parts.map(part => `AND ${ part }`).join(' ');
  }

  /** Text, tool-name and failed-only predicates on a projected call row. */
  private callFilters(scope: ToolCallSearchScope, p: SqlParameterList, alias: string): string {
    const parts: string[] = ['TRUE'];
    if (scope.terms.length) {
      parts.push(this.termPredicates(scope.terms, p, `concat_ws(' ', ${ alias }.tool_name, ${ alias }.args_full, ${ alias }.result_full)`));
    }
    if (scope.tool) parts.push(this.toolPredicate(scope.tool, p, alias));
    // A Claude cli call's outcome is in a later tool_result block, paired in the service; it passes here and is filtered after pairing.
    if (scope.failedOnly) parts.push(`(${ alias }.shape = 'claude_cli' OR ${ this.failedPredicate(`${ alias }.outcome`) })`);
    return parts.join(' AND ');
  }

  /**
   * Every term must appear (case-insensitive). Each term is also tried in its
   * JSON-escaped form, so a quote or backslash matches stored JSON text.
   */
  private termPredicates(terms: readonly string[], p: SqlParameterList, haystack: string): string {
    return terms.map((term) => {
      const plain = p.add(`%${ this.escapeLike(term) }%`);
      const escapedTerm = JSON.stringify(term).slice(1, -1);
      if (escapedTerm === term) return `(${ haystack } ILIKE ${ plain } ESCAPE '\\')`;
      const json = p.add(`%${ this.escapeLike(escapedTerm) }%`);
      return `(${ haystack } ILIKE ${ plain } ESCAPE '\\' OR ${ haystack } ILIKE ${ json } ESCAPE '\\')`;
    }).join(' AND ');
  }

  /**
   * Matches the logged tool name exactly, as a namespaced suffix
   * (`server/tool`, `mcp__server__tool`), as a prefix when the filter ends in
   * `/`, or a shell call running `sulla <tool>`.
   */
  private toolPredicate(tool: string, p: SqlParameterList, alias: string): string {
    const name = `lower(COALESCE(${ alias }.tool_name, ''))`;
    const lowered = tool.toLowerCase();
    const exact = p.add(lowered);
    const escaped = this.escapeLike(lowered);
    const suffix = p.add(`%/${ escaped }`);
    const mcpSuffix = p.add(`%\\_\\_${ this.escapeLike(lowered.replace(/\//g, '_')) }`);
    const shell = p.add(`%sulla ${ escaped }%`);
    const clauses = [`${ name } = ${ exact }`, `${ name } LIKE ${ suffix } ESCAPE '\\'`, `${ name } LIKE ${ mcpSuffix } ESCAPE '\\'`];
    if (lowered.endsWith('/')) clauses.push(`${ name } LIKE ${ p.add(`${ escaped }%`) } ESCAPE '\\'`);
    clauses.push(`(${ name } IN ('bash', 'shell', 'exec', 'exec_command', 'command_execution', 'local_shell') AND ${ alias }.args_full ILIKE ${ shell } ESCAPE '\\')`);
    return `(${ clauses.join(' OR ') })`;
  }

  /** The SQL form of ToolCallOutcomeClassifier's failure signals. */
  private failedPredicate(column: string): string {
    const clauses = this.outcomes.signals.map((signal) => {
      const field = `(${ column }->>'${ signal.field.replace(/'/g, "''") }')`;
      switch (signal.kind) {
      case 'equals': return `${ field } = '${ signal.value.replace(/'/g, "''") }'`;
      case 'present': return `(NULLIF(${ field }, '') IS NOT NULL AND ${ field } <> 'false')`;
      case 'oneOf': return `${ field } IN (${ signal.values.map(value => `'${ value.replace(/'/g, "''") }'`).join(', ') })`;
      case 'nonZeroNumber': return `(jsonb_typeof(${ column }->'${ signal.field }') = 'number' AND (${ column }->>'${ signal.field }')::numeric <> 0)`;
      default: return 'FALSE';
      }
    });
    return `(jsonb_typeof(${ column }) = 'object' AND (${ clauses.join(' OR ') }))`;
  }

  /** A jsonb value as display text: strings unwrapped, everything else as JSON text. */
  private textOf(expression: string): string {
    return `(CASE jsonb_typeof(${ expression }) WHEN 'string' THEN (${ expression }) #>> '{}' WHEN 'null' THEN NULL ELSE (${ expression })::text END)`;
  }

  private branchOf(row: RawCallRow): string {
    return row.shape === 'claude_cli' || row.shape === 'codex_cli' ? 'cli' : row.shape;
  }

  private trimPerBranch(rows: RawCallRow[]): RawCallRow[] {
    const counts = new Map<string, number>();
    return rows.filter((row) => {
      const branch = this.branchOf(row);
      const count = (counts.get(branch) ?? 0) + 1;
      counts.set(branch, count);
      return count <= this.limits.fetchRows;
    });
  }

  private toCallRow(row: RawCallRow): ToolCallRow {
    const storage = row.storage && typeof row.storage === 'object' && !Array.isArray(row.storage)
      ? row.storage as ToolCallRow['storage']
      : null;
    return {
      shape:          row.shape,
      rowId:          row.row_id,
      threadId:       row.thread_id,
      conversationId: row.conversation_id,
      jobId:          row.job_id,
      agentId:        row.agent_id,
      provider:       row.provider,
      at:             this.iso(row.at),
      toolName:       row.tool_name,
      callId:         row.call_id,
      argsText:       row.args_text,
      argsLength:     Number(row.args_len ?? 0),
      hasResult:      row.has_result === true,
      resultText:     row.result_text,
      resultLength:   Number(row.result_len ?? 0),
      outcome:        row.outcome ?? null,
      storage,
    };
  }

  /** Every statement runs under a time limit: the configured one, or a shorter one the caller's budget allows. */
  private read<T>(text: string, params: unknown[], timeoutMs?: number): Promise<T[]> {
    const limit = Math.max(250, Math.min(timeoutMs ?? this.limits.statementTimeoutMs, this.limits.statementTimeoutMs));
    return this.database.withStatementTimeout(limit, () => this.database.query<T>(text, params));
  }

  private idSet(ids: readonly string[], cap = this.limits.maxThreads): string[] {
    return [...new Set(ids.filter(id => typeof id === 'string' && id.length > 0))].slice(0, cap);
  }

  private escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, character => `\\${ character }`);
  }

  private millis(value: Date | string | null): number {
    const millis = value instanceof Date ? value.getTime() : value ? Date.parse(String(value)) : Number.NaN;
    return Number.isFinite(millis) ? millis : 0;
  }

  private iso(value: Date | string | null): string | null {
    if (value === null || value === undefined) return null;
    if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value.toISOString();
    return String(value);
  }
}
