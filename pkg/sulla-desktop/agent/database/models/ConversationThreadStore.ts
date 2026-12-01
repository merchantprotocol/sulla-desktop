// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// ConversationThreadStore.ts — chat/graph transcripts in the unified
// conversations store (stage 2).
//
// A conversation is one conversation_history row (the header) plus one
// conversation_messages row per transcript message — every kind, including
// tool calls and results. Each row keeps the original UI message verbatim in
// `payload`, ordered by `position`, so a thread restores exactly as saved.
// The non-message part of the thread state (run state, queue, artifacts, …)
// lives in conversation_history.thread_state with thread.messages emptied.
//
// All logic takes an injected Queryable so tests can run it against a real
// pg client; the exported ConversationThreadStore wraps it in a transaction.

import type { AgentResultItem, SavedOutcomeReport } from '../../../shared/agentResults/AgentResultCard';
import { ChatPaneReferenceHydrator } from '../../../shared/chatPaneReference';
import { postgresClient } from '../PostgresClient';

export interface Queryable {
  query(text: string, params?: any[]): Promise<{ rows: any[]; rowCount?: number | null }>;
}

export interface ChatThreadState {
  thread: {
    id:            string;
    title?:        string;
    messages:      any[];
    [key: string]: any;
  };
  [key: string]: any;
}

export interface ConversationMessageRow {
  id:           string;
  position:     number;
  kind:         string;
  role:         string;
  content:      string;
  turn_id:      string | null;
  tool_name:    string | null;
  tool_call_id: string | null;
  tool_calls:   any[] | null;
  tool_result:  Record<string, any> | null;
  model:        string | null;
  status:       string | null;
  created_ms:   number | null;
  payload:      any;
}

const ASSISTANT_KINDS = new Set(['sulla', 'streaming', 'html', 'proactive', 'thinking']);

/** UI kind → conversation_messages.role. */
export function roleForKind(kind: string): string {
  if (kind === 'user') return 'user';
  if (ASSISTANT_KINDS.has(kind)) return 'assistant';
  if (kind === 'tool') return 'tool';
  return 'system';
}

/** Graph-format messages ({role, content, tool_calls, …}) have no `kind`. */
function kindForGraphRole(role: unknown): string {
  if (role === 'assistant') return 'sulla';
  if (role === 'tool') return 'tool';
  return typeof role === 'string' && role ? role : 'system';
}

function str(v: unknown): string | null {
  return typeof v === 'string' ? v : null;
}

function graphContentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map(part => (typeof part === 'string' ? part : (typeof part?.text === 'string' ? part.text : '')))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

/** Plain text for search / preview: text, else desc, else joined thoughts. */
function contentText(m: any): string {
  if (typeof m?.text === 'string') return m.text;
  if (typeof m?.desc === 'string') return m.desc;
  if (Array.isArray(m?.thoughts)) return m.thoughts.filter((t: unknown) => typeof t === 'string').join('\n');
  if (!m?.kind) return graphContentText(m?.content);
  return '';
}

/**
 * Pure mapper: thread state → conversation_messages rows. Row ids are
 * `${threadId}:${message.id}` (graph messages without an id use `i${index}`);
 * a repeated id within one save gets a `~${index}` suffix so no message is
 * silently dropped by the single-statement upsert.
 */
export function threadStateToRows(threadId: string, state: ChatThreadState | null | undefined): ConversationMessageRow[] {
  const messages = Array.isArray(state?.thread?.messages) ? state.thread.messages : [];
  const seen = new Set<string>();
  const rows: ConversationMessageRow[] = [];

  messages.forEach((m: any, index: number) => {
    if (!m || typeof m !== 'object') return;
    const isUi = typeof m.kind === 'string' && m.kind !== '';
    const kind = isUi ? m.kind : kindForGraphRole(m.role);
    const suffix = (m.id !== undefined && m.id !== null && m.id !== '') ? String(m.id) : `i${ index }`;
    let id = `${ threadId }:${ suffix }`;
    if (seen.has(id)) id = `${ id }~${ index }`;
    seen.add(id);

    let toolName: string | null = null;
    let toolCallId: string | null = null;
    let toolCalls: any[] | null = null;
    let toolResult: Record<string, any> | null = null;

    if (isUi && kind === 'tool') {
      toolName = str(m.tool);
      toolCallId = suffix;
      toolCalls = [{ id: suffix, name: m.tool ?? null, arguments: m.input ?? null }];
      toolResult = { status: m.status ?? null, output: m.output ?? null, error: m.error ?? null, meta: m.meta ?? null };
    } else if (!isUi) {
      toolName = str(m.name);
      toolCallId = str(m.tool_call_id);
      toolCalls = Array.isArray(m.tool_calls) ? m.tool_calls : null;
    }

    rows.push({
      id,
      position:     index,
      kind,
      role:         isUi ? roleForKind(kind) : (['user', 'assistant', 'tool', 'system'].includes(m.role) ? m.role : 'system'),
      content:      contentText(m),
      turn_id:      str(m.turnId),
      tool_name:    toolName,
      tool_call_id: toolCallId,
      tool_calls:   toolCalls,
      tool_result:  toolResult,
      model:        str(m.model),
      status:       str(m.status),
      created_ms:   typeof m.createdAt === 'number' && Number.isFinite(m.createdAt) ? m.createdAt : null,
      payload:      m,
    });
  });

  return rows;
}

/** The state with thread.messages emptied — everything else kept. */
export function stripMessages(state: ChatThreadState): ChatThreadState {
  // partialHistory describes one renderer's write (a tail-only browser-cache view); the DB copy is complete.
  const { partialHistory: _partialHistory, ...rest } = state ?? {} as ChatThreadState;
  return { ...rest, thread: { ...(state?.thread ?? {} as any), messages: [] } } as ChatThreadState;
}

/** A renderer snapshot made from a tail-only browser cache: it does not know the full history. */
function isPartialSnapshot(state: ChatThreadState | null | undefined): boolean {
  return state?.partialHistory === true;
}

const RESOLVE_SQL = `
  SELECT id FROM conversation_history
  WHERE id = $1 OR thread_id = $1
  ORDER BY (type = 'chat') DESC,
           (source IS DISTINCT FROM 'thread-placeholder') DESC,
           last_active_at DESC NULLS LAST
  LIMIT 1
`;

const threadStateSaveTails = new Map<string, Promise<string>>();

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${ value.map(canonicalJson).join(',') }]`;
  const record = value as Record<string, unknown>;
  return `{${ Object.keys(record).sort().filter(key => record[key] !== undefined)
    .map(key => `${ JSON.stringify(key) }:${ canonicalJson(record[key]) }`).join(',') }}`;
}

/**
 * A lost COMMIT reply is resolved by an exact readback receipt. We never replay
 * the snapshot write after transaction execution has begun.
 */
async function readSavedSnapshotReceipt(threadId: string, snapshot: ChatThreadState): Promise<string | null> {
  // A partial view never equals the full canonical thread; it cannot prove its commit status.
  if (isPartialSnapshot(snapshot)) return null;
  return postgresClient.transaction(async(client) => {
    // Exact stored bytes (no chip re-validation): the receipt must prove what was written.
    const stored = await readThreadStateWith(client, threadId, null);
    if (!stored || canonicalJson(stored) !== canonicalJson(snapshot)) return null;
    return await resolveHeaderId(client, threadId);
  });
}

async function saveSnapshotWithReceipt(threadId: string, snapshot: ChatThreadState): Promise<string> {
  try {
    return await postgresClient.transaction(client => saveThreadStateWith(client, threadId, snapshot));
  } catch (error) {
    if (!postgresClient.unavailableClassifier.isUnavailable(error)) throw error;
    try {
      const receipt = await readSavedSnapshotReceipt(threadId, snapshot);
      if (receipt) return receipt;
    } catch {
      // Preserve the write error. A failed readback cannot prove commit status.
    }
    throw error;
  }
}

/** Serialise writers of one thread id (save / adopt) inside a transaction. */
async function lockThread(db: Queryable, key: string): Promise<void> {
  await db.query(`SELECT pg_advisory_xact_lock(hashtext('conv-thread:' || $1))`, [key]);
}

export async function resolveHeaderId(db: Queryable, idOrThreadId: string): Promise<string | null> {
  const r = await db.query(RESOLVE_SQL, [idOrThreadId]);
  return r.rows[0]?.id ?? null;
}

async function resolveOrCreateHeader(db: Queryable, threadId: string, title: string | null): Promise<string> {
  const existing = await resolveHeaderId(db, threadId);
  if (existing) return existing;
  await db.query(`
    INSERT INTO conversation_history (id, thread_id, type, title, status, hidden, source, message_count, created_at, last_active_at)
    VALUES ($1, $1, 'chat', $2, 'active', TRUE, 'thread-placeholder', 0, now(), now())
    ON CONFLICT (id) DO NOTHING
  `, [threadId, title]);
  return (await resolveHeaderId(db, threadId)) ?? threadId;
}

/** Recompute message_count / preview / last_active_at for one header. */
export async function refreshHeader(db: Queryable, headerId: string): Promise<void> {
  await db.query(`
    UPDATE conversation_history h
    SET message_count = s.n,
        last_message_preview = COALESCE(s.preview, h.last_message_preview),
        last_active_at = GREATEST(h.last_active_at, s.last_at)
    FROM (
      SELECT
        (SELECT COUNT(*)::int FROM conversation_messages WHERE conversation_id = $1 AND deleted_at IS NULL) AS n,
        (SELECT LEFT(content, 200) FROM conversation_messages
          WHERE conversation_id = $1 AND deleted_at IS NULL AND role IN ('user', 'assistant')
            AND content IS NOT NULL AND content <> ''
          ORDER BY position DESC NULLS LAST, seq DESC LIMIT 1) AS preview,
        (SELECT MAX(created_at) FROM conversation_messages WHERE conversation_id = $1 AND deleted_at IS NULL) AS last_at
    ) s
    WHERE h.id = $1
  `, [headerId]);
}

const DECISION_ANSWER_PREFIX = 'decision-answer:';

export interface DecisionAnswerTranscriptEntry {
  decisionId: string;
  kind: 'user' | 'notice';
  text: string;
  createdAt: number;
}

export type DecisionAnswerTranscriptAppend = 'appended' | 'existing' | 'unavailable';

/**
 * Append to the exact persisted chat using the caller's open transaction.
 * Settlement lock order: existing inbox row, decision row, then transcript
 * (thread advisory lock -> header row -> messages). Keep inbox/decision
 * locking consistent with receipt and recovery paths. Wake only after commit.
 * An unavailable result is not a delivery receipt and must not enqueue a wake.
 */
export async function appendDecisionAnswerWith(
  db: Queryable,
  threadId: string,
  entry: DecisionAnswerTranscriptEntry,
): Promise<DecisionAnswerTranscriptAppend> {
  if (!threadId || !entry.decisionId || !Number.isSafeInteger(entry.createdAt) ||
      (entry.kind !== 'user' && entry.kind !== 'notice') || typeof entry.text !== 'string') {
    throw new Error('Invalid decision answer transcript entry');
  }
  await lockThread(db, threadId);
  const header = (await db.query(`
    SELECT h.id, h.thread_state IS NOT NULL AS saved, h.deleted_at, h.status
    FROM conversation_history h
    WHERE h.type = 'chat' AND (
      h.thread_state->'thread'->>'backendThreadId' = $1 OR h.thread_id = $1
      OR (h.id = $1 AND h.thread_id IS NULL
        AND COALESCE(NULLIF(h.thread_state->'thread'->>'backendThreadId', ''), $1) = $1)
    )
    ORDER BY (h.source IS DISTINCT FROM 'thread-placeholder') DESC,
             h.last_active_at DESC NULLS LAST, h.id DESC
    LIMIT 1 FOR UPDATE
  `, [threadId])).rows[0];
  if (!header || header.deleted_at || header.status === 'deleted' || header.status === 'closed') return 'unavailable';

  // The header may not have received the initial renderer snapshot yet, but a
  // linked placeholder may already hold it. A bare header without durable
  // state/history is indistinguishable from a cleared thread: fail closed.
  const placeholder = header.id === threadId ? null : await lockPlaceholder(db, threadId);
  const ids = placeholder ? [header.id, threadId] : [header.id];
  if (!header.saved && !placeholder?.saved && !(await db.query(`
    SELECT 1 FROM conversation_messages
    WHERE conversation_id = ANY($1::text[]) AND payload IS NOT NULL AND deleted_at IS NULL
    LIMIT 1
  `, [ids])).rows.length) return 'unavailable';

  const payload = { id: `${DECISION_ANSWER_PREFIX}${entry.decisionId}`, kind: entry.kind, text: entry.text, createdAt: entry.createdAt };
  const id = `${threadId}:${payload.id}`;
  // An alias may resolve to the same header; match the UI identity too.
  const matches = (await db.query(`
    SELECT conversation_id, payload, deleted_at FROM conversation_messages
    WHERE id = $1 OR (conversation_id = ANY($2::text[]) AND payload->>'id' = $3)
  `, [id, ids, payload.id])).rows;
  const existing = matches[0];
  if (existing && (matches.length !== 1 || !ids.includes(existing.conversation_id) ||
      existing.payload?.id !== payload.id || existing.payload.kind !== entry.kind || existing.payload.text !== entry.text)) {
    throw new Error('Conflicting decision answer transcript entry');
  }
  if (existing?.deleted_at) return 'unavailable';

  if (placeholder) await adoptThreadMessagesWith(db, header.id, threadId);
  // A retry does not rewrite the original event timestamp or position.
  if (existing) return 'existing';

  const inserted = await db.query(`
    INSERT INTO conversation_messages (id, conversation_id, kind, role, content, position, payload, created_at, updated_at)
    SELECT $1, $2, $3, $4, $5, COALESCE(MAX(position), -1) + 1, $6::jsonb,
           to_timestamp($7::double precision / 1000.0), now()
    FROM conversation_messages
    WHERE conversation_id = $2
    ON CONFLICT (id) DO NOTHING
    RETURNING id
  `, [id, header.id, entry.kind, roleForKind(entry.kind), entry.text, JSON.stringify(payload), entry.createdAt]);
  if (!inserted.rows.length) throw new Error('Conflicting decision answer transcript entry');

  await refreshHeader(db, header.id);
  return 'appended';
}

export async function saveThreadStateWith(db: Queryable, threadId: string, state: ChatThreadState): Promise<string> {
  if (!threadId) throw new Error('saveThreadState: threadId is required');
  await lockThread(db, threadId);
  const remote = state?.thread?.remote;
  const title = typeof state?.thread?.title === 'string' ? state.thread.title : null;
  const headerId = await resolveOrCreateHeader(db, threadId, title);
  // A tab row linked after the placeholder was written: fold the placeholder in.
  if (headerId !== threadId) await adoptThreadMessagesWith(db, headerId, threadId);
  // Renderer saves may use the tab id while decision delivery uses the backend
  // thread id. Serialize on the resolved row too, before reading positions.
  await db.query('SELECT id FROM conversation_history WHERE id = $1 FOR UPDATE', [headerId]);
  const hasDecisionEntry = (row: ConversationMessageRow) =>
    typeof row.payload?.id === 'string' && row.payload.id.startsWith(DECISION_ANSWER_PREFIX);
  const snapshotRows = threadStateToRows(threadId, state);
  // The settlement transaction exclusively owns these immutable events.
  const rows = snapshotRows.filter(row => !hasDecisionEntry(row) && (!remote || row.kind !== 'streaming'));
  if (remote && Array.isArray(remote.removedFromCache)) {
    const removals = (remote.removedFromCache as unknown[]).flatMap(id =>
      typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id) ? [`${threadId}:${id}`] : []);
    const retained = new Set(snapshotRows.filter(row => hasDecisionEntry(row) || row.kind !== 'streaming').map(row => row.id));
    const ids = removals.filter(id => !retained.has(id));
    if (ids.length) await db.query(
      'UPDATE conversation_messages SET deleted_at = now(), updated_at = now() WHERE conversation_id = $1 AND payload IS NOT NULL AND id = ANY($2::text[])',
      [headerId, ids],
    );
  }
  // The renderer intentionally saves only a bounded window. Preserve the
  // durable transcript: existing rows keep their sequence position and new
  // ids are appended after the current tail instead of replacing old rows.
  if (rows.length > 0) {
    const stored = await db.query(`
      SELECT id, position FROM conversation_messages
      WHERE conversation_id = $1 AND payload IS NOT NULL
    `, [headerId]);
    const positions = new Map<string, number>(stored.rows.map(row => [String(row.id), Number(row.position)]));
    let nextPosition = stored.rows.reduce((max, row) => Math.max(max, Number(row.position) || 0), -1) + 1;
    for (const row of rows) {
      const existingPosition = positions.get(row.id);
      row.position = existingPosition === undefined ? nextPosition++ : existingPosition;
    }
  }

  if (isPartialSnapshot(state)) {
    // A tail-only view: never delete, renumber or overwrite canonical rows it did not load.
    // Only messages new to the store are appended once, after the current last position
    // (the advisory thread lock above serialises concurrent writers).
    if (rows.length > 0) {
      await db.query(`
        INSERT INTO conversation_messages (
          id, conversation_id, role, content, tool_calls, tool_call_id, tool_name, tool_result,
          model, status, kind, turn_id, position, payload, created_at, updated_at
        )
        SELECT r.id, $2, r.role, r.content, r.tool_calls, r.tool_call_id, r.tool_name, r.tool_result,
               r.model, r.status, r.kind, r.turn_id,
               (SELECT COALESCE(MAX(m.position), -1) FROM conversation_messages m WHERE m.conversation_id = $2)
                 + ROW_NUMBER() OVER (ORDER BY r.position),
               r.payload,
               CASE WHEN r.created_ms IS NOT NULL THEN to_timestamp(r.created_ms / 1000.0) ELSE now() END,
               now()
        FROM jsonb_to_recordset($1::jsonb) AS r(
          id text, role text, content text, tool_calls jsonb, tool_call_id text, tool_name text,
          tool_result jsonb, model text, status text, kind text, turn_id text, position integer,
          payload jsonb, created_ms double precision
        )
        WHERE NOT EXISTS (SELECT 1 FROM conversation_messages m WHERE m.id = r.id)
        ON CONFLICT (id) DO NOTHING
      `, [JSON.stringify(rows), headerId]);
    }
  } else if (rows.length > 0) {
    await db.query(`
      INSERT INTO conversation_messages (
        id, conversation_id, role, content, tool_calls, tool_call_id, tool_name, tool_result,
        model, status, kind, turn_id, position, payload, created_at, updated_at
      )
      SELECT r.id, $2, r.role, r.content, r.tool_calls, r.tool_call_id, r.tool_name, r.tool_result,
             r.model, r.status, r.kind, r.turn_id, r.position, r.payload,
             CASE WHEN r.created_ms IS NOT NULL THEN to_timestamp(r.created_ms / 1000.0) ELSE now() END,
             now()
      FROM jsonb_to_recordset($1::jsonb) AS r(
        id text, role text, content text, tool_calls jsonb, tool_call_id text, tool_name text,
        tool_result jsonb, model text, status text, kind text, turn_id text, position integer,
        payload jsonb, created_ms double precision
      )
      ON CONFLICT (id) DO UPDATE SET
        conversation_id = EXCLUDED.conversation_id,
        role            = EXCLUDED.role,
        content         = EXCLUDED.content,
        tool_calls      = EXCLUDED.tool_calls,
        tool_call_id    = EXCLUDED.tool_call_id,
        tool_name       = EXCLUDED.tool_name,
        tool_result     = EXCLUDED.tool_result,
        model           = EXCLUDED.model,
        status          = EXCLUDED.status,
        kind            = EXCLUDED.kind,
        turn_id         = EXCLUDED.turn_id,
        position        = EXCLUDED.position,
        created_at      = CASE WHEN $3 THEN EXCLUDED.created_at ELSE conversation_messages.created_at END,
        payload         = EXCLUDED.payload,
        deleted_at      = NULL,
        updated_at      = now()
      WHERE conversation_messages.payload IS DISTINCT FROM EXCLUDED.payload
         OR conversation_messages.position IS DISTINCT FROM EXCLUDED.position
         OR conversation_messages.conversation_id IS DISTINCT FROM EXCLUDED.conversation_id
         OR conversation_messages.deleted_at IS NOT NULL
    `, [JSON.stringify(rows), headerId, Boolean(remote)]);
  }

  // Missing ids are not deletions: a bounded renderer save omits older
  // history by design. Explicit thread deletion uses deleteThreadStateWith.

  // Reconciliation instructions are one-shot, not stored as replayable state.
  const stored = stripMessages(state);
  if (remote) {
    const { removedFromCache: _removed, ...binding } = remote;
    stored.thread = { ...stored.thread, remote: binding };
  }

  // Title only fills a placeholder header; a real tab row's title/status/pinned/hidden are never touched.
  await db.query(`
    UPDATE conversation_history
    SET thread_state = $2::jsonb,
        title = CASE WHEN source = 'thread-placeholder' THEN COALESCE($3, title) ELSE title END
    WHERE id = $1
  `, [headerId, JSON.stringify(stored), title]);
  await refreshHeader(db, headerId);
  return headerId;
}

/** Stored "Showing in pane" chips are re-validated on every load (older builds saved full URLs). */
export async function loadThreadStateWith(
  db: Queryable,
  idOrThreadId: string,
  chips: ChatPaneReferenceHydrator = new ChatPaneReferenceHydrator(),
): Promise<ChatThreadState | null> {
  return readThreadStateWith(db, idOrThreadId, chips);
}

/** `chips: null` reads the stored payloads exactly (commit receipts only; never for display). */
async function readThreadStateWith(db: Queryable, idOrThreadId: string, chips: ChatPaneReferenceHydrator | null): Promise<ChatThreadState | null> {
  if (!idOrThreadId) return null;
  const headerId = await resolveHeaderId(db, idOrThreadId);
  if (!headerId) return null;
  const r = await db.query(`
    SELECT h.id, h.thread_id, h.title, h.thread_state,
           COALESCE((
             SELECT jsonb_agg(m.payload ORDER BY
               CASE WHEN h.thread_state->'thread'->'remote'->>'threadId' IS NOT NULL THEN m.created_at END,
               CASE WHEN h.thread_state->'thread'->'remote'->>'threadId' IS NOT NULL THEN m.id END,
               m.position, m.seq)
             FROM conversation_messages m
             WHERE m.conversation_id = h.id AND m.deleted_at IS NULL AND m.payload IS NOT NULL
           ), '[]'::jsonb) AS messages
    FROM conversation_history h
    WHERE h.id = $1
  `, [headerId]);
  const row = r.rows[0];
  if (!row) return null;
  const stored: any[] = Array.isArray(row.messages) ? row.messages : [];
  const messages: any[] = chips ? chips.messages(stored) : stored;
  const base = row.thread_state && typeof row.thread_state === 'object' ? row.thread_state : null;
  if (!base && messages.length === 0) return null;
  const { partialHistory: _partialHistory, ...state }: ChatThreadState = base ?? { thread: { id: row.thread_id || row.id, title: row.title ?? '', messages: [] } };
  return { ...state, thread: { ...(state.thread ?? {} as any), messages } } as ChatThreadState;
}

/** Reads report cards only when the requested header is persisted as this thread's conversation. */
export async function loadReportMessagesForThreadWith(db: Queryable, threadId: string, conversationId: string): Promise<SavedOutcomeReport[]> {
  const result = await db.query(`
    WITH requested_header AS (
      SELECT h.id
      FROM conversation_history h
      WHERE (h.id = $2 OR h.thread_id = $2)
        AND (h.id = $1 OR h.thread_id = $1
          OR h.thread_state->'thread'->>'id' = $1
          OR h.thread_state->'thread'->>'backendThreadId' = $1)
        AND h.type = 'chat'
      ORDER BY (h.id = $2) DESC, (h.source IS DISTINCT FROM 'thread-placeholder') DESC,
               h.last_active_at DESC NULLS LAST
      LIMIT 1
    )
    SELECT m.payload->>'id' AS message_id, m.payload#>'{result,items}' AS items
    FROM conversation_messages m
    JOIN requested_header h ON h.id = m.conversation_id
    WHERE m.kind = 'proactive' AND m.deleted_at IS NULL
      AND jsonb_typeof(m.payload#>'{result,items}') = 'array'
    ORDER BY m.position, m.seq
  `, [threadId, conversationId]);
  return result.rows.flatMap(row => (row.items as AgentResultItem[])
    .filter(item => item && typeof item.jobId === 'string' && Number.isInteger(item.taskIndex) && typeof item.report === 'string')
    .map(item => ({ item, messageId: row.message_id || undefined })));
}

export async function loadMessagesBeforeWith(
  db: Queryable,
  idOrThreadId: string,
  beforeMessageId: string,
  limit = 50,
  chips: ChatPaneReferenceHydrator = new ChatPaneReferenceHydrator(),
): Promise<any[]> {
  const headerId = await resolveHeaderId(db, idOrThreadId);
  if (!headerId || !beforeMessageId) return [];
  const safeLimit = Math.max(1, Math.min(200, Math.floor(limit) || 50));
  const anchor = await db.query(`
    SELECT position FROM conversation_messages
    WHERE conversation_id = $1 AND deleted_at IS NULL
      AND (id = $2 OR payload->>'id' = $3)
    ORDER BY (id = $2) DESC, position, seq LIMIT 1
  `, [headerId, `${idOrThreadId}:${beforeMessageId}`, beforeMessageId.startsWith(DECISION_ANSWER_PREFIX) ? beforeMessageId : null]);
  if (!anchor.rows[0]) return [];
  const result = await db.query(`SELECT payload FROM conversation_messages WHERE conversation_id = $1 AND position < $2 AND deleted_at IS NULL AND payload IS NOT NULL ORDER BY position DESC, seq DESC LIMIT $3`, [headerId, anchor.rows[0].position, safeLimit]);
  return chips.messages(result.rows.reverse().map(row => row.payload));
}

async function lockResolvedHeader(db: Queryable, idOrThreadId: string): Promise<string | null> {
  // The first lookup may race with a placeholder being moved to the tab.
  for (let attempt = 0; attempt < 2; attempt++) {
    const headerId = await resolveHeaderId(db, idOrThreadId);
    if (!headerId) return null;
    const locked = await db.query('SELECT id FROM conversation_history WHERE id = $1 LIMIT 1 FOR UPDATE', [headerId]);
    if (locked.rows.length) return headerId;
  }
  return null;
}

export async function deleteThreadStateWith(db: Queryable, idOrThreadId: string): Promise<void> {
  const headerId = await lockResolvedHeader(db, idOrThreadId);
  if (!headerId) return;
  await db.query(`
    UPDATE conversation_messages SET deleted_at = now(), updated_at = now()
    WHERE conversation_id = $1 AND payload IS NOT NULL AND deleted_at IS NULL
  `, [headerId]);
  await db.query(`UPDATE conversation_history SET thread_state = NULL WHERE id = $1`, [headerId]);
  await refreshHeader(db, headerId);
}

export async function deleteMessagesWith(db: Queryable, threadId: string, messageIds: string[]): Promise<void> {
  if (!threadId || !messageIds.length) return;
  const headerId = await lockResolvedHeader(db, threadId);
  if (!headerId) return;
  const rowIds = messageIds.map(id => `${threadId}:${id}`);
  await db.query(`UPDATE conversation_messages SET deleted_at = now(), updated_at = now() WHERE conversation_id = $1 AND id = ANY($2::text[]) AND deleted_at IS NULL`, [headerId, rowIds]);
  await refreshHeader(db, headerId);
}

export async function getMessageCountWith(db: Queryable, idOrThreadId: string): Promise<number> {
  const headerId = await resolveHeaderId(db, idOrThreadId);
  if (!headerId) return 0;
  const r = await db.query(`
    SELECT COUNT(*)::int AS n FROM conversation_messages WHERE conversation_id = $1 AND deleted_at IS NULL
  `, [headerId]);
  return r.rows[0]?.n ?? 0;
}

/**
 * The exact agent the user selected on the chat(s) linked to a backend thread, read from the
 * renderer's saved thread state. Null when no chat is linked or the one selection is the default.
 * Throws when linked chats disagree (including exact agent vs default): a known ambiguity must
 * not pick a persona or provider, so the caller leaves the work undelivered.
 */
export async function findSelectedAgentWith(db: Queryable, backendThreadId: string): Promise<string | null> {
  if (!backendThreadId) return null;
  const r = await db.query(`
    SELECT DISTINCT NULLIF(BTRIM(thread_state->'thread'->>'agentId'), '') AS agent_id
    FROM conversation_history
    WHERE type = 'chat' AND deleted_at IS NULL AND thread_state IS NOT NULL
      AND (thread_id = $1 OR thread_state->'thread'->>'backendThreadId' = $1)
  `, [backendThreadId]);
  if (r.rows.length > 1) throw new Error(`Agent selection is ambiguous for thread ${ backendThreadId }: linked chats selected different agents`);
  return r.rows[0]?.agent_id ?? null;
}

async function lockPlaceholder(db: Queryable, threadId: string): Promise<{ saved: boolean } | null> {
  const r = await db.query(`
    SELECT thread_state IS NOT NULL AS saved FROM conversation_history
    WHERE id = $1 AND thread_id = $1 AND source = 'thread-placeholder' AND hidden AND deleted_at IS NULL
      AND status NOT IN ('deleted', 'closed')
    FOR UPDATE
  `, [threadId]);
  return r.rows[0] ?? null;
}

/**
 * Move a thread's transcript from its hidden placeholder header (id =
 * threadId) onto the real tab row once linkThreads has connected them.
 * Idempotent: no placeholder, no tab row, or tabId === threadId → no-op.
 */
export async function adoptThreadMessagesWith(db: Queryable, tabId: string, threadId: string): Promise<boolean> {
  if (!tabId || !threadId || tabId === threadId) return false;
  await lockThread(db, threadId);
  const tab = await db.query(`
    SELECT id FROM conversation_history
    WHERE id = $1 AND deleted_at IS NULL AND status NOT IN ('deleted', 'closed') FOR UPDATE
  `, [tabId]);
  if (!tab.rows.length || !await lockPlaceholder(db, threadId)) return false;

  await db.query(`UPDATE conversation_messages SET conversation_id = $1, updated_at = now() WHERE conversation_id = $2`, [tabId, threadId]);
  await db.query(`
    UPDATE conversation_history t
    SET thread_state = COALESCE(t.thread_state, p.thread_state)
    FROM conversation_history p
    WHERE t.id = $1 AND p.id = $2
  `, [tabId, threadId]);
  await db.query(`DELETE FROM conversation_history WHERE id = $1 AND source = 'thread-placeholder'`, [threadId]);
  await refreshHeader(db, tabId);
  return true;
}

export class ConversationThreadStore {
  static saveThreadState(threadId: string, state: ChatThreadState): Promise<string> {
    const serialized = JSON.stringify(state);
    if (serialized === undefined) return Promise.reject(new Error('saveThreadState: state is not serializable'));
    // Capture an immutable copy before waiting behind another save. Per-thread
    // FIFO ordering prevents a slow older acquisition/reply from replacing a
    // newer transcript snapshot in this Desktop process.
    const snapshot = JSON.parse(serialized) as ChatThreadState;
    const previous = threadStateSaveTails.get(threadId) ?? Promise.resolve('');
    const next = previous.catch(() => '').then(() => saveSnapshotWithReceipt(threadId, snapshot));
    threadStateSaveTails.set(threadId, next);
    return next.finally(() => {
      if (threadStateSaveTails.get(threadId) === next) threadStateSaveTails.delete(threadId);
    });
  }

  static loadThreadState(idOrThreadId: string): Promise<ChatThreadState | null> {
    return postgresClient.transaction(client => loadThreadStateWith(client, idOrThreadId));
  }

  static loadReportMessagesForThread(threadId: string, conversationId: string): Promise<SavedOutcomeReport[]> {
    return postgresClient.transaction(client => loadReportMessagesForThreadWith(client, threadId, conversationId));
  }

  static loadMessagesBefore(idOrThreadId: string, beforeMessageId: string, limit = 50): Promise<any[]> {
    return postgresClient.transaction(client => loadMessagesBeforeWith(client, idOrThreadId, beforeMessageId, limit));
  }

  static deleteThreadState(idOrThreadId: string): Promise<void> {
    return postgresClient.transaction(client => deleteThreadStateWith(client, idOrThreadId));
  }

  static deleteMessages(threadId: string, messageIds: string[]): Promise<void> {
    return postgresClient.transaction(client => deleteMessagesWith(client, threadId, messageIds));
  }

  static getMessageCount(idOrThreadId: string): Promise<number> {
    return postgresClient.transaction(client => getMessageCountWith(client, idOrThreadId));
  }

  static adoptThreadMessages(tabId: string, threadId: string): Promise<boolean> {
    return postgresClient.transaction(client => adoptThreadMessagesWith(client, tabId, threadId));
  }

  static async findSelectedAgent(backendThreadId: string, afterPendingChatSave?: string): Promise<string | null> {
    // The picker saves the renderer chat first. If that snapshot is still in flight, wait for
    // its receipt, then verify the selected persona against the exact backend thread as usual.
    if (afterPendingChatSave) await threadStateSaveTails.get(afterPendingChatSave);
    return postgresClient.transaction(client => findSelectedAgentWith(client, backendThreadId));
  }
}
