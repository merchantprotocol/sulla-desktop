// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { postgresClient, type PostgresClient } from '../PostgresClient';
import { ToolCallOutcomeClassifier } from '../../services/ToolCallOutcomeClassifier';

/** Scope and filters shared by every tool-call and message search statement. */
export interface ToolCallSearchScope {
  /** Lower-cased terms; a tool call must contain every term. Empty = no text filter. */
  terms:              readonly string[];
  /** Lower-cased terms for message text; a message matches when it contains any of them. */
  messageTerms?:      readonly string[];
  /** Tool name filter: exact, namespaced suffix, `prefix/` or a shell `sulla <tool>` command. */
  tool?:              string;
  failedOnly?:        boolean;
  since?:             Date;
  before?:            Date;
  agent?:             string;
  jobId?:             string;
  tag?:               string;
  /** Thread / conversation ids of the one conversation to search (already expanded to related ids). */
  threadIds?:         readonly string[];
  excludeThreadIds?:  readonly string[];
  excludeJobIds?:     readonly string[];
}

/** Where a stored tool call came from. */
export type ToolCallShape = 'tool_call' | 'claude_cli' | 'codex_cli' | 'llm_call' | 'chat';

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
  tags:       string[];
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

/** Keyset position (order time + row id) of the oldest row a source scanned. */
export interface ToolCallScanKey {
  at: string;
  id: string;
}

/** Per-source position of a paged scan: undefined = start at the newest row, null = source exhausted. */
export interface ToolCallScanCursor {
  toolCall?: ToolCallScanKey | null;
  cli?:      ToolCallScanKey | null;
  llm?:      ToolCallScanKey | null;
  chat?:     ToolCallScanKey | null;
}

/** One chunk of a newest-first paged scan. */
export interface ToolCallSearchPage {
  rows:        ToolCallRow[];
  /** A source matched more rows in this chunk than it returned. */
  fetchCapped: boolean;
  /** Matches among this chunk's scanned rows, before de-duplication. */
  matchTotal:  number;
  /** Rows (chat: conversations) examined in this chunk. */
  scanned:     number;
  /** Where the next (older) chunk starts. */
  next:        ToolCallScanCursor;
  /** Every source in this statement reached its oldest row. */
  exhausted:   boolean;
}

/** The tool_result block paired with a Claude cli call. */
export interface ToolCallCompanionRow {
  kind:         'claude_result';
  threadId:     string;
  callId:       string;
  at:           string | null;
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
  /** Indexes into `messageTerms` that this message contains. */
  matchedTerms: number[];
  snippet:  string;
  tags:     string[];
}

export interface MessageSearchPage {
  rows:       MessageSearchRow[];
  /** More messages matched than were returned. */
  capped:     boolean;
  /** The newest-first scan cap was reached, so older messages were not searched. */
  scanCapped: boolean;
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
  statementTimeoutMs:    number;
  /** Most rows one chunk may examine per transcript source (the caller sizes chunks to its time budget). */
  maxChunkRows:          number;
  /** Most conversations one chat chunk may examine. */
  maxChunkConversations: number;
  /** Newest tool rows read per conversation in a chat chunk. */
  chatRowsPerConversation: number;
  /** Matches returned per source per chunk. */
  fetchRows:             number;
  /** Characters of arguments / results returned per call. */
  argsChars:             number;
  resultChars:           number;
  /** Newest transcript messages and chat conversations examined by a message-text search. */
  messageScanRows:       number;
  messageScanConversations: number;
  maxThreads:            number;
  maxDescendants:        number;
  maxDepth:              number;
}

/**
 * 6s per statement (the transcript readers use 8s): a search runs several
 * statements on the awaited recall lane and the service caps each one by its
 * remaining overall budget, so no single statement may use the whole lane.
 */
export const DEFAULT_TOOL_CALL_SEARCH_LIMITS: ToolCallSearchLimits = Object.freeze({
  statementTimeoutMs:       6_000,
  maxChunkRows:             8_000,
  maxChunkConversations:    400,
  chatRowsPerConversation:  200,
  fetchRows:                120,
  argsChars:                4_000,
  resultChars:              2_000,
  messageScanRows:          2_000,
  messageScanConversations: 150,
  maxThreads:               200,
  maxDescendants:           2_000,
  maxDepth:                 8,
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
  shape: ToolCallShape | null; row_id: string; thread_id: string; conversation_id: string | null; job_id: string | null;
  agent_id: string | null; provider: string | null; at: Date | string | null; tool_name: string | null; call_id: string | null;
  args_text: string | null; args_len: number | string | null; has_result: boolean; result_text: string | null;
  result_len: number | string | null; outcome: unknown; storage: unknown; tags: string[] | null; match_total: number | string | null;
  [stat: string]: unknown;
}

/** One source of a paged scan: its stats alias, the cursor key it owns, and how many rows a full chunk holds. */
interface ScanSource {
  alias: string;
  key:   keyof ToolCallScanCursor;
  chunk: number;
}

/** Parameters for building an index-aligned transcript scan CTE. */
interface TranscriptScanOptions {
  columns:     string;
  eventType:   'tool_call' | 'cli_event' | 'llm_call' | 'message';
  scope:       ToolCallSearchScope;
  p:           SqlParameterList;
  limit:       number;
  key?:        ToolCallScanKey | null;
  extraWhere?: string;
}

/**
 * Read side of tool-call search over agent_transcript_messages (tool_call,
 * cli_event and llm_call rows) and conversation_messages tool rows. Every
 * statement runs under a statement time limit (shortened to the caller's
 * remaining budget). Scans are paged newest-first by keyset on an indexed
 * order key: transcript rows on (event_type, COALESCE(event_at, ingested_at),
 * id); chat rows through conversation_history recency (last_active_at) and
 * then each conversation's own rows, since conversation_messages has no
 * global time index. Each chunk examines a capped number of rows before the
 * text and JSON filters run, so a rare term never walks a whole table in one
 * statement. Arguments and results are trimmed in SQL so MB-sized payloads
 * never reach Node whole.
 *
 * Wallet seal on read: transcript rows are sealed when written; here every
 * call whose id is in its thread's agent_transcript_cursors.wallet_call_ids
 * (exact, or as the `-<id>` suffix of a scoped provider id) is excluded inside
 * the search statement itself, and chat rows (no write-time seal) are dropped
 * when their call, result or arguments name the wallet origin.
 * Reads are normally eventually consistent within the 250 ms batch window
 * (longer while Postgres is unavailable or a spool is replaying).
 */
export class ToolCallSearchRepository {
  /** Most Claude calls paired with their results in one statement. */
  private static readonly MAX_PAIRED_CALLS = 500;

  /** Lower-cased shell tool names whose command text can invoke `sulla <tool>`. */
  private static readonly SHELL_TOOL_NAMES: readonly string[] = [
    'bash',
    'shell',
    'shell_command',
    'exec',
    'exechost',
    'meta/exec',
    'meta/exechost',
    'exec_command',
    'command_execution',
    'local_shell',
    'run_command',
    'execute_command',
  ];

  /** Command-invocation prefix before `sulla <tool>` inside a shell command string. */
  private static readonly SHELL_SULLA_PREFIX =
    '(?:(?:^|\\r?\\n|[;|&(`])[ \\t]*'
    + '|(?:^|[\\s;|&(`/])(?:ba|z|da|a)?sh(?:[ \\t]+-[a-z]+)*[ \\t]+-[a-z]*c[ \\t]+[\'"]?[ \\t]*)'
    + '(?:(?:command|env|sudo|if|while|until|then|do|else|elif|time|exec|nohup|!|[{])[ \\t]+'
    + '|timeout[ \\t]+(?:(?:-[a-zA-Z0-9=-]+|[0-9.]+[smhd]?)[ \\t]+)+'
    + '|[A-Za-z_][A-Za-z0-9_]*=(?:\'[^\']*\'|"[^"]*"|[^\\s\'"]*)[ \\t]+)*';

  /** Right-side token boundary immediately after a shell `sulla <tool>` invocation. */
  private static readonly SHELL_TOOL_BOUNDARY = '(?:$|[\\s\'"`;|&)\\]])';

  /** Words too common to narrow a trigram-index message search. */
  private static readonly STOP_WORDS: ReadonlySet<string> = new Set([
    'the', 'and', 'for', 'are', 'but', 'not', 'you', 'all', 'any', 'can', 'was', 'our', 'out', 'has', 'had', 'his', 'her', 'its',
    'how', 'who', 'why', 'did', 'does', 'what', 'with', 'this', 'that', 'from', 'have', 'they', 'will', 'your', 'into', 'than',
    'then', 'them', 'these', 'those', 'were', 'been', 'also', 'just', 'some', 'when', 'where', 'there', 'their', 'which',
    'would', 'could', 'should', 'about', 'only', 'over', 'very', 'more', 'most', 'such', 'each', 'here', 'like', 'make',
  ]);

  constructor(
    private readonly database: SearchDatabase = postgresClient,
    private readonly limits: ToolCallSearchLimits = DEFAULT_TOOL_CALL_SEARCH_LIMITS,
    private readonly outcomes: ToolCallOutcomeClassifier = new ToolCallOutcomeClassifier(),
  ) {}

  /**
   * One chunk of transcript tool calls (tool_call rows, Claude/Codex cli_event
   * calls, llm_call response tool calls), newest first, below `cursor`.
   */
  async searchTranscriptCalls(
    scope: ToolCallSearchScope,
    options: { cursor?: ToolCallScanCursor; chunkRows: number; timeoutMs?: number },
  ): Promise<ToolCallSearchPage> {
    const cursor = options.cursor ?? {};
    const chunkRows = this.clamp(options.chunkRows, this.limits.maxChunkRows);
    const llmRows = Math.max(1, Math.floor(chunkRows / 4));
    const p = new SqlParameterList();
    const argsCap = p.add(this.limits.argsChars);
    const resultCap = p.add(this.limits.resultChars);
    const fetch = p.add(this.limits.fetchRows);
    const filters = (alias: string) => `${ this.callFilters(scope, p, alias) } AND ${ this.walletIdSeal(alias) }`;
    const fallbackFilters = (alias: string) => `${ filters(alias) } AND ${ this.noToolCallRow(alias) }`;

    const rows = await this.read<RawCallRow>(`
      WITH tc_scan AS (
        ${ this.transcriptScanQuery({
          columns:   'id, thread_id, job_id, agent_id, provider, tags, COALESCE(event_at, ingested_at) AS at, raw_event',
          eventType: 'tool_call',
          scope,
          p,
          limit:     chunkRows,
          key:       cursor.toolCall,
        }) }
      ),
      tc AS (
        SELECT 'tool_call'::text AS shape, r.id::text AS row_id, r.thread_id, NULL::text AS conversation_id, r.job_id, r.agent_id,
               r.provider, r.at, r.raw_event->>'toolName' AS tool_name, r.raw_event->>'toolCallId' AS call_id,
               r.raw_event->'args' AS args_json, (r.raw_event->'result') IS NOT NULL AS has_result,
               ${ this.textOf("r.raw_event->'result'") } AS result_full,
               CASE WHEN jsonb_typeof(r.raw_event->'result') = 'object' THEN r.raw_event->'result' END AS outcome,
               r.raw_event->'_transcript_storage' AS storage, r.tags
        FROM tc_scan r
      ),
      cli_scan AS (
        ${ this.transcriptScanQuery({
          columns:   "id, thread_id, job_id, agent_id, raw_event->>'provider' AS provider, tags, COALESCE(event_at, ingested_at) AS at, raw_event->'event' AS ev",
          eventType: 'cli_event',
          scope,
          p,
          limit:     chunkRows,
          key:       cursor.cli,
        }) }
      ),
      cli AS (
        SELECT 'claude_cli'::text AS shape, r.id::text || ':' || block.ordinality AS row_id, r.thread_id, NULL::text AS conversation_id,
               r.job_id, r.agent_id, r.provider, r.at, block.value->>'name' AS tool_name, block.value->>'id' AS call_id,
               block.value->'input' AS args_json, FALSE AS has_result, NULL::text AS result_full, NULL::jsonb AS outcome, NULL::jsonb AS storage, r.tags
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
               NULL::jsonb, r.tags
        FROM cli_scan r
        WHERE r.ev->>'type' IN ('item.started', 'item.completed')
          AND r.ev->'item'->>'type' IN ('command_execution', 'mcp_tool_call', 'function_call', 'web_search', 'file_change')
          AND ${ this.noCodexCompletion('r') }
      ),
      llm_scan AS (
        ${ this.transcriptScanQuery({
          columns:   "id, thread_id, job_id, agent_id, provider, tags, COALESCE(event_at, ingested_at) AS at, CASE WHEN raw_event->>'direction' = 'response' THEN raw_event->'toolCalls' END AS calls",
          eventType: 'llm_call',
          scope,
          p,
          limit:     llmRows,
          key:       cursor.llm,
        }) }
      ),
      llm AS (
        SELECT 'llm_call'::text AS shape, r.id::text || ':' || c.ordinality AS row_id, r.thread_id, NULL::text AS conversation_id,
               r.job_id, r.agent_id, r.provider, r.at, c.value->>'name' AS tool_name, c.value->>'id' AS call_id,
               COALESCE(c.value->'args', c.value->'arguments', c.value->'input') AS args_json, FALSE AS has_result,
               NULL::text AS result_full, NULL::jsonb AS outcome, NULL::jsonb AS storage, r.tags
        FROM llm_scan r
        CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(r.calls) = 'array' THEN r.calls ELSE '[]'::jsonb END)
          WITH ORDINALITY AS c(value, ordinality)
      )
      SELECT u.*, s.*
      FROM (
        SELECT ${ this.scanStats([
          { cte: 'tc_scan', alias: 'tc' }, { cte: 'cli_scan', alias: 'cli' }, { cte: 'llm_scan', alias: 'llm' },
        ]) }
      ) s
      LEFT JOIN (
        (${ this.project('tc', argsCap, resultCap, fetch, filters) })
        UNION ALL
        (${ this.project('cli', argsCap, resultCap, fetch, fallbackFilters) })
        UNION ALL
        (${ this.project('llm', argsCap, resultCap, fetch, fallbackFilters) })
      ) u ON TRUE
    `, p.values, options.timeoutMs);

    return this.page(rows, cursor, [
      { alias: 'tc', key: 'toolCall', chunk: chunkRows },
      { alias: 'cli', key: 'cli', chunk: chunkRows },
      { alias: 'llm', key: 'llm', chunk: llmRows },
    ]);
  }

  /**
   * One chunk of chat-store tool calls: the next `conversations` most recently
   * active conversations (keyset on last_active_at, id), then each one's
   * newest tool rows by its own index; wide columns are read only for those
   * rows. Graph-style rows keep their arguments on the assistant row whose
   * tool_calls holds the same id; that row is joined for arguments and for the
   * wallet check. `walletPattern` is the POSIX regex owned by
   * WalletProvenanceFilter.
   */
  async searchChatCalls(
    scope: ToolCallSearchScope,
    walletPattern: string,
    options: { cursor?: ToolCallScanKey | null; conversations: number; timeoutMs?: number },
  ): Promise<ToolCallSearchPage> {
    const conversations = this.clamp(options.conversations, this.limits.maxChunkConversations);
    const p = new SqlParameterList();
    const argsCap = p.add(this.limits.argsChars);
    const resultCap = p.add(this.limits.resultChars);
    const fetch = p.add(this.limits.fetchRows);
    const wallet = p.add(walletPattern);
    const conversationScope = this.chatConversationScope(scope, p);
    const messageWindow = this.chatMessageWindow(scope, p);
    const from = this.keyset(options.cursor, p, 'ch.last_active_at', 'ch.id', 'text');
    const conversationCap = p.add(conversations);
    const perConversation = scope.tag ? '' : p.add(this.limits.chatRowsPerConversation);
    const filters = (alias: string) => `${ this.callFilters(scope, p, alias) } AND ${ this.walletIdSeal(alias, 'chat') } AND ${ this.noTranscriptTwin(alias) }`;

    const rows = await this.read<RawCallRow>(`
      WITH chat_scan AS (
        SELECT ch.id, ch.thread_id, ch.agent_id, ch.last_active_at AS at,
               COALESCE(ch.thread_state->'thread'->>'backendThreadId', ch.thread_id, ch.id) AS transcript_thread
        FROM conversation_history ch
        WHERE ch.last_active_at IS NOT NULL AND ch.deleted_at IS NULL ${ conversationScope } ${ from }
        ORDER BY ch.last_active_at DESC, ch.id DESC
        LIMIT ${ conversationCap }::int
      ),
      chat_keys AS (
        SELECT c.id AS conversation_id, COALESCE(c.thread_id, c.id) AS thread_id, c.transcript_thread, c.agent_id, k.id AS message_id
        FROM chat_scan c
        CROSS JOIN LATERAL (
          SELECT m.id FROM conversation_messages m
          WHERE m.conversation_id = c.id AND m.deleted_at IS NULL AND m.tool_name IS NOT NULL ${ messageWindow }
          ORDER BY m.created_at DESC, m.seq DESC
          ${ scope.tag ? '' : `LIMIT ${ perConversation }::int` }
        ) k
      ),
      chat_rows AS (
        SELECT k.conversation_id, k.thread_id, k.transcript_thread, k.agent_id, m.id, m.created_at AS at, m.tool_name, m.tool_call_id, m.tool_result, m.content, m.tags,
               call.value AS call_json
        FROM chat_keys k
        JOIN conversation_messages m ON m.id = k.message_id
        LEFT JOIN LATERAL (
          SELECT a.tool_calls FROM conversation_messages a
          WHERE jsonb_typeof(m.tool_calls) IS DISTINCT FROM 'array' AND m.tool_call_id IS NOT NULL
            AND a.conversation_id = m.conversation_id AND a.deleted_at IS NULL
            AND a.seq < m.seq AND a.seq >= m.seq - 500 AND jsonb_typeof(a.tool_calls) = 'array'
            AND a.tool_calls @> jsonb_build_array(jsonb_build_object('id', m.tool_call_id))
          ORDER BY a.seq DESC LIMIT 1
        ) assistant ON TRUE
        LEFT JOIN LATERAL (
          SELECT c.value FROM jsonb_array_elements(COALESCE(
            CASE WHEN jsonb_typeof(m.tool_calls) = 'array' THEN m.tool_calls END, assistant.tool_calls, '[]'::jsonb)) c
          ORDER BY (c.value->>'id' = m.tool_call_id) DESC NULLS LAST LIMIT 1
        ) call ON TRUE
      ),
      chat AS (
        SELECT 'chat'::text AS shape, r.id::text AS row_id, r.thread_id, r.transcript_thread, r.conversation_id, NULL::text AS job_id, r.agent_id,
               NULL::text AS provider, r.at, r.tool_name, r.tool_call_id AS call_id,
               COALESCE(r.call_json->'arguments', r.call_json->'function'->'arguments', r.call_json->'input', r.call_json->'args') AS args_json,
               CASE WHEN jsonb_typeof(r.tool_result) = 'object'
                    THEN COALESCE(r.tool_result->>'status', '') <> 'running'
                         AND (COALESCE(jsonb_typeof(r.tool_result->'output'), 'null') <> 'null' OR NULLIF(r.tool_result->>'error', '') IS NOT NULL)
                    ELSE r.content IS NOT NULL END AS has_result,
               COALESCE(${ this.textOf("r.tool_result->'output'") }, ${ this.textOf("r.tool_result->'error'") }, r.content) AS result_full,
               CASE WHEN jsonb_typeof(r.tool_result) = 'object' THEN r.tool_result END AS outcome,
               NULL::jsonb AS storage, r.tags
        FROM chat_rows r
        WHERE NOT (concat_ws(' ', r.call_json::text, r.tool_result::text, r.content) ~* ${ wallet })
      )
      SELECT u.*, s.*
      FROM (SELECT ${ this.scanStats([{ cte: 'chat_scan', alias: 'chat' }]) }) s
      LEFT JOIN (${ this.project('chat', argsCap, resultCap, fetch, filters) }) u ON TRUE
    `, p.values, options.timeoutMs);

    return this.page(rows, { chat: options.cursor }, [{ alias: 'chat', key: 'chat', chunk: conversations }]);
  }

  /**
   * The tool_result block for each Claude cli call (same thread, from the
   * call to two hours after it), looked up per call on the (thread_id,
   * event_type, time) index. An is_error block wins over an earlier
   * success block, matching the failed-only SQL test (claudeErrorResult). Duplicates and wallet calls are already removed
   * inside the search statements.
   */
  async findClaudeResults(
    calls: ReadonlyArray<{ threadId: string; callId: string; at: string | null }>,
    timeoutMs?: number,
    maxCalls: number = this.limits.fetchRows,
  ): Promise<ToolCallCompanionRow[]> {
    const wanted = calls.filter(row => row.at && row.callId).slice(0, this.clamp(maxCalls, ToolCallSearchRepository.MAX_PAIRED_CALLS));
    if (wanted.length === 0) return [];
    const p = new SqlParameterList();
    const threads = p.add(wanted.map(row => row.threadId));
    const ids = p.add(wanted.map(row => row.callId));
    const times = p.add(wanted.map(row => row.at));
    const resultCap = p.add(this.limits.resultChars);
    const rows = await this.read<{ thread_id: string; call_id: string; at: Date | string | null; result_text: string | null; result_len: number | string | null; is_error: boolean | null }>(`
      SELECT c.thread_id, c.call_id, r.at, left(r.content, ${ resultCap }::int) AS result_text, length(r.content) AS result_len, r.is_error
      FROM unnest(${ threads }::text[], ${ ids }::text[], ${ times }::timestamptz[]) AS c(thread_id, call_id, at)
      CROSS JOIN LATERAL (
        SELECT COALESCE(m.event_at, m.ingested_at) AS at, ${ this.textOf("block.value->'content'") } AS content, (block.value->>'is_error') = 'true' AS is_error
        FROM agent_transcript_messages m
        CROSS JOIN LATERAL jsonb_array_elements(
          CASE WHEN jsonb_typeof(m.raw_event->'event'->'message'->'content') = 'array' THEN m.raw_event->'event'->'message'->'content' ELSE '[]'::jsonb END
        ) AS block(value)
        WHERE m.thread_id = c.thread_id AND m.event_type = 'cli_event'
          AND COALESCE(m.event_at, m.ingested_at) BETWEEN c.at AND c.at + interval '2 hours'
          AND m.raw_event->'event'->>'type' = 'user' AND block.value->>'type' = 'tool_result' AND block.value->>'tool_use_id' = c.call_id
        ORDER BY ((block.value->>'is_error') = 'true') DESC, COALESCE(m.event_at, m.ingested_at) ASC
        LIMIT 1
      ) r
    `, p.values, timeoutMs);
    return rows.map(row => ({
      kind:         'claude_result' as const,
      threadId:     row.thread_id,
      callId:       row.call_id,
      at:           this.iso(row.at),
      resultText:   row.result_text,
      resultLength: Number(row.result_len ?? 0),
      isError:      row.is_error === true,
    }));
  }

  /**
   * Messages (not tool calls) containing any of `scope.messageTerms`, newest
   * first. When every term has three or more characters the candidates come
   * from the trigram indexes on message content (migration 0192), capped at
   * `messageScanRows`; only distinctive terms (indexCandidateTerms) select
   * candidates, so a common word can't turn the index lookup into a read of
   * most of the table. A shorter term can't use the indexes, so the search then reads
   * only the newest `messageScanRows` transcript messages and the newest
   * `messageScanConversations` chat conversations. Tag-scoped searches use the
   * tag index directly and still use the same recency cap. Each row reports
   * which terms it contains so callers can rank by matched-term count.
   */
  async searchMessages(scope: ToolCallSearchScope, walletPattern: string, options: { snippetRadius?: number; timeoutMs?: number } = {}): Promise<MessageSearchPage> {
    const terms = scope.messageTerms ?? [];
    const tagOnly = terms.length === 0 && Boolean(scope.tag);
    if (terms.length === 0 && !tagOnly) return { rows: [], capped: false, scanCapped: false };
    const p = new SqlParameterList();
    const first = terms.length > 0 ? p.add(terms[0]) : '';
    const radius = p.add(options.snippetRadius ?? 160);
    const wallet = p.add(walletPattern);
    const fetch = p.add(this.limits.fetchRows);
    const conversationScope = this.chatConversationScope(scope, p);
    const messageWindow = this.chatMessageWindow(scope, p);
    const candidates = this.indexCandidateTerms(terms);
    const indexed = candidates.length > 0;
    const tagScoped = Boolean(scope.tag);
    const chatScanRows = indexed || tagScoped ? p.add(this.limits.messageScanRows + 1) : '';
    const scanConversations = indexed || tagScoped ? '' : p.add(this.limits.messageScanConversations + 1);
    const transcriptAny = indexed ? `AND (${ candidates.map(term => this.termMatch(term, p, "(raw_event->>'content')")).join(' OR ') })` : '';
    const chatAny = indexed ? `AND (${ candidates.map(term => this.termMatch(term, p, 'm.content')).join(' OR ') })` : '';
    const transcriptMatch = tagOnly ? 'ARRAY[]::int[]' : this.termMatches(terms, p, 'r.content');
    const chatMatch = tagOnly ? 'ARRAY[]::int[]' : this.termMatches(terms, p, 'r.content');
    const transcriptSnippet = tagOnly ? `left(r.content, ${ radius }::int * 2)` : `substr(r.content, GREATEST(1, strpos(lower(r.content), ${ first }) - ${ radius }::int), ${ radius }::int * 2)`;
    const chatSnippet = tagOnly ? `left(r.content, ${ radius }::int * 2)` : `substr(r.content, GREATEST(1, strpos(lower(r.content), ${ first }) - ${ radius }::int), ${ radius }::int * 2)`;
    const chatSource = indexed || tagScoped
      ? `
      chat_messages AS (
        SELECT m.conversation_id, COALESCE(ch.thread_id, m.conversation_id) AS thread_id, m.role, m.created_at AS at, m.seq, m.content, m.tags
        FROM conversation_messages m
        JOIN conversation_history ch ON ch.id = m.conversation_id
        WHERE m.deleted_at IS NULL AND m.tool_name IS NULL ${ chatAny } ${ messageWindow }
          AND ch.deleted_at IS NULL ${ conversationScope }
        ORDER BY m.created_at DESC, m.seq DESC LIMIT ${ chatScanRows }::int
      )`
      : `
      chat_scan AS (
        SELECT ch.id, ch.thread_id
        FROM conversation_history ch
        WHERE ch.last_active_at IS NOT NULL AND ch.deleted_at IS NULL ${ conversationScope }
        ORDER BY ch.last_active_at DESC, ch.id DESC
        LIMIT ${ scanConversations }::int
      ),
      chat_messages AS (
        SELECT c.id AS conversation_id, COALESCE(c.thread_id, c.id) AS thread_id, m.role, m.created_at AS at, m.seq, m.content, m.tags
        FROM chat_scan c
        CROSS JOIN LATERAL (
          SELECT m.role, m.created_at, m.seq, m.content, m.tags FROM conversation_messages m
          WHERE m.conversation_id = c.id AND m.deleted_at IS NULL AND m.tool_name IS NULL ${ messageWindow }
          ORDER BY m.created_at DESC, m.seq DESC
          LIMIT 200
        ) m
      )`;
    const rows = await this.read<{
      source: 'transcript' | 'chat' | null; thread_id: string; conversation_id: string | null; role: string | null;
      at: Date | string | null; matched: number[] | null; snippet: string | null; tags: string[] | null; transcript_scanned: number | string; chat_scanned: number | string;
    }>(`
      WITH transcript_scan AS (
        ${ this.transcriptScanQuery({
          columns:    "thread_id, role, tags, COALESCE(event_at, ingested_at) AS at, id, raw_event->>'content' AS content",
          eventType:  'message',
          scope,
          p,
          limit:      this.limits.messageScanRows + 1,
          extraWhere: transcriptAny,
        }) }
      ),${ chatSource }
      SELECT u.*, s.*
      FROM (SELECT (SELECT count(*) FROM transcript_scan)::int AS transcript_scanned,
                   (SELECT count(*) FROM ${ indexed || tagScoped ? 'chat_messages' : 'chat_scan' })::int AS chat_scanned) s
      LEFT JOIN (
        (SELECT 'transcript'::text AS source, r.thread_id, NULL::text AS conversation_id, r.role, r.at, x.matched, r.tags,
                ${ transcriptSnippet } AS snippet
         FROM transcript_scan r
         CROSS JOIN LATERAL (SELECT ${ transcriptMatch } AS matched) x
         WHERE ${ tagOnly ? 'TRUE' : 'cardinality(x.matched) > 0' } AND NOT (r.content ~* ${ wallet })
         ORDER BY r.at DESC, r.id DESC
         LIMIT ${ fetch }::int + 1)
        UNION ALL
        (SELECT 'chat'::text, r.thread_id, r.conversation_id, r.role, r.at, x.matched, r.tags,
                ${ chatSnippet }
         FROM chat_messages r
         CROSS JOIN LATERAL (SELECT ${ chatMatch } AS matched) x
         WHERE ${ tagOnly ? 'TRUE' : 'cardinality(x.matched) > 0' } AND NOT (r.content ~* ${ wallet })
         ORDER BY r.at DESC, r.seq DESC
         LIMIT ${ fetch }::int + 1)
      ) u ON TRUE
    `, p.values, options.timeoutMs);
    const stats = rows[0];
    const matched = rows.filter(row => row.source === 'transcript' || row.source === 'chat');
    const capped = matched.filter(row => row.source === 'transcript').length > this.limits.fetchRows
      || matched.filter(row => row.source === 'chat').length > this.limits.fetchRows;
    return {
      capped,
      scanCapped: Number(stats?.transcript_scanned ?? 0) > this.limits.messageScanRows
        || Number(stats?.chat_scanned ?? 0) > (indexed || tagScoped ? this.limits.messageScanRows : this.limits.messageScanConversations),
      rows: matched.map(row => ({
        source:         row.source as 'transcript' | 'chat',
        threadId:       row.thread_id,
        conversationId: row.conversation_id,
        role:           row.role,
        at:             this.iso(row.at),
        matchedTerms:   (row.matched ?? []).map(Number),
        snippet:        row.snippet ?? '',
        tags:           row.tags ?? [],
      })),
    };
  }

  /** Titles, first user lines (transcript and chat store), worker labels and message counts for each thread key, in one statement. */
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
        SELECT left(COALESCE(
          cli.raw_event->'event'->>'prompt',
          (
            SELECT prompt_snapshot.raw_event->'payload'->>'prompt'
            FROM agent_transcript_messages prompt_snapshot
            WHERE prompt_snapshot.thread_id = cli.thread_id
              AND prompt_snapshot.event_type = 'prompt_snapshot'
              AND prompt_snapshot.raw_event->>'snapshotSource' = 'cli_event_prompt'
              AND (prompt_snapshot.raw_event->>'snapshotField' = 'prompt'
                OR prompt_snapshot.raw_event->>'snapshotField' IS NULL)
              AND prompt_snapshot.raw_event->>'snapshotId' = COALESCE(
                NULLIF(cli.raw_event->>'promptRef', ''),
                NULLIF(cli.raw_event->'promptFieldRefs'->>'prompt', '')
              )
            ORDER BY prompt_snapshot.id DESC
            LIMIT 1
          )
        ), 400) AS prompt
        FROM agent_transcript_messages cli
        WHERE cli.thread_id = k.tkey AND cli.event_type = 'cli_event' AND cli.raw_event->>'direction' = 'prompt'
        ORDER BY COALESCE(cli.event_at, cli.ingested_at) ASC, cli.id ASC LIMIT 1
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
  async resolveDescendants(ids: readonly string[], timeoutMs?: number): Promise<{ threadIds: string[]; jobIds: string[]; capped: boolean }> {
    const seed = this.idSet(ids, 50);
    if (seed.length === 0) return { threadIds: [], jobIds: [], capped: false };
    const rows = await this.read<{ thread_id: string | null; job_id: string | null }>(`
      WITH RECURSIVE related AS (
        SELECT ch.id, ch.thread_id, NULLIF(ch.thread_state->'thread'->>'backendThreadId', '') AS backend_thread
        FROM conversation_history ch
        WHERE ch.id = ANY($1::text[]) OR ch.thread_id = ANY($1::text[])
           OR ch.thread_state->'thread'->>'backendThreadId' = ANY($1::text[])
      ),
      seed AS (
        SELECT s AS thread_id FROM unnest($1::text[]) AS s
        UNION SELECT id FROM related
        UNION SELECT thread_id FROM related WHERE thread_id IS NOT NULL
        UNION SELECT backend_thread FROM related WHERE backend_thread IS NOT NULL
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
    `, [seed, this.limits.maxDepth, this.limits.maxDescendants + 1], timeoutMs);
    const threadIds = new Set<string>(seed);
    const jobIds = new Set<string>();
    for (const row of rows) {
      if (row.thread_id) threadIds.add(row.thread_id);
      if (row.job_id) jobIds.add(row.job_id);
    }
    return { threadIds: [...threadIds], jobIds: [...jobIds], capped: rows.length > this.limits.maxDescendants };
  }

  /**
   * The thread ids naming one conversation or job: related history ids,
   * thread ids, the backend (transcript) thread a chat tab records in
   * thread_state.thread.backendThreadId (and, given that backend thread, the
   * chat tabs linked to it), and a job's task threads. The backend thread
   * must be in scope: chat rows whose transcript twin lives there are hidden,
   * so its transcript rows are where those calls are found.
   */
  async resolveConversation(id: string, timeoutMs?: number): Promise<string[]> {
    if (!id) return [];
    const rows = await this.read<{ id: string | null }>(`
      WITH related AS (
        SELECT ch.id, ch.thread_id, NULLIF(ch.thread_state->'thread'->>'backendThreadId', '') AS backend_thread
        FROM conversation_history ch
        WHERE ch.id = $1 OR ch.thread_id = $1 OR ch.thread_state->'thread'->>'backendThreadId' = $1
        LIMIT 50
      )
      SELECT $1::text AS id
      UNION SELECT id FROM related
      UNION SELECT thread_id FROM related WHERE thread_id IS NOT NULL
      UNION SELECT backend_thread FROM related WHERE backend_thread IS NOT NULL
      UNION SELECT t.thread_id FROM agent_job_tasks t WHERE t.job_id = $1 AND t.thread_id IS NOT NULL
      LIMIT 50
    `, [id], timeoutMs);
    return [...new Set(rows.map(row => row.id).filter((value): value is string => Boolean(value)))];
  }

  /** The projected, filtered, newest-first rows of one branch, with its in-chunk match count. */
  private project(branch: string, argsCap: string, resultCap: string, fetch: string, filters: (alias: string) => string): string {
    return `
      SELECT b.shape, b.row_id, b.thread_id, b.conversation_id, b.job_id, b.agent_id, b.provider, b.at, b.tool_name, b.call_id, b.tags,
             left(b.args_full, ${ argsCap }::int) AS args_text, length(b.args_full) AS args_len,
             b.has_result, left(b.result_full, ${ resultCap }::int) AS result_text, length(b.result_full) AS result_len,
             b.outcome, b.storage, count(*) OVER () AS match_total
      FROM (SELECT x.*, COALESCE(x.args_json::text, '') AS args_full FROM ${ branch } x) b
      WHERE ${ filters('b') }
      ORDER BY b.at DESC NULLS LAST, b.row_id DESC
      LIMIT ${ fetch }::int + 1`;
  }

  /** Per scan CTE: rows examined and the keyset of the oldest one (`<alias>_scanned`, `<alias>_last`). */
  private scanStats(sources: Array<{ cte: string; alias: string }>): string {
    return sources.map(({ cte, alias }) => `
      (SELECT count(*) FROM ${ cte })::int AS ${ alias }_scanned,
      (SELECT at::text || '|' || id::text FROM ${ cte } ORDER BY at ASC, id ASC LIMIT 1) AS ${ alias }_last`).join(',');
  }

  /** Builds a page from statement rows: matched rows (fetch cap per branch), counts and next cursors. */
  private page(rows: RawCallRow[], cursor: ToolCallScanCursor, sources: ScanSource[]): ToolCallSearchPage {
    const stats: Record<string, unknown> = rows[0] ?? {};
    const matched = rows.filter(row => row.shape !== null && row.shape !== undefined);
    const next: ToolCallScanCursor = {};
    let scanned = 0;
    for (const source of sources) {
      scanned += Number(stats[`${ source.alias }_scanned`] ?? 0);
      next[source.key] = this.nextKey(cursor[source.key], stats[`${ source.alias }_scanned`], stats[`${ source.alias }_last`], source.chunk);
    }
    const perBranch = new Map<string, RawCallRow[]>();
    for (const row of matched) {
      const branch = this.branchOf(row);
      const list = perBranch.get(branch) ?? [];
      list.push(row);
      perBranch.set(branch, list);
    }
    let fetchCapped = false;
    let matchTotal = 0;
    const kept: RawCallRow[] = [];
    for (const list of perBranch.values()) {
      if (list.length > this.limits.fetchRows) fetchCapped = true;
      matchTotal += Number(list[0]?.match_total ?? 0);
      kept.push(...list.slice(0, this.limits.fetchRows));
    }
    kept.sort((a, b) => this.millis(b.at) - this.millis(a.at) || b.row_id.localeCompare(a.row_id));
    return {
      rows:      kept.map(row => this.toCallRow(row)),
      fetchCapped,
      matchTotal,
      scanned,
      next,
      exhausted: sources.every(source => next[source.key] === null),
    };
  }

  /** Keyset condition for rows older than `key`; an exhausted source scans nothing. */
  private keyset(key: ToolCallScanKey | null | undefined, p: SqlParameterList, timeColumn: string, idColumn: string, idType: 'bigint' | 'text'): string {
    if (key === null) return 'AND FALSE';
    if (!key) return '';
    return `AND (${ timeColumn }, ${ idColumn }) < (${ p.add(key.at) }::timestamptz, ${ p.add(key.id) }::${ idType })`;
  }

  /** The next start position of a source: null once a chunk came back short (nothing older remains). */
  private nextKey(current: ToolCallScanKey | null | undefined, scanned: unknown, last: unknown, chunkRows: number): ToolCallScanKey | null {
    if (current === null) return null;
    if (Number(scanned ?? 0) < chunkRows || typeof last !== 'string' || !last) return null;
    const split = last.lastIndexOf('|');
    return { at: last.slice(0, split), id: last.slice(split + 1) };
  }

  /**
   * A cli/llm fallback call that already has its canonical tool_call row in
   * the same thread (exact id, or the scoped `-<id>` form CLI providers log),
   * looked up from shortly before the call to two hours after it.
   */
  private noToolCallRow(alias: string): string {
    return `NOT EXISTS (
      SELECT 1 FROM agent_transcript_messages tc
      WHERE tc.thread_id = ${ alias }.thread_id AND tc.event_type = 'tool_call' AND ${ alias }.call_id IS NOT NULL
        AND COALESCE(tc.event_at, tc.ingested_at) BETWEEN ${ alias }.at - interval '1 minute' AND ${ alias }.at + interval '2 hours'
        AND (tc.raw_event->>'toolCallId' = ${ alias }.call_id
             OR right(tc.raw_event->>'toolCallId', length(${ alias }.call_id) + 1) = '-' || regexp_replace(${ alias }.call_id, '[^A-Za-z0-9_.-]', '-', 'g')))`;
  }

  /**
   * A chat-store tool row that the transcript already records: a tool_call row
   * in the conversation's transcript thread (conversation_history
   * backendThreadId, else its thread id). A chat row with a call id (chat tab
   * rows store `tool_<transcript call id>`) needs that exact id (or the scoped
   * `-<id>` form) from shortly before it to two hours after, since a tool_call
   * row's time can be when a long call finished. Only a chat row with no call
   * id falls back to the same tool name within two minutes.
   */
  private noTranscriptTwin(alias: string): string {
    const id = this.chatCallId(alias);
    return `NOT EXISTS (
      SELECT 1 FROM agent_transcript_messages tw
      WHERE tw.thread_id IN (${ alias }.transcript_thread, ${ alias }.thread_id) AND tw.event_type = 'tool_call'
        AND CASE WHEN NULLIF(${ alias }.call_id, '') IS NOT NULL
          THEN COALESCE(tw.event_at, tw.ingested_at) BETWEEN ${ alias }.at - interval '1 minute' AND ${ alias }.at + interval '2 hours'
               AND (tw.raw_event->>'toolCallId' = ${ id }
                    OR right(tw.raw_event->>'toolCallId', length(${ id }) + 1) = '-' || regexp_replace(${ id }, '[^A-Za-z0-9_.-]', '-', 'g'))
          ELSE COALESCE(tw.event_at, tw.ingested_at) BETWEEN ${ alias }.at - interval '2 minutes' AND ${ alias }.at + interval '2 minutes'
               AND lower(tw.raw_event->>'toolName') = lower(${ alias }.tool_name)
        END)`;
  }

  /** A chat row's call id in transcript form (chat tab rows prefix it with `tool_`). */
  private chatCallId(alias: string): string {
    return `regexp_replace(${ alias }.call_id, '^tool_', '')`;
  }

  /** A Codex item.started row whose item.completed row (same thread and item id, within two hours) exists. */
  private noCodexCompletion(alias: string): string {
    return `NOT (${ alias }.ev->>'type' = 'item.started' AND EXISTS (
      SELECT 1 FROM agent_transcript_messages cc
      WHERE cc.thread_id = ${ alias }.thread_id AND cc.event_type = 'cli_event'
        AND COALESCE(cc.event_at, cc.ingested_at) BETWEEN ${ alias }.at AND ${ alias }.at + interval '2 hours'
        AND cc.raw_event->'event'->>'type' = 'item.completed'
        AND COALESCE(cc.raw_event->'event'->'item'->>'id', cc.raw_event->'event'->'item'->>'call_id')
            = COALESCE(${ alias }.ev->'item'->>'id', ${ alias }.ev->'item'->>'call_id')))`;
  }

  /** A Claude tool_use whose tool_result block (same thread, within two hours) has is_error = true. */
  private claudeErrorResult(alias: string): string {
    return `EXISTS (
      SELECT 1 FROM agent_transcript_messages cr
      CROSS JOIN LATERAL jsonb_array_elements(
        CASE WHEN jsonb_typeof(cr.raw_event->'event'->'message'->'content') = 'array' THEN cr.raw_event->'event'->'message'->'content' ELSE '[]'::jsonb END
      ) AS block(value)
      WHERE cr.thread_id = ${ alias }.thread_id AND cr.event_type = 'cli_event'
        AND COALESCE(cr.event_at, cr.ingested_at) BETWEEN ${ alias }.at AND ${ alias }.at + interval '2 hours'
        AND cr.raw_event->'event'->>'type' = 'user' AND block.value->>'type' = 'tool_result'
        AND block.value->>'tool_use_id' = ${ alias }.call_id AND (block.value->>'is_error') = 'true')`;
  }

  /**
   * Excludes a call whose id is one of its thread's saved wallet call ids,
   * exactly or as the `-<id>` suffix ProviderToolTranscriptSink gives scoped
   * ids (characters outside [A-Za-z0-9_.-] become '-'), in either direction.
   * Chat rows are checked by their transcript-form id (`tool_` prefix
   * stripped) against the wallet ids of both the conversation's transcript
   * (backend) thread and its own thread.
   */
  private walletIdSeal(alias: string, shape: 'transcript' | 'chat' = 'transcript'): string {
    const id = shape === 'chat' ? this.chatCallId(alias) : `${ alias }.call_id`;
    const threads = shape === 'chat' ? `wc.thread_id IN (${ alias }.transcript_thread, ${ alias }.thread_id)` : `wc.thread_id = ${ alias }.thread_id`;
    return `NOT EXISTS (
      SELECT 1 FROM agent_transcript_cursors wc
      CROSS JOIN LATERAL unnest(wc.wallet_call_ids) AS w(id)
      WHERE ${ threads } AND ${ alias }.call_id IS NOT NULL
        AND (${ id } = w.id
             OR right(${ id }, length(w.id) + 1) = '-' || regexp_replace(w.id, '[^A-Za-z0-9_.-]', '-', 'g')
             OR right(w.id, length(${ id }) + 1) = '-' || ${ id }))`;
  }

  /**
   * The message terms that select trigram-index candidates: never stop-words,
   * and the four-plus-character terms when there are any (a three-letter
   * word matches too many rows to narrow the scan). Empty = no term can use
   * the indexes, so the recency scan runs; that also happens when any term
   * is shorter than three characters.
   */
  private indexCandidateTerms(terms: readonly string[]): string[] {
    if (terms.length === 0 || terms.some(term => term.length < 3)) return [];
    const distinct = terms.filter(term => !ToolCallSearchRepository.STOP_WORDS.has(term));
    const long = distinct.filter(term => term.length >= 4);
    return long.length > 0 ? long : distinct;
  }

  /** Chat conversations in scope, by conversation_history columns (indexed recency order). */
  private chatConversationScope(scope: ToolCallSearchScope, p: SqlParameterList): string {
    const parts: string[] = [];
    if (scope.since) parts.push(`ch.last_active_at >= ${ p.add(scope.since.toISOString()) }::timestamptz`);
    if (scope.tag) {
      const tag = p.add(scope.tag);
      parts.push(`(ch.tags @> ARRAY[${ tag }]::text[] OR EXISTS (
        SELECT 1 FROM conversation_messages tagged_message
        WHERE tagged_message.conversation_id = ch.id AND tagged_message.deleted_at IS NULL
          AND tagged_message.tags @> ARRAY[${ tag }]::text[]
      ))`);
    }
    if (scope.threadIds?.length) {
      const ids = p.add(this.idSet(scope.threadIds));
      parts.push(`(ch.id = ANY(${ ids }::text[]) OR ch.thread_id = ANY(${ ids }::text[]))`);
    }
    if (scope.jobId) {
      parts.push(`ch.thread_id IN (SELECT t.thread_id FROM agent_job_tasks t WHERE t.job_id = ${ p.add(scope.jobId) } AND t.thread_id IS NOT NULL)`);
    }
    if (scope.agent) {
      const agent = p.add(scope.agent);
      parts.push(`(ch.agent_id = ${ agent } OR ch.thread_id IN (SELECT t.thread_id FROM agent_job_tasks t WHERE t.agent_id = ${ agent } AND t.thread_id IS NOT NULL LIMIT 5000))`);
    }
    if (scope.excludeThreadIds?.length) {
      const ids = p.add([...scope.excludeThreadIds]);
      parts.push(`NOT (ch.id = ANY(${ ids }::text[]) OR COALESCE(ch.thread_id, '') = ANY(${ ids }::text[]))`);
    }
    return parts.map(part => `AND ${ part }`).join(' ');
  }

  private chatMessageWindow(scope: ToolCallSearchScope, p: SqlParameterList): string {
    const parts: string[] = [];
    if (scope.since) parts.push(`m.created_at >= ${ p.add(scope.since.toISOString()) }::timestamptz`);
    if (scope.before) parts.push(`m.created_at < ${ p.add(scope.before.toISOString()) }::timestamptz`);
    if (scope.tag) parts.push(`m.tags @> ARRAY[${ p.add(scope.tag) }]::text[]`);
    return parts.map(part => `AND ${ part }`).join(' ');
  }

  /**
   * Builds an index-aligned scan over `agent_transcript_messages` for one event
   * type, avoiding `OR` and `ANY()` predicates that defeat B-tree index order
   * scans on scoped `conversationId`, `jobId` or `agent` searches.
   */
  private transcriptScanQuery(options: TranscriptScanOptions): string {
    const { columns, eventType, scope, p, limit, key, extraWhere = '' } = options;
    if (key === null) {
      return `SELECT ${ columns } FROM agent_transcript_messages WHERE FALSE`;
    }

    // A tag index is selective enough to scan all tagged messages; applying a
    // newest-N limit here would make a tag-only search miss older run rows.
    if (limit <= 0) {
      const remaining = this.transcriptRemainingFilters(scope, p);
      return `
        SELECT ${ columns }
        FROM agent_transcript_messages
        WHERE event_type = '${ eventType }' ${ remaining } ${ extraWhere }
        ORDER BY COALESCE(event_at, ingested_at) DESC, id DESC`;
    }

    const limitParam = p.add(limit);
    const keyset = this.keyset(key, p, 'COALESCE(event_at, ingested_at)', 'id', 'bigint');

    if (scope.threadIds?.length) {
      const threads = p.add(this.idSet(scope.threadIds));
      const remaining = this.transcriptRemainingFilters(scope, p, 'threadIds');
      return `
        SELECT m.*
        FROM unnest(${ threads }::text[]) AS scope_t(tid)
        CROSS JOIN LATERAL (
          SELECT ${ columns }
          FROM agent_transcript_messages
          WHERE thread_id = scope_t.tid AND event_type = '${ eventType }' ${ remaining } ${ keyset } ${ extraWhere }
          ORDER BY COALESCE(event_at, ingested_at) DESC, id DESC
          LIMIT ${ limitParam }::int
        ) m
        ORDER BY m.at DESC, m.id DESC
        LIMIT ${ limitParam }::int`;
    }

    if (scope.jobId) {
      const job = p.add(scope.jobId);
      const remaining = this.transcriptRemainingFilters(scope, p, 'jobId');
      const taskExclusions = this.taskThreadExclusions(scope, p);
      return this.scopedTwoLegScan({
        columns,
        eventType,
        leg1Where:      `job_id = ${ job }`,
        leg2Disjoint:   `(job_id IS NULL OR job_id <> ${ job })`,
        taskThreadsSql: `
          SELECT DISTINCT thread_id AS tid
          FROM agent_job_tasks
          WHERE job_id = ${ job } AND thread_id IS NOT NULL ${ taskExclusions }`,
        remaining,
        keyset,
        extraWhere,
        limitParam,
      });
    }

    if (scope.agent) {
      const agent = p.add(scope.agent);
      const remaining = this.transcriptRemainingFilters(scope, p, 'agent');
      const taskExclusions = this.taskThreadExclusions(scope, p, 't');
      return this.scopedAgentScan({
        columns,
        eventType,
        agent,
        remaining,
        taskExclusions,
        keyset,
        extraWhere,
        limitParam,
      });
    }

    const remaining = this.transcriptRemainingFilters(scope, p);
    return `
      SELECT ${ columns }
      FROM agent_transcript_messages
      WHERE event_type = '${ eventType }' ${ remaining } ${ keyset } ${ extraWhere }
      ORDER BY COALESCE(event_at, ingested_at) DESC, id DESC
      LIMIT ${ limitParam }::int`;
  }

  /**
   * Two-leg index-aligned scan for `jobId` scope: Leg 1 reads rows
   * stamped with the scope key; Leg 2 walks distinct task threads from
   * `agent_job_tasks` for strictly disjoint legacy/untagged rows bounded by
   * Leg 1's oldest `(at, id)` when Leg 1 filled the chunk, so older task
   * threads stop at the first B-tree entry with zero heap fetches.
   */
  private scopedTwoLegScan(params: {
    columns:        string;
    eventType:      TranscriptScanOptions['eventType'];
    leg1Where:      string;
    leg2Disjoint:   string;
    taskThreadsSql: string;
    remaining:      string;
    keyset:         string;
    extraWhere:     string;
    limitParam:     string;
  }): string {
    const { columns, eventType, leg1Where, leg2Disjoint, taskThreadsSql, remaining, keyset, extraWhere, limitParam } = params;
    return `
      WITH leg1 AS MATERIALIZED (
        SELECT ${ columns }
        FROM agent_transcript_messages
        WHERE ${ leg1Where } AND event_type = '${ eventType }' ${ remaining } ${ keyset } ${ extraWhere }
        ORDER BY COALESCE(event_at, ingested_at) DESC, id DESC
        LIMIT ${ limitParam }::int
      ),
      floor AS MATERIALIZED (
        SELECT
          COALESCE(b.at, '-infinity'::timestamptz) AS min_at,
          COALESCE(b.id, '-9223372036854775808'::bigint) AS min_id
        FROM (SELECT (SELECT count(*) FROM leg1) >= ${ limitParam }::int AS full) s
        LEFT JOIN LATERAL (
          SELECT at, id FROM leg1 WHERE s.full ORDER BY at ASC, id ASC LIMIT 1
        ) b ON TRUE
      )
      SELECT *
      FROM (
        (SELECT * FROM leg1)
        UNION ALL
        (
          SELECT m.*
          FROM (
            ${ taskThreadsSql }
          ) jt
          CROSS JOIN floor
          CROSS JOIN LATERAL (
            SELECT ${ columns }
            FROM agent_transcript_messages
            WHERE thread_id = jt.tid AND event_type = '${ eventType }'
              AND ${ leg2Disjoint }
              AND (COALESCE(event_at, ingested_at), id) > (floor.min_at, floor.min_id)
              ${ remaining } ${ keyset } ${ extraWhere }
            ORDER BY COALESCE(event_at, ingested_at) DESC, id DESC
            LIMIT ${ limitParam }::int
          ) m
        )
      ) u
      ORDER BY u.at DESC, u.id DESC
      LIMIT ${ limitParam }::int`;
  }

  /**
   * Agent scan for stamped rows plus a legacy leg driven by the agent's task
   * threads. Each task thread gets an index-backed, keyset-bounded transcript
   * probe, so sparse or no-match agents never walk unrelated agents' global
   * event-time rows. The task membership scan is ordered by the partial
   * (agent_id, thread_id, job_id DESC) index; each per-thread probe is capped
   * at the chunk size before candidates are merged in global event order.
   */
  private scopedAgentScan(params: {
    columns:        string;
    eventType:      TranscriptScanOptions['eventType'];
    agent:          string;
    remaining:      string;
    taskExclusions: string;
    keyset:         string;
    extraWhere:     string;
    limitParam:     string;
  }): string {
    const { columns, eventType, agent, remaining, taskExclusions, keyset, extraWhere, limitParam } = params;
    return `
      WITH leg1 AS MATERIALIZED (
        SELECT ${ columns }
        FROM agent_transcript_messages
        WHERE agent_id = ${ agent } AND event_type = '${ eventType }' ${ remaining } ${ keyset } ${ extraWhere }
        ORDER BY COALESCE(event_at, ingested_at) DESC, id DESC
        LIMIT ${ limitParam }::int
      ),
      floor AS MATERIALIZED (
        SELECT
          COALESCE(b.at, '-infinity'::timestamptz) AS min_at,
          COALESCE(b.id, '-9223372036854775808'::bigint) AS min_id
        FROM (SELECT (SELECT count(*) FROM leg1) >= ${ limitParam }::int AS full) s
        LEFT JOIN LATERAL (
          SELECT at, id FROM leg1 WHERE s.full ORDER BY at ASC, id ASC LIMIT 1
        ) b ON TRUE
      )
      SELECT *
      FROM (
        (SELECT * FROM leg1)
        UNION ALL
        (
          SELECT legacy.*
          FROM (
            SELECT DISTINCT ON (t.thread_id) t.thread_id AS tid
            FROM agent_job_tasks t
            WHERE t.agent_id = ${ agent }
              AND t.thread_id IS NOT NULL ${ taskExclusions }
            ORDER BY t.thread_id, t.job_id DESC
          ) task_threads
          CROSS JOIN floor
          CROSS JOIN LATERAL (
            SELECT ${ columns }
            FROM agent_transcript_messages
            WHERE thread_id = task_threads.tid
              AND event_type = '${ eventType }'
              AND (agent_id IS NULL OR agent_id <> ${ agent })
              AND (COALESCE(event_at, ingested_at), id) > (floor.min_at, floor.min_id)
              ${ remaining } ${ keyset } ${ extraWhere }
            ORDER BY COALESCE(event_at, ingested_at) DESC, id DESC
            LIMIT ${ limitParam }::int
          ) legacy
        )
      ) u
      ORDER BY u.at DESC, u.id DESC
      LIMIT ${ limitParam }::int`;
  }

  /** Exclusion predicates applied to task mappings before legacy-thread membership is accepted. */
  private taskThreadExclusions(scope: ToolCallSearchScope, p: SqlParameterList, alias = ''): string {
    const parts: string[] = [];
    const prefix = alias ? `${ alias }.` : '';
    if (scope.excludeThreadIds?.length) parts.push(`NOT (${ prefix }thread_id = ANY(${ p.add([...scope.excludeThreadIds]) }::text[]))`);
    if (scope.excludeJobIds?.length) parts.push(`NOT (${ prefix }job_id = ANY(${ p.add([...scope.excludeJobIds]) }::text[]))`);
    return parts.map(part => `AND ${ part }`).join(' ');
  }

  /** Secondary scope predicates applied inside each transcript scan branch. */
  private transcriptRemainingFilters(
    scope: ToolCallSearchScope,
    p: SqlParameterList,
    primary?: 'threadIds' | 'jobId' | 'agent',
  ): string {
    const parts: string[] = [];
    if (scope.since) parts.push(`COALESCE(event_at, ingested_at) >= ${ p.add(scope.since.toISOString()) }::timestamptz`);
    if (scope.before) parts.push(`COALESCE(event_at, ingested_at) < ${ p.add(scope.before.toISOString()) }::timestamptz`);
    if (primary !== 'threadIds' && scope.threadIds?.length) {
      parts.push(`thread_id = ANY(${ p.add(this.idSet(scope.threadIds)) }::text[])`);
    }
    if (primary !== 'jobId' && scope.jobId) {
      const job = p.add(scope.jobId);
      parts.push(`(job_id = ${ job } OR thread_id IN (SELECT t.thread_id FROM agent_job_tasks t WHERE t.job_id = ${ job } AND t.thread_id IS NOT NULL))`);
    }
    if (primary !== 'agent' && scope.agent) {
      const agent = p.add(scope.agent);
      parts.push(`(agent_id = ${ agent } OR thread_id IN (SELECT t.thread_id FROM agent_job_tasks t WHERE t.agent_id = ${ agent } AND t.thread_id IS NOT NULL LIMIT 5000))`);
    }
    if (scope.excludeThreadIds?.length) parts.push(`NOT (thread_id = ANY(${ p.add([...scope.excludeThreadIds]) }::text[]))`);
    if (scope.excludeJobIds?.length) parts.push(`(job_id IS NULL OR NOT (job_id = ANY(${ p.add([...scope.excludeJobIds]) }::text[])))`);
    if (scope.tag) parts.push(`tags @> ARRAY[${ p.add(scope.tag) }]::text[]`);
    return parts.map(part => `AND ${ part }`).join(' ');
  }

  /** Text, tool-name and failed-only predicates on a projected call row. */
  private callFilters(scope: ToolCallSearchScope, p: SqlParameterList, alias: string): string {
    const parts: string[] = ['TRUE'];
    if (scope.terms.length) {
      const haystack = `concat_ws(' ', ${ alias }.tool_name, ${ alias }.args_full, ${ alias }.result_full)`;
      parts.push(scope.terms.map(term => this.termMatch(term, p, haystack)).join(' AND '));
    }
    if (scope.tool) parts.push(this.toolPredicate(scope.tool, p, alias));
    // A Claude cli call's outcome is in a later tool_result block of the same thread.
    if (scope.failedOnly) parts.push(`(${ this.failedPredicate(`${ alias }.outcome`) } OR (${ alias }.shape = 'claude_cli' AND ${ this.claudeErrorResult(alias) }))`);
    if (scope.tag) parts.push(`${ alias }.tags @> ARRAY[${ p.add(scope.tag) }]::text[]`);
    return parts.join(' AND ');
  }

  /**
   * Case-insensitive containment of one term. The term is also tried in its
   * JSON-escaped form, so a quote or backslash matches stored JSON text.
   */
  private termMatch(term: string, p: SqlParameterList, haystack: string): string {
    const plain = p.add(`%${ this.escapeLike(term) }%`);
    const escapedTerm = JSON.stringify(term).slice(1, -1);
    if (escapedTerm === term) return `(${ haystack } ILIKE ${ plain } ESCAPE '\\')`;
    const json = p.add(`%${ this.escapeLike(escapedTerm) }%`);
    return `(${ haystack } ILIKE ${ plain } ESCAPE '\\' OR ${ haystack } ILIKE ${ json } ESCAPE '\\')`;
  }

  /** An int[] of the (0-based) indexes of the terms the haystack contains. */
  private termMatches(terms: readonly string[], p: SqlParameterList, haystack: string): string {
    const cases = terms.map((term, index) => `CASE WHEN ${ this.termMatch(term, p, haystack) } THEN ${ index } END`);
    return `array_remove(ARRAY[${ cases.join(', ') }]::int[], NULL)`;
  }

  /**
   * Matches the logged tool name exactly, as a namespaced suffix
   * (`server/tool`, `mcp__server__tool`), as a prefix when the filter ends in
   * `/`, or a shell call executing `sulla <tool>` in command position.
   */
  private toolPredicate(tool: string, p: SqlParameterList, alias: string): string {
    const name = `lower(COALESCE(${ alias }.tool_name, ''))`;
    const lowered = tool.toLowerCase();
    const escaped = this.escapeLike(lowered);
    const exact = p.add(lowered);
    const suffix = p.add(`%/${ escaped }`);
    const mcpSuffix = p.add(`%\\_\\_${ this.escapeLike(lowered.replace(/\//g, '_')) }`);
    const shellTools = ToolCallSearchRepository.SHELL_TOOL_NAMES.map(item => `'${ item }'`).join(', ');
    const shellPattern = p.add(this.shellSullaPattern(lowered));
    const clauses = [`${ name } = ${ exact }`, `${ name } LIKE ${ suffix } ESCAPE '\\'`, `${ name } LIKE ${ mcpSuffix } ESCAPE '\\'`];
    if (lowered.endsWith('/')) clauses.push(`${ name } LIKE ${ p.add(`${ escaped }%`) } ESCAPE '\\'`);
    clauses.push(`(${ name } IN (${ shellTools }) AND ${ this.shellCommandText(alias) } ~* ${ shellPattern })`);
    return `(${ clauses.join(' OR ') })`;
  }

  /** Extracts the shell command string from structured or scalar/array tool args, falling back to raw args text. */
  private shellCommandText(alias: string): string {
    return this.extractShellCommandFromJsonb(`${ alias }.args_json`, `${ alias }.args_full`);
  }

  /**
   * Normalizes JSONB tool args (objects, stringified-JSON scalars, plain string
   * scalars, and top-level command arrays) using nested CASE short-circuiting so
   * non-JSON strings, nulls, primitives, and empty arrays never raise cast errors.
   */
  private extractShellCommandFromJsonb(expr: string, fallback: string): string {
    return `(
      SELECT COALESCE(
        CASE jsonb_typeof(norm.val)
          WHEN 'object' THEN COALESCE(
            norm.val->>'CommandLine',
            CASE jsonb_typeof(norm.val->'command')
              WHEN 'string' THEN norm.val->>'command'
              WHEN 'array' THEN (SELECT string_agg(elem, ' ') FROM jsonb_array_elements_text(norm.val->'command') AS elem)
            END,
            norm.val->>'cmd'
          )
          WHEN 'array' THEN (SELECT string_agg(elem, ' ') FROM jsonb_array_elements_text(norm.val) AS elem)
          WHEN 'string' THEN norm.val #>> '{}'
        END,
        CASE jsonb_typeof(${ expr })
          WHEN 'string' THEN ${ expr } #>> '{}'
          WHEN 'array' THEN (SELECT string_agg(elem, ' ') FROM jsonb_array_elements_text(${ expr }) AS elem)
        END,
        ${ fallback }
      )
      FROM (
        SELECT CASE jsonb_typeof(${ expr })
          WHEN 'object' THEN ${ expr }
          WHEN 'string' THEN CASE WHEN pg_input_is_valid(${ expr } #>> '{}', 'jsonb') THEN (${ expr } #>> '{}')::jsonb END
        END AS val
      ) norm
    )`;
  }

  /** Builds a POSIX regex matching `sulla <tool>` in command-invocation position with strict right boundary. */
  private shellSullaPattern(loweredTool: string): string {
    const escapedTool = this.escapeRegex(loweredTool);
    const toolMatch = loweredTool.endsWith('/') ? `${ escapedTool }[a-z0-9_.-]+(?:/[a-z0-9_.-]+)*` : escapedTool;
    return `${ ToolCallSearchRepository.SHELL_SULLA_PREFIX }(?:(?:/[A-Za-z0-9_.-]+)+/)?sulla[ \\t]+${ toolMatch }${ ToolCallSearchRepository.SHELL_TOOL_BOUNDARY }`;
  }

  /** The SQL form of ToolCallOutcomeClassifier's failure signals. */
  private failedPredicate(column: string): string {
    const quote = (value: string) => `'${ value.replace(/'/g, "''") }'`;
    const clauses = this.outcomes.signals.map((signal) => {
      const field = `(${ column }->>${ quote(signal.field) })`;
      switch (signal.kind) {
      case 'equals': return `${ field } = ${ quote(signal.value) }`;
      case 'present': {
        const ignored = (signal.ignore ?? []).map(value => ` AND ${ field } <> ${ quote(value) }`).join('');
        return `(NULLIF(${ field }, '') IS NOT NULL AND ${ field } <> 'false'${ ignored })`;
      }
      case 'oneOf': return `${ field } IN (${ signal.values.map(quote).join(', ') })`;
      case 'nonZeroNumber': return `(jsonb_typeof(${ column }->${ quote(signal.field) }) = 'number' AND ${ field }::numeric <> 0)`;
      default: return 'FALSE';
      }
    });
    return `(jsonb_typeof(${ column }) = 'object' AND (${ clauses.join(' OR ') }))`;
  }

  /** A jsonb value as display text: strings unwrapped, JSON null as SQL NULL, everything else as JSON text. */
  private textOf(expression: string): string {
    return `(CASE jsonb_typeof(${ expression }) WHEN 'string' THEN (${ expression }) #>> '{}' WHEN 'null' THEN NULL ELSE (${ expression })::text END)`;
  }

  private branchOf(row: RawCallRow): string {
    if (row.shape === 'claude_cli' || row.shape === 'codex_cli') return 'cli';
    if (row.shape === 'tool_call') return 'tc';
    return String(row.shape);
  }

  private toCallRow(row: RawCallRow): ToolCallRow {
    const storage = row.storage && typeof row.storage === 'object' && !Array.isArray(row.storage)
      ? row.storage as ToolCallRow['storage']
      : null;
    return {
      shape:          row.shape as ToolCallShape,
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
      tags:           row.tags ?? [],
    };
  }

  /** Every statement runs under a time limit: the configured one, or a shorter one the caller's budget allows. */
  private read<T>(text: string, params: unknown[], timeoutMs?: number): Promise<T[]> {
    const limit = Math.max(250, Math.min(timeoutMs ?? this.limits.statementTimeoutMs, this.limits.statementTimeoutMs));
    return this.database.withStatementTimeout(limit, () => this.database.query<T>(text, params));
  }

  private clamp(value: number, max: number): number {
    return Math.max(1, Math.min(Math.floor(Number(value) || 1), max));
  }

  private idSet(ids: readonly string[], cap = this.limits.maxThreads): string[] {
    return [...new Set(ids.filter(id => typeof id === 'string' && id.length > 0))].slice(0, cap);
  }

  private escapeLike(value: string): string {
    return value.replace(/[\\%_]/g, character => `\\${ character }`);
  }

  private escapeRegex(value: string): string {
    return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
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
