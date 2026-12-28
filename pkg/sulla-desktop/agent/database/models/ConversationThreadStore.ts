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
import { MessageTimestampPolicy } from '../../../shared/MessageTimestampPolicy';
import { MemoryWaitNoticeStatus } from '../../../shared/agentReadinessStatus';
import { postgresClient } from '../PostgresClient';
import { ConversationMessageTimestampGuard } from './ConversationMessageTimestampGuard';
import { StoredThreadSettings } from './StoredThreadSettings';
import { ConversationThreadWriteQueue } from './ConversationThreadWriteQueue';
import { ConversationThreadSnapshotCoalescer } from './ConversationThreadSnapshotCoalescer';
import type { ProducerIdentity } from '../../types/ProducerIdentity';
import { HeartbeatLineage } from '../../services/HeartbeatLineage';

// Keep aligned with MessageWindow.MAX_PAYLOAD_UNITS; the DB bounds bytes before sending a first page.
const MESSAGE_PAGE_MAX_PAYLOAD_UNITS = 2_000_000;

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

export interface ChatThreadStatePage {
  state: ChatThreadState | null;
  hasMore: boolean;
  /** Opaque ordering cursor over (position, seq) or (created_at, id). */
  cursor: string | null;
  approxBytes: number;
}

/** A renderer write carries only changed messages beside the thread metadata. */
export interface ChatThreadDelta {
  state: ChatThreadState;
  messages: readonly any[];
  /** Explicitly deleted renderer message ids; omitted ids are never deletions. */
  removedMessageIds?: readonly string[];
  /** Approximate IPC payload bytes for redacted diagnostics only; never persisted. */
  approxBytes?: number;
}

interface MessagePageCursorValue {
  version: 1;
  kind: 'local' | 'remote';
  position?: number | null;
  seq?: string;
  createdAt?: string;
  id?: string;
}

/** Serializes the keyset, not a message id, so producer-collapsed rows remain pageable. */
export class ConversationMessagePageCursor {
  static normalizePosition(value: unknown): number | null {
    if (value === null || value === undefined) return null;
    const numeric = Number(value);
    return Number.isInteger(numeric) ? numeric : null;
  }

  static encode(value: MessagePageCursorValue): string {
    return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
  }

  static decode(value: unknown): MessagePageCursorValue | null {
    if (typeof value !== 'string' || value.length > 512) return null;
    try {
      const decoded = JSON.parse(Buffer.from(value, 'base64url').toString('utf8')) as Partial<MessagePageCursorValue>;
      if (decoded.version !== 1 || (decoded.kind !== 'local' && decoded.kind !== 'remote')) return null;
      if (
        decoded.kind === 'local'
        && (decoded.position === null || Number.isInteger(decoded.position))
        && typeof decoded.seq === 'string'
        && /^\d+$/.test(decoded.seq)
      ) {
        return decoded as MessagePageCursorValue;
      }
      if (decoded.kind === 'remote' && typeof decoded.createdAt === 'string' && Number.isFinite(Date.parse(decoded.createdAt)) && typeof decoded.id === 'string') {
        return decoded as MessagePageCursorValue;
      }
      return null;
    } catch { return null; }
  }
}

/** Optional renderer identity fields; kept local so storage does not depend on the renderer Message type. */
interface ProducerAwareThreadMessage {
  producer?: ProducerIdentity;
  metadata?: { inputProducerId?: unknown; [key: string]: unknown };
  disposition?: string;
  replyDisposition?: string;
  superseded?: boolean;
  supersededBy?: ProducerIdentity;
}

export interface ConversationMessageRow {
  id:           string;
  producer_id:  string | null;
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
  meta:         Record<string, unknown>;
  created_ms:   number | null;
  payload:      any;
}

export interface ProducerAttributedConversationRow {
  id:             string;
  conversation_id: string;
  meta:            Record<string, unknown>;
  payload:         any;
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

/** Converts stored DB timestamp columns (Date, ISO string, or rounded epoch ms) into a valid positive epoch ms fallback. */
class ConversationMessageRowTimestampParser {
  constructor(private readonly timestamps: MessageTimestampPolicy = new MessageTimestampPolicy()) {}

  toEpochMs(value: unknown): number | undefined {
    if (value === null || value === undefined) return undefined;
    if (typeof value === 'number') {
      const rounded = Math.round(value);
      return this.timestamps.isValidTimestamp(rounded) ? rounded : undefined;
    }
    if (typeof value === 'bigint') {
      const numeric = Number(value);
      return this.timestamps.isValidTimestamp(numeric) ? numeric : undefined;
    }
    if (value instanceof Date) {
      const ms = value.getTime();
      return this.timestamps.isValidTimestamp(ms) ? ms : undefined;
    }
    if (typeof value === 'string') {
      const numeric = Number(value);
      if (Number.isFinite(numeric)) {
        const rounded = Math.round(numeric);
        return this.timestamps.isValidTimestamp(rounded) ? rounded : undefined;
      }
      const parsed = Date.parse(value);
      return this.timestamps.isValidTimestamp(parsed) ? parsed : undefined;
    }
    return undefined;
  }
}

/**
 * Pure mapper: thread state → conversation_messages rows. Row ids are
 * `${threadId}:${message.id}` (graph messages without an id use `i${index}`);
 * a repeated id within one save gets a `~${index}` suffix so no message is
 * silently dropped by the single-statement upsert.
 */
export function threadStateToRows(threadId: string, state: ChatThreadState | null | undefined): ConversationMessageRow[] {
  const messages = Array.isArray(state?.thread?.messages) ? state.thread.messages : [];
  const timestamps = new MessageTimestampPolicy();
  const seen = new Set<string>();
  const rows: ConversationMessageRow[] = [];

  messages.forEach((m: any, index: number) => {
    if (!m || typeof m !== 'object') return;
    if (MemoryWaitNoticeStatus.isTransientMessage(m)) return;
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

    const producerFields = m as ProducerAwareThreadMessage;
    const candidate = producerFields.producer;
    const producer = candidate && typeof candidate === 'object'
      && candidate.producerKind === 'assistant_reply'
      && typeof candidate.runId === 'string'
      && typeof candidate.replyId === 'string'
      && Number.isInteger(candidate.attempt)
      && typeof candidate.streamId === 'string'
      && Number.isInteger(candidate.segment)
      ? candidate as ProducerIdentity
      : null;
    const disposition = typeof producerFields.disposition === 'string' ? producerFields.disposition : str(producerFields.replyDisposition);
    const supersededBy = producerFields.supersededBy && typeof producerFields.supersededBy === 'object'
      ? producerFields.supersededBy
      : null;
    const meta: Record<string, unknown> = producer ? {
      ...producer,
      ...(disposition ? { disposition } : {}),
      ...(supersededBy ? { supersededBy } : {}),
      ...(producerFields.superseded === true ? { superseded: true } : {}),
    } : {};
    const inputProducerId = typeof producerFields.metadata?.inputProducerId === 'string' && producerFields.metadata.inputProducerId
      ? producerFields.metadata.inputProducerId
      : null;

    rows.push({
      id,
      producer_id: producer ? `${ producer.replyId }:s${ producer.segment }` : inputProducerId,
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
      meta,
      created_ms:   timestamps.isValidTimestamp(m.createdAt) ? m.createdAt : null,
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

async function saveSnapshotWithReceipt(threadId: string, snapshot: ChatThreadState, recounts?: ConversationHeaderRecountSchedule): Promise<string> {
  try {
    return await postgresClient.transaction(client => saveThreadStateWith(client, threadId, snapshot, recounts));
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

/** Live tab headers explicitly linked to this backend thread; never matches backend-thread rows. */
export async function resolveLinkedHeaderIds(
  db: Queryable,
  backendThreadId: string,
): Promise<Array<{ id: string; localThreadId: string }>> {
  if (!backendThreadId) return [];
  const r = await db.query(`
    SELECT id, thread_state->'thread'->>'id' AS local_thread_id FROM conversation_history
    WHERE type = 'chat' AND deleted_at IS NULL
      AND source IS DISTINCT FROM 'thread-placeholder'
      AND thread_state->'thread'->>'backendThreadId' = $1
      AND NULLIF(thread_state->'thread'->>'id', '') IS NOT NULL
    ORDER BY last_active_at DESC NULLS LAST
  `, [backendThreadId]);
  return (r.rows as Array<{ id: string; local_thread_id?: string | null }>).flatMap(row =>
    typeof row.local_thread_id === 'string' && row.local_thread_id
      ? [{ id: row.id, localThreadId: row.local_thread_id }]
      : [],
  );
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
    SET message_count = counts.n,
        last_message_preview = COALESCE(latest.preview, h.last_message_preview),
        last_active_at = GREATEST(h.last_active_at, counts.last_at)
    FROM (
      SELECT COUNT(*)::int AS n, MAX(created_at) AS last_at
      FROM conversation_messages
      WHERE conversation_id = $1 AND deleted_at IS NULL
    ) counts
    LEFT JOIN LATERAL (
      SELECT LEFT(content, 200) AS preview
      FROM conversation_messages
      WHERE conversation_id = $1 AND deleted_at IS NULL AND role IN ('user', 'assistant')
        AND content IS NOT NULL AND content <> ''
      ORDER BY position DESC NULLS LAST, seq DESC LIMIT 1
    ) latest ON TRUE
    WHERE h.id = $1
  `, [headerId]);
}

interface SupersededAttempt {
  attempt: number;
  streamId: string;
}

interface StoredProducerMessage {
  id: string;
  position: number | null;
  producer_id: string | null;
  meta: Record<string, unknown>;
  deleted_at: unknown;
}

interface UpsertedMessageRow {
  id: string;
  inserted: boolean;
  created_at?: Date | string | null;
}

/** Resolves persisted and run-provenance tags before direct message writes. */
class ConversationMessageTagResolver {
  constructor(
    private readonly db: Queryable,
    private readonly lineage: HeartbeatLineage = new HeartbeatLineage(),
  ) {}

  async forThread(headerId: string, state: ChatThreadState): Promise<string[]> {
    const stored = await this.db.query(
      'SELECT tags FROM conversation_history WHERE id = $1', [headerId],
    ) as { rows: Array<{ tags: string[] | null }> };
    const existing = [...new Set((stored.rows[0]?.tags ?? []).filter(tag => typeof tag === 'string' && tag.length > 0))];
    const provenance = this.lineage.tagsForMetadata(state?.metadata);
    const tags = [...new Set([...existing, ...provenance])];
    const headerTagsChanged = tags.some(tag => !existing.includes(tag));
    if (headerTagsChanged) {
      await this.db.query(`
        UPDATE conversation_history
        SET tags = ARRAY(SELECT DISTINCT tag FROM unnest(COALESCE(tags, '{}'::text[]) || $2::text[]) AS tag)
        WHERE id = $1
      `, [headerId, provenance]);
    }
    if (headerTagsChanged && tags.length > 0) {
      await this.db.query(`
        UPDATE conversation_messages
        SET tags = ARRAY(SELECT DISTINCT tag FROM unnest(tags || $2::text[]) AS tag)
        WHERE conversation_id = $1 AND NOT (tags @> $2::text[])
      `, [headerId, tags]);
    }
    return tags;
  }
}

/**
 * Exact "became live in this conversation" counter for one delta write. Rows
 * already live here are updates; inserts (xmax = 0), revived rows and rows
 * moved in from another conversation are new to this header's count.
 *
 * A live payload-NULL row here may or may not already be in message_count
 * (legacy writers recounted, raw repairs did not), so repairing one makes the
 * delta unknowable and the header is recounted exactly instead.
 */
class ConversationMessageLiveness {
  newlyLive = 0;
  newestAt: Date | undefined = undefined;
  readonly movedFrom = new Set<string>();
  /** True when a live payload-NULL row here was repaired, so only an exact recount is safe. */
  requiresExactCount = false;

  private constructor(
    private readonly headerId: string,
    private readonly before: ReadonlyMap<string, { conversation_id: string; live: boolean; repair: boolean }>,
  ) {}

  static async capture(db: Queryable, headerId: string, rows: readonly { id: string; producer_id: string | null }[]): Promise<ConversationMessageLiveness> {
    const ids = [...new Set(rows.map(row => row.id))];
    const producerIds = [...new Set(rows.flatMap(row => row.producer_id ? [row.producer_id] : []))];
    if (!ids.length && !producerIds.length) return new ConversationMessageLiveness(headerId, new Map());
    const prior = await db.query(`
      SELECT id, conversation_id, (deleted_at IS NULL) AS live, (payload IS NULL) AS repair FROM conversation_messages
      WHERE id = ANY($1::text[]) OR (conversation_id = $2 AND producer_id = ANY($3::text[]))
    `, [ids, headerId, producerIds]) as { rows: Array<{ id: string; conversation_id: string; live: boolean; repair: boolean }> };
    return new ConversationMessageLiveness(headerId, new Map((prior?.rows ?? []).map(row => [String(row.id), row])));
  }

  private recordNewestAt(raw: Date | string | null | undefined): void {
    if (raw === null || raw === undefined) return;
    const at = raw instanceof Date ? raw : new Date(raw);
    if (!Number.isFinite(at.getTime())) return;
    if (!this.newestAt || at > this.newestAt) this.newestAt = at;
  }

  record(rows: readonly UpsertedMessageRow[] | undefined): void {
    for (const row of rows ?? []) {
      if (row.inserted === true) {
        this.newlyLive++;
        this.recordNewestAt(row.created_at);
        continue;
      }
      const before = this.before.get(String(row.id));
      if (before?.conversation_id === this.headerId && before.live && before.repair === true) this.requiresExactCount = true;
      if (!before || (before.conversation_id === this.headerId && before.live)) continue;
      this.newlyLive++;
      this.recordNewestAt(row.created_at);
      if (before.conversation_id !== this.headerId && before.live) this.movedFrom.add(before.conversation_id);
    }
  }
}

/** Refresh header counters from the delta instead of recounting a full transcript on every save. */
class ConversationThreadDeltaHeaderRefresher {
  constructor(private readonly db: Queryable) {}

  async refresh(headerId: string, inserted: number, deleted: number, newestAt?: Date): Promise<void> {
    await this.db.query(`
      UPDATE conversation_history h
      SET message_count = GREATEST(0, COALESCE(h.message_count, 0) + $2::int - $3::int),
          last_message_preview = COALESCE((
            SELECT LEFT(content, 200) FROM conversation_messages
            WHERE conversation_id = $1 AND deleted_at IS NULL AND role IN ('user', 'assistant')
              AND content IS NOT NULL AND content <> ''
            ORDER BY position DESC NULLS LAST, seq DESC LIMIT 1
          ), h.last_message_preview),
          last_active_at = CASE WHEN $4::timestamptz IS NULL THEN h.last_active_at
                                ELSE GREATEST(COALESCE(h.last_active_at, 'epoch'::timestamptz), $4::timestamptz) END
      WHERE h.id = $1
    `, [headerId, inserted, deleted, newestAt ?? null]);
  }
}

/** Collapses replayed attempts onto one producer row before the SQL upsert. */
class ConversationMessageProducerReconciler {
  readonly supersededAttempts = new Map<string, SupersededAttempt[]>();
  private readonly byId = new Map<string, StoredProducerMessage>();
  private readonly byProducerId = new Map<string, StoredProducerMessage>();

  constructor(stored: StoredProducerMessage[]) {
    for (const row of stored) {
      this.byId.set(String(row.id), row);
      if (typeof row.producer_id === 'string') this.byProducerId.set(row.producer_id, row);
    }
  }

  /** True when some row has no stored position yet, so the transcript tail position is needed. */
  placesNewRows(rows: readonly ConversationMessageRow[]): boolean {
    return rows.some((row) => {
      if (row.payload?.superseded === true) return false;
      const existing = row.producer_id
        ? this.byProducerId.get(row.producer_id) ?? this.byId.get(row.id)
        : this.byId.get(row.id);
      return !existing || ConversationMessagePageCursor.normalizePosition(existing.position) === null;
    });
  }

  reconcile(rows: ConversationMessageRow[], firstNewPosition: number): ConversationMessageRow[] {
    const idRows: ConversationMessageRow[] = [];
    const producerRows = new Map<string, ConversationMessageRow>();
    for (const row of rows) {
      if (row.payload?.superseded === true) {
        const producer = row.payload?.producer as ProducerIdentity | undefined;
        if (row.producer_id && producer && Number.isInteger(producer.attempt) && typeof producer.streamId === 'string') {
          const attempts = this.supersededAttempts.get(row.producer_id) ?? [];
          if (!attempts.some(attempt => attempt.attempt === producer.attempt && attempt.streamId === producer.streamId)) {
            attempts.push({ attempt: producer.attempt, streamId: producer.streamId });
          }
          this.supersededAttempts.set(row.producer_id, attempts);
        }
        continue;
      }
      if (!row.producer_id) {
        idRows.push(row);
        continue;
      }
      const previous = producerRows.get(row.producer_id);
      if (!previous || this.isPreferred(row, previous)) producerRows.set(row.producer_id, row);
    }

    const reconciled = [...idRows, ...producerRows.values()].sort((left, right) => left.position - right.position);
    let nextPosition = firstNewPosition;
    for (const row of reconciled) {
      const existing = row.producer_id
        ? this.byProducerId.get(row.producer_id) ?? this.byId.get(row.id)
        : this.byId.get(row.id);
      const existingPosition = existing ? ConversationMessagePageCursor.normalizePosition(existing.position) : null;
      if (existingPosition !== null) row.position = existingPosition;
      else row.position = nextPosition++;
    }
    return reconciled;
  }

  retainedIds(rows: ConversationMessageRow[]): string[] {
    const retained = new Set<string>();
    for (const row of rows) {
      retained.add(row.id);
      const existing = row.producer_id ? this.byProducerId.get(row.producer_id) : null;
      if (existing) retained.add(existing.id);
    }
    return [...retained];
  }

  private isPreferred(candidate: ConversationMessageRow, previous: ConversationMessageRow): boolean {
    const attempt = candidate.meta.attempt;
    const previousAttempt = previous.meta.attempt;
    if (typeof attempt === 'number' && typeof previousAttempt === 'number' && attempt !== previousAttempt) return attempt > previousAttempt;
    const dispositionRank = (disposition: unknown): number => disposition === 'final' ? 2 : disposition === 'interim' ? 1 : 0;
    const rank = dispositionRank(candidate.meta.disposition);
    const previousRank = dispositionRank(previous.meta.disposition);
    if (rank !== previousRank) return rank > previousRank;
    return true;
  }
}

/**
 * Decides when an unchanged snapshot save still runs the full header recount.
 *
 * Saves that wrote no message row skip refreshHeader (it scans the whole
 * transcript). Deltas keep the header current incrementally
 * (ConversationThreadDeltaHeaderRefresher), and any drift there used to be
 * healed by the next snapshot's recount; this keeps that self-healing by
 * recounting a thread whose last full recount is older than the interval.
 * A thread first seen by this process starts its interval then, so a burst of
 * saves at startup does not recount every open thread at once. Bounded LRU.
 */
export class ConversationHeaderRecountSchedule {
  private readonly lastRecountAt = new Map<string, number>();

  constructor(
    private readonly intervalMs = 10 * 60_000,
    private readonly capacity = 4_096,
    private readonly now: () => number = Date.now,
  ) {}

  /** True when an unchanged save of this header should still run the full recount. */
  isDue(headerId: string): boolean {
    const last = this.lastRecountAt.get(headerId);
    if (last === undefined) {
      this.remember(headerId, this.now());
      return false;
    }
    return this.now() - last >= this.intervalMs;
  }

  markRecounted(headerId: string): void {
    this.remember(headerId, this.now());
  }

  private remember(headerId: string, at: number): void {
    this.lastRecountAt.delete(headerId);
    this.lastRecountAt.set(headerId, at);
    if (this.lastRecountAt.size <= this.capacity) return;
    const [oldest] = this.lastRecountAt.keys();
    this.lastRecountAt.delete(oldest);
  }
}

export async function saveThreadStateWith(db: Queryable, threadId: string, state: ChatThreadState, recounts?: ConversationHeaderRecountSchedule): Promise<string> {
  if (!threadId) throw new Error('saveThreadState: threadId is required');
  const remote = state?.thread?.remote;
  const title = typeof state?.thread?.title === 'string' ? state.thread.title : null;
  // Materialize the renderer payload before entering the per-thread critical
  // section; only database-dependent reconciliation and writes need the lock.
  const untaggedRows = threadStateToRows(threadId, state).filter(row => !remote || row.kind !== 'streaming');
  const inputIds = [...new Set(untaggedRows.map(row => row.id))];
  const producerIds = [...new Set(untaggedRows.flatMap(row => row.producer_id ? [row.producer_id] : []))];
  await lockThread(db, threadId);
  const headerId = await resolveOrCreateHeader(db, threadId, title);
  // A tab row linked after the placeholder was written: fold the placeholder in.
  if (headerId !== threadId) await adoptThreadMessagesWith(db, headerId, threadId);
  // Tags depend on the resolved header, so they attach after header resolution (inside the lock).
  const tags = await new ConversationMessageTagResolver(db).forThread(headerId, state);
  const inputRows = untaggedRows.map(row => ({ ...row, tags }));
  const storedRows = inputRows.length > 0 ? await db.query(`
    SELECT id, position, producer_id, meta FROM conversation_messages
    WHERE conversation_id = $1 AND payload IS NOT NULL
      AND (id = ANY($2::text[]) OR producer_id = ANY($3::text[]))
  `, [headerId, inputIds, producerIds]) as { rows: StoredProducerMessage[] } : { rows: [] as StoredProducerMessage[] };
  const producerReconciler = new ConversationMessageProducerReconciler(storedRows.rows);
  // The tail scan covers every payload row of the transcript; skip it when
  // every row in this save already has a stored position (the common re-save).
  const tail = producerReconciler.placesNewRows(inputRows) ? await db.query(`
    SELECT COALESCE(MAX(position), -1)::int AS position FROM conversation_messages
    WHERE conversation_id = $1 AND payload IS NOT NULL
  `, [headerId]) : { rows: [] as Array<{ position: number }> };
  const nextPosition = Number(tail.rows[0]?.position ?? -1) + 1;
  const rows = producerReconciler.reconcile(inputRows, nextPosition);
  // Message count / preview only move when a row is written; unknown counts are treated as changes.
  let messagesChanged = headerId !== threadId;
  const noteWrite = (result: { rowCount?: number | null } | undefined) => {
    messagesChanged ||= (result?.rowCount ?? 1) > 0;
  };
  if (remote && Array.isArray(remote.removedFromCache)) {
    const removals = (remote.removedFromCache as unknown[]).flatMap(id =>
      typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id) ? [`${threadId}:${id}`] : []);
    const retained = new Set(producerReconciler.retainedIds(rows));
    const ids = removals.filter(id => !retained.has(id));
    if (ids.length) noteWrite(await db.query(
      'UPDATE conversation_messages SET deleted_at = now(), updated_at = now() WHERE conversation_id = $1 AND payload IS NOT NULL AND id = ANY($2::text[])',
      [headerId, ids],
    ));
  }
  // The renderer intentionally saves only a bounded window. Preserve the
  // durable transcript: existing rows keep their sequence position and new
  // ids are appended after the current tail instead of replacing old rows.
  const timestampGuard = new ConversationMessageTimestampGuard();
  const conflictGuardRefs = {
    existingCreatedAt: 'conversation_messages.created_at',
    existingPayload:   'conversation_messages.payload',
    incomingCreatedAt: 'EXCLUDED.created_at',
    incomingPayload:   'EXCLUDED.payload',
    remoteFlag:        '$3',
  };
  const guardedCreatedAtSql = timestampGuard.createdAtSql(conflictGuardRefs);
  const guardedPayloadSql = timestampGuard.payloadSql(conflictGuardRefs);
  const guardedStatusSql = timestampGuard.statusSql({
    existingPayload: 'conversation_messages.payload',
    incomingPayload: 'EXCLUDED.payload',
    existingStatus:  'conversation_messages.status',
    incomingStatus:  'EXCLUDED.status',
  });
  const clampCreatedAtEarlierSql = timestampGuard.shouldClampCreatedAtEarlierSql(conflictGuardRefs);

  const producerRows = rows.filter(row => row.producer_id !== null);
  const idRows = rows.filter(row => row.producer_id === null);
  if (producerRows.length > 0) {
    // An existing id-based row can acquire identity only when this exact id is
    // explicitly written again; migrations never infer identity from old rows.
    await db.query(`
      UPDATE conversation_messages existing SET producer_id = incoming.producer_id
      FROM jsonb_to_recordset($1::jsonb) AS incoming(id text, producer_id text)
      WHERE existing.conversation_id = $2 AND existing.id = incoming.id
        AND incoming.producer_id IS NOT NULL
        AND existing.producer_id IS DISTINCT FROM incoming.producer_id
        AND NOT EXISTS (
          SELECT 1 FROM conversation_messages target
          WHERE target.conversation_id = $2 AND target.producer_id = incoming.producer_id AND target.id <> existing.id
        )
    `, [JSON.stringify(producerRows.map(row => ({ id: row.id, producer_id: row.producer_id }))), headerId]);

    // The partial unique index is the database arbiter; the advisory lock and
    // read above preserve first-seen ordering and collapse same-snapshot retries.
    noteWrite(await db.query(`
      INSERT INTO conversation_messages (
        id, conversation_id, producer_id, role, content, tool_calls, tool_call_id, tool_name, tool_result,
        model, status, kind, turn_id, position, meta, tags, payload, created_at, updated_at
      )
      SELECT r.id, $2, r.producer_id, r.role, r.content, r.tool_calls, r.tool_call_id, r.tool_name, r.tool_result,
             r.model, r.status, r.kind, r.turn_id, r.position, r.meta, $4::text[], r.payload,
             CASE WHEN r.created_ms IS NOT NULL THEN to_timestamp(r.created_ms / 1000.0) ELSE now() END,
             now()
      FROM jsonb_to_recordset($1::jsonb) AS r(
        id text, producer_id text, role text, content text, tool_calls jsonb, tool_call_id text, tool_name text,
        tool_result jsonb, model text, status text, kind text, turn_id text, position integer,
        meta jsonb, payload jsonb, created_ms double precision
      )
      ON CONFLICT (conversation_id, producer_id) WHERE producer_id IS NOT NULL DO UPDATE SET
        role            = EXCLUDED.role,
        content         = EXCLUDED.content,
        tool_calls      = EXCLUDED.tool_calls,
        tool_call_id    = EXCLUDED.tool_call_id,
        tool_name       = EXCLUDED.tool_name,
        tool_result     = EXCLUDED.tool_result,
        model           = EXCLUDED.model,
        status          = ${ guardedStatusSql },
        kind            = EXCLUDED.kind,
        turn_id         = EXCLUDED.turn_id,
        position        = COALESCE(conversation_messages.position, EXCLUDED.position),
        meta            = CASE WHEN conversation_messages.meta ? 'supersededAttempts'
                               THEN EXCLUDED.meta || jsonb_build_object('supersededAttempts', conversation_messages.meta->'supersededAttempts')
                               ELSE EXCLUDED.meta END,
        tags            = ARRAY(SELECT DISTINCT tag FROM unnest(conversation_messages.tags || EXCLUDED.tags) AS tag),
        created_at      = ${ guardedCreatedAtSql },
        payload         = ${ guardedPayloadSql },
        deleted_at      = NULL,
        updated_at      = now()
      WHERE CASE
              WHEN (EXCLUDED.meta->>'attempt') ~ '^[0-9]+$'
               AND (conversation_messages.meta->>'attempt') ~ '^[0-9]+$'
              THEN (EXCLUDED.meta->>'attempt')::bigint > (conversation_messages.meta->>'attempt')::bigint
                OR ((EXCLUDED.meta->>'attempt')::bigint = (conversation_messages.meta->>'attempt')::bigint
                  AND CASE EXCLUDED.meta->>'disposition' WHEN 'final' THEN 2 WHEN 'interim' THEN 1 ELSE 0 END
                    >= CASE conversation_messages.meta->>'disposition' WHEN 'final' THEN 2 WHEN 'interim' THEN 1 ELSE 0 END)
              ELSE TRUE
            END
        AND (conversation_messages.payload IS DISTINCT FROM ${ guardedPayloadSql }
          OR conversation_messages.meta IS DISTINCT FROM EXCLUDED.meta
          OR (conversation_messages.position IS NULL AND EXCLUDED.position IS NOT NULL)
          OR NOT (conversation_messages.tags @> EXCLUDED.tags)
          OR ($3 AND conversation_messages.created_at IS DISTINCT FROM EXCLUDED.created_at)
          OR (NOT $3 AND ${ clampCreatedAtEarlierSql })
          OR conversation_messages.deleted_at IS NOT NULL)
    `, [JSON.stringify(producerRows), headerId, Boolean(remote), tags]));
  }

  if (isPartialSnapshot(state)) {
    // A tail-only view: never delete, renumber or overwrite canonical rows it did not load.
    // Null-key messages keep the id-based append path; producer rows above
    // intentionally upsert their stable identity even in a bounded snapshot.
    if (idRows.length > 0) {
      if (tags.length > 0) {
        await db.query(`
          UPDATE conversation_messages
          SET tags = ARRAY(SELECT DISTINCT tag FROM unnest(tags || $2::text[]) AS tag)
          WHERE conversation_id = $1 AND id = ANY($3::text[]) AND NOT (tags @> $2::text[])
        `, [headerId, tags, idRows.map(row => row.id)]);
      }
      noteWrite(await db.query(`
        INSERT INTO conversation_messages (
          id, conversation_id, role, content, tool_calls, tool_call_id, tool_name, tool_result,
          model, status, kind, turn_id, position, meta, tags, payload, created_at, updated_at
        )
        SELECT r.id, $2, r.role, r.content, r.tool_calls, r.tool_call_id, r.tool_name, r.tool_result,
               r.model, r.status, r.kind, r.turn_id,
               (SELECT COALESCE(MAX(m.position), -1) FROM conversation_messages m WHERE m.conversation_id = $2)
                 + ROW_NUMBER() OVER (ORDER BY r.position),
               r.meta, $3::text[], r.payload,
               CASE WHEN r.created_ms IS NOT NULL THEN to_timestamp(r.created_ms / 1000.0) ELSE now() END,
               now()
        FROM jsonb_to_recordset($1::jsonb) AS r(
          id text, role text, content text, tool_calls jsonb, tool_call_id text, tool_name text,
          tool_result jsonb, model text, status text, kind text, turn_id text, position integer,
          meta jsonb, payload jsonb, created_ms double precision
        )
        WHERE NOT EXISTS (SELECT 1 FROM conversation_messages m WHERE m.id = r.id)
        ON CONFLICT (id) DO NOTHING
      `, [JSON.stringify(idRows), headerId, tags]));
    }
  } else if (idRows.length > 0) {
    noteWrite(await db.query(`
      INSERT INTO conversation_messages (
        id, conversation_id, role, content, tool_calls, tool_call_id, tool_name, tool_result,
        model, status, kind, turn_id, position, meta, tags, payload, created_at, updated_at
      )
      SELECT r.id, $2, r.role, r.content, r.tool_calls, r.tool_call_id, r.tool_name, r.tool_result,
             r.model, r.status, r.kind, r.turn_id, r.position, r.meta, $4::text[], r.payload,
             CASE WHEN r.created_ms IS NOT NULL THEN to_timestamp(r.created_ms / 1000.0) ELSE now() END,
             now()
      FROM jsonb_to_recordset($1::jsonb) AS r(
        id text, role text, content text, tool_calls jsonb, tool_call_id text, tool_name text,
        tool_result jsonb, model text, status text, kind text, turn_id text, position integer,
        meta jsonb, payload jsonb, created_ms double precision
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
        status          = ${ guardedStatusSql },
        kind            = EXCLUDED.kind,
        turn_id         = EXCLUDED.turn_id,
        position        = COALESCE(conversation_messages.position, EXCLUDED.position),
        meta            = EXCLUDED.meta,
        tags            = ARRAY(SELECT DISTINCT tag FROM unnest(conversation_messages.tags || EXCLUDED.tags) AS tag),
        created_at      = ${ guardedCreatedAtSql },
        payload         = ${ guardedPayloadSql },
        deleted_at      = NULL,
        updated_at      = now()
      WHERE conversation_messages.payload IS DISTINCT FROM ${ guardedPayloadSql }
         OR conversation_messages.meta IS DISTINCT FROM EXCLUDED.meta
         OR (conversation_messages.position IS NULL AND EXCLUDED.position IS NOT NULL)
         OR NOT (conversation_messages.tags @> EXCLUDED.tags)
         OR conversation_messages.conversation_id IS DISTINCT FROM EXCLUDED.conversation_id
         OR ($3 AND conversation_messages.created_at IS DISTINCT FROM EXCLUDED.created_at)
         OR (NOT $3 AND ${ clampCreatedAtEarlierSql })
         OR conversation_messages.deleted_at IS NOT NULL
    `, [JSON.stringify(idRows), headerId, Boolean(remote), tags]));
  }

  for (const [producerId, attempts] of producerReconciler.supersededAttempts) {
    await db.query(`
      UPDATE conversation_messages
      SET meta = jsonb_set(
            COALESCE(meta, '{}'::jsonb),
            '{supersededAttempts}',
            (SELECT COALESCE(jsonb_agg(DISTINCT attempt), '[]'::jsonb)
             FROM jsonb_array_elements(
               (CASE WHEN jsonb_typeof(meta->'supersededAttempts') = 'array'
                 THEN meta->'supersededAttempts' ELSE '[]'::jsonb END) || $3::jsonb
             ) AS attempts(attempt)),
            TRUE
          ),
          updated_at = now()
      WHERE conversation_id = $1 AND producer_id = $2
    `, [headerId, producerId, JSON.stringify(attempts)]);
  }

  // Missing ids are not deletions: a bounded renderer save omits older
  // history by design. Explicit thread deletion uses deleteThreadStateWith.

  // Reconciliation instructions are one-shot, not stored as replayable state.
  // A save that doesn't know the stored settings yet only patches them (see StoredThreadSettings).
  const stored = stripMessages(await new StoredThreadSettings(db).resolve(headerId, state));
  if (remote) {
    const { removedFromCache: _removed, ...binding } = remote;
    stored.thread = { ...stored.thread, remote: binding };
  }

  // Title only fills a placeholder header; a real tab row's title/status/pinned/hidden are never touched.
  // An unchanged snapshot skips the row rewrite (no new TOASTed jsonb tuple or WAL while the thread lock is held).
  await db.query(`
    UPDATE conversation_history
    SET thread_state = $2::jsonb,
        title = CASE WHEN source = 'thread-placeholder' THEN COALESCE($3, title) ELSE title END
    WHERE id = $1
      AND (thread_state IS DISTINCT FROM $2::jsonb
        OR (source = 'thread-placeholder' AND title IS DISTINCT FROM COALESCE($3, title)))
  `, [headerId, JSON.stringify(stored), typeof stored.thread.title === 'string' ? stored.thread.title : null]);
  // The recount scans the whole transcript; an unchanged save skips it unless
  // this thread's last full recount is old enough to heal incremental drift.
  if (messagesChanged || recounts?.isDue(headerId)) {
    await refreshHeader(db, headerId);
    recounts?.markRecounted(headerId);
  }
  return headerId;
}

/** Owns transactional delta writes against one injected queryable. */
export class ConversationThreadDeltaWriter {
  private readonly tagResolver: ConversationMessageTagResolver;

  constructor(private readonly db: Queryable) {
    this.tagResolver = new ConversationMessageTagResolver(db);
  }

  /** Persist explicit message changes without treating the renderer's loaded page as a complete snapshot. */
  async save(threadId: string, delta: ChatThreadDelta): Promise<string> {
    const db = this.db;
    if (!threadId) throw new Error('saveThreadDelta: threadId is required');
    const state = delta.state;
    if (!state?.thread || state.thread.id !== threadId) throw new Error('saveThreadDelta: thread metadata must match threadId');
    const remote = state.thread.remote;
    const title = typeof state.thread.title === 'string' ? state.thread.title : null;
    const deltaState = { ...state, thread: { ...state.thread, messages: [...delta.messages] } };
    const untaggedRows = threadStateToRows(threadId, deltaState)
      .filter(row => !remote || row.kind !== 'streaming');
    const ids = untaggedRows.map(row => row.id);
    const producerIds = [...new Set(untaggedRows.flatMap(row => row.producer_id ? [row.producer_id] : []))];
    const removalIds = new Set<string>();
    for (const rawId of delta.removedMessageIds ?? []) {
      if (typeof rawId === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(rawId)) {
        removalIds.add(rawId.startsWith(`${ threadId }:`) ? rawId : `${ threadId }:${ rawId }`);
      }
    }
    if (remote && Array.isArray(remote.removedFromCache)) {
      for (const id of remote.removedFromCache) {
        if (typeof id === 'string' && /^[A-Za-z0-9_.:-]{1,200}$/.test(id)) removalIds.add(`${ threadId }:${ id }`);
      }
    }
    const lookupIds = [...new Set([...ids, ...removalIds])];
    // CPU-only payload expansion and id normalization do not need to serialize
    // other writers of this thread; keep only database-dependent work locked.
    await lockThread(db, threadId);
    const headerId = await resolveOrCreateHeader(db, threadId, title);
    if (headerId !== threadId) await adoptThreadMessagesWith(db, headerId, threadId);
    // Tags depend on the resolved header, so they attach after header resolution (inside the lock).
    const tags = await this.tagResolver.forThread(headerId, state);
    const inputRows = untaggedRows.map(row => ({ ...row, tags }));
    const storedRows = lookupIds.length > 0 || producerIds.length > 0 ? await db.query(`
      SELECT id, position, producer_id, meta, deleted_at FROM conversation_messages
      WHERE conversation_id = $1 AND payload IS NOT NULL
        AND (id = ANY($2::text[]) OR producer_id = ANY($3::text[]))
    `, [headerId, lookupIds, producerIds]) as { rows: StoredProducerMessage[] } : { rows: [] as StoredProducerMessage[] };
    const producerReconciler = new ConversationMessageProducerReconciler(storedRows.rows);
    // Updates of already-placed rows don't need the transcript tail position.
    const tail = producerReconciler.placesNewRows(inputRows) ? await db.query(`
      SELECT COALESCE(MAX(position), -1)::int AS position FROM conversation_messages
      WHERE conversation_id = $1 AND payload IS NOT NULL AND deleted_at IS NULL
    `, [headerId]) : { rows: [] as any[] };
    const nextPosition = tail.rows[0] ? Number(tail.rows[0].position) + 1 : 0;
    const rows = producerReconciler.reconcile(inputRows, nextPosition);

    const retained = new Set(producerReconciler.retainedIds(rows));
    const idsToDelete = [...removalIds].filter(id => !retained.has(id));
    // Exact counts come from the rows the statements actually changed, not from
    // the payload-scoped lookup above (which misses payload-NULL rows and rows
    // another conversation owns), so message_count cannot drift.
    const deleted = idsToDelete.length ? await db.query(
      'UPDATE conversation_messages SET deleted_at = now(), updated_at = now() WHERE conversation_id = $1 AND payload IS NOT NULL AND deleted_at IS NULL AND id = ANY($2::text[]) RETURNING id',
      [headerId, idsToDelete],
    ) as { rows: unknown[] } : { rows: [] as unknown[] };
    const deletedCount = deleted?.rows?.length ?? 0;
    const liveness = await ConversationMessageLiveness.capture(db, headerId, rows);
    const timestampGuard = new ConversationMessageTimestampGuard();
    const conflictGuardRefs = {
      existingCreatedAt: 'conversation_messages.created_at',
      existingPayload:   'conversation_messages.payload',
      incomingCreatedAt: 'EXCLUDED.created_at',
      incomingPayload:   'EXCLUDED.payload',
      remoteFlag:        '$3',
    };
    const guardedCreatedAtSql = timestampGuard.createdAtSql(conflictGuardRefs);
    const guardedPayloadSql = timestampGuard.payloadSql(conflictGuardRefs);
    const guardedStatusSql = timestampGuard.statusSql({
      existingPayload: 'conversation_messages.payload',
      incomingPayload: 'EXCLUDED.payload',
      existingStatus:  'conversation_messages.status',
      incomingStatus:  'EXCLUDED.status',
    });
    const clampCreatedAtEarlierSql = timestampGuard.shouldClampCreatedAtEarlierSql(conflictGuardRefs);

    const producerRows = rows.filter(row => row.producer_id !== null);
    const idRows = rows.filter(row => row.producer_id === null);
    if (producerRows.length > 0) {
      await db.query(`
        UPDATE conversation_messages existing SET producer_id = incoming.producer_id
        FROM jsonb_to_recordset($1::jsonb) AS incoming(id text, producer_id text)
        WHERE existing.conversation_id = $2 AND existing.id = incoming.id
          AND incoming.producer_id IS NOT NULL
          AND existing.producer_id IS DISTINCT FROM incoming.producer_id
          AND NOT EXISTS (
            SELECT 1 FROM conversation_messages target
            WHERE target.conversation_id = $2 AND target.producer_id = incoming.producer_id AND target.id <> existing.id
          )
      `, [JSON.stringify(producerRows.map(row => ({ id: row.id, producer_id: row.producer_id }))), headerId]);

      const upserted = await db.query(`
        INSERT INTO conversation_messages (
          id, conversation_id, producer_id, role, content, tool_calls, tool_call_id, tool_name, tool_result,
          model, status, kind, turn_id, position, meta, tags, payload, created_at, updated_at
        )
        SELECT r.id, $2, r.producer_id, r.role, r.content, r.tool_calls, r.tool_call_id, r.tool_name, r.tool_result,
               r.model, r.status, r.kind, r.turn_id, r.position, r.meta, $4::text[], r.payload,
               CASE WHEN r.created_ms IS NOT NULL THEN to_timestamp(r.created_ms / 1000.0) ELSE now() END,
               now()
        FROM jsonb_to_recordset($1::jsonb) AS r(
          id text, producer_id text, role text, content text, tool_calls jsonb, tool_call_id text, tool_name text,
          tool_result jsonb, model text, status text, kind text, turn_id text, position integer,
          meta jsonb, payload jsonb, created_ms double precision
        )
        ON CONFLICT (conversation_id, producer_id) WHERE producer_id IS NOT NULL DO UPDATE SET
          role            = EXCLUDED.role,
          content         = EXCLUDED.content,
          tool_calls      = EXCLUDED.tool_calls,
          tool_call_id    = EXCLUDED.tool_call_id,
          tool_name       = EXCLUDED.tool_name,
          tool_result     = EXCLUDED.tool_result,
          model           = EXCLUDED.model,
          status          = ${ guardedStatusSql },
          kind            = EXCLUDED.kind,
          turn_id         = EXCLUDED.turn_id,
          position        = COALESCE(conversation_messages.position, EXCLUDED.position),
          meta            = CASE WHEN conversation_messages.meta ? 'supersededAttempts'
                                 THEN EXCLUDED.meta || jsonb_build_object('supersededAttempts', conversation_messages.meta->'supersededAttempts')
                                 ELSE EXCLUDED.meta END,
          tags            = ARRAY(SELECT DISTINCT tag FROM unnest(conversation_messages.tags || EXCLUDED.tags) AS tag),
          created_at      = ${ guardedCreatedAtSql },
          payload         = ${ guardedPayloadSql },
          deleted_at      = NULL,
          updated_at      = now()
        WHERE CASE
                WHEN (EXCLUDED.meta->>'attempt') ~ '^[0-9]+$'
                 AND (conversation_messages.meta->>'attempt') ~ '^[0-9]+$'
                THEN (EXCLUDED.meta->>'attempt')::bigint > (conversation_messages.meta->>'attempt')::bigint
                  OR ((EXCLUDED.meta->>'attempt')::bigint = (conversation_messages.meta->>'attempt')::bigint
                    AND CASE EXCLUDED.meta->>'disposition' WHEN 'final' THEN 2 WHEN 'interim' THEN 1 ELSE 0 END
                      >= CASE conversation_messages.meta->>'disposition' WHEN 'final' THEN 2 WHEN 'interim' THEN 1 ELSE 0 END)
                ELSE TRUE
              END
          AND (conversation_messages.payload IS DISTINCT FROM ${ guardedPayloadSql }
            OR conversation_messages.meta IS DISTINCT FROM EXCLUDED.meta
            OR (conversation_messages.position IS NULL AND EXCLUDED.position IS NOT NULL)
            OR NOT (conversation_messages.tags @> EXCLUDED.tags)
            OR ($3 AND conversation_messages.created_at IS DISTINCT FROM EXCLUDED.created_at)
            OR (NOT $3 AND ${ clampCreatedAtEarlierSql })
            OR conversation_messages.deleted_at IS NOT NULL)
        RETURNING id, (xmax = 0) AS inserted, created_at
      `, [JSON.stringify(producerRows), headerId, Boolean(remote), tags]) as { rows: UpsertedMessageRow[] };
      liveness.record(upserted?.rows);
    }

    if (idRows.length > 0) {
      const upserted = await db.query(`
        INSERT INTO conversation_messages (
          id, conversation_id, role, content, tool_calls, tool_call_id, tool_name, tool_result,
          model, status, kind, turn_id, position, meta, tags, payload, created_at, updated_at
        )
        SELECT r.id, $2, r.role, r.content, r.tool_calls, r.tool_call_id, r.tool_name, r.tool_result,
               r.model, r.status, r.kind, r.turn_id, r.position, r.meta, $4::text[], r.payload,
               CASE WHEN r.created_ms IS NOT NULL THEN to_timestamp(r.created_ms / 1000.0) ELSE now() END,
               now()
        FROM jsonb_to_recordset($1::jsonb) AS r(
          id text, role text, content text, tool_calls jsonb, tool_call_id text, tool_name text,
          tool_result jsonb, model text, status text, kind text, turn_id text, position integer,
          meta jsonb, payload jsonb, created_ms double precision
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
          status          = ${ guardedStatusSql },
          kind            = EXCLUDED.kind,
          turn_id         = EXCLUDED.turn_id,
          position        = COALESCE(conversation_messages.position, EXCLUDED.position),
          meta            = EXCLUDED.meta,
          tags            = ARRAY(SELECT DISTINCT tag FROM unnest(conversation_messages.tags || EXCLUDED.tags) AS tag),
          created_at      = ${ guardedCreatedAtSql },
          payload         = ${ guardedPayloadSql },
          deleted_at      = NULL,
          updated_at      = now()
        WHERE conversation_messages.payload IS DISTINCT FROM ${ guardedPayloadSql }
           OR conversation_messages.meta IS DISTINCT FROM EXCLUDED.meta
           OR (conversation_messages.position IS NULL AND EXCLUDED.position IS NOT NULL)
           OR NOT (conversation_messages.tags @> EXCLUDED.tags)
           OR conversation_messages.conversation_id IS DISTINCT FROM EXCLUDED.conversation_id
           OR ($3 AND conversation_messages.created_at IS DISTINCT FROM EXCLUDED.created_at)
           OR (NOT $3 AND ${ clampCreatedAtEarlierSql })
           OR conversation_messages.deleted_at IS NOT NULL
        RETURNING id, (xmax = 0) AS inserted, created_at
      `, [JSON.stringify(idRows), headerId, Boolean(remote), tags]) as { rows: UpsertedMessageRow[] };
      liveness.record(upserted?.rows);
    }

    for (const [producerId, attempts] of producerReconciler.supersededAttempts) {
      await db.query(`
        UPDATE conversation_messages
        SET meta = jsonb_set(
              COALESCE(meta, '{}'::jsonb),
              '{supersededAttempts}',
              (SELECT COALESCE(jsonb_agg(DISTINCT attempt), '[]'::jsonb)
               FROM jsonb_array_elements(
                 (CASE WHEN jsonb_typeof(meta->'supersededAttempts') = 'array'
                   THEN meta->'supersededAttempts' ELSE '[]'::jsonb END) || $3::jsonb
               ) AS attempts(attempt)),
              TRUE
            ),
            updated_at = now()
        WHERE conversation_id = $1 AND producer_id = $2
      `, [headerId, producerId, JSON.stringify(attempts)]);
    }

    const stored = stripMessages(await new StoredThreadSettings(db).resolve(headerId, state));
    if (remote) {
      const { removedFromCache: _removed, ...binding } = remote;
      stored.thread = { ...stored.thread, remote: binding };
    }
    await db.query(`
      UPDATE conversation_history
      SET thread_state = $2::jsonb,
          title = CASE WHEN source = 'thread-placeholder' THEN COALESCE($3, title) ELSE title END
      WHERE id = $1
    `, [headerId, JSON.stringify(stored), typeof stored.thread.title === 'string' ? stored.thread.title : null]);
    await new ConversationThreadDeltaHeaderRefresher(db).refresh(headerId, liveness.newlyLive, deletedCount, liveness.newestAt);
    if (liveness.requiresExactCount) await refreshHeader(db, headerId);
    // A row moved here by ON CONFLICT (id) left its old conversation's count stale.
    for (const sourceId of liveness.movedFrom) await refreshHeader(db, sourceId);
    return headerId;
  }
}

/** Compatibility entry point for injected-queryable callers and specs. */
export function saveThreadDeltaWith(db: Queryable, threadId: string, delta: ChatThreadDelta): Promise<string> {
  return new ConversationThreadDeltaWriter(db).save(threadId, delta);
}

/** Append or update UI messages without touching thread settings or creating a header. */
export async function appendThreadMessagesWith(
  db: Queryable,
  threadId: string,
  messages: readonly any[],
): Promise<string | null> {
  if (!threadId || messages.length === 0) return null;
  const headers = await resolveLinkedHeaderIds(db, threadId);
  if (!headers.length) return null;

  // Renderer saves lock their local thread id before the header; use the same
  // order for every linked tab so append and snapshot writes serialize safely.
  for (const header of [...headers].sort((a, b) => a.localThreadId.localeCompare(b.localThreadId))) {
    await lockThread(db, header.localThreadId);
  }
  for (const header of [...headers].sort((a, b) => a.id.localeCompare(b.id))) {
    await lockThread(db, header.id);
  }

  const timestampGuard = new ConversationMessageTimestampGuard();
  const appendGuardRefs = {
    existingCreatedAt: 'conversation_messages.created_at',
    existingPayload:   'conversation_messages.payload',
    incomingCreatedAt: 'conversation_messages.created_at',
    incomingPayload:   '$15::jsonb',
  };
  const guardedCreatedAtSql = timestampGuard.createdAtSql(appendGuardRefs);
  const guardedPayloadSql = timestampGuard.payloadSql(appendGuardRefs);
  const guardedStatusSql = timestampGuard.statusSql({
    existingPayload: 'conversation_messages.payload',
    incomingPayload: '$15::jsonb',
    existingStatus:  'conversation_messages.status',
    incomingStatus:  '$11::text',
  });
  const clampCreatedAtEarlierSql = timestampGuard.shouldClampCreatedAtEarlierSql(appendGuardRefs);
  const tagResolver = new ConversationMessageTagResolver(db);

  for (const header of headers) {
    const tags = await tagResolver.forThread(header.id, { thread: { id: header.localThreadId, messages: [] } });
    const rows = threadStateToRows(header.localThreadId, { thread: { id: header.localThreadId, messages: [...messages] } });
    let changed = false;
    for (const row of rows) {
      const existing = await db.query(`
        SELECT id, position FROM conversation_messages
        WHERE conversation_id = $1
          AND (id = $2 OR ($3::text IS NOT NULL AND producer_id = $3))
        ORDER BY CASE
          WHEN $3::text IS NOT NULL AND producer_id = $3 THEN 0
          WHEN id = $2 THEN 1
          ELSE 2
        END, position NULLS LAST, seq
        LIMIT 1
      `, [header.id, row.id, row.producer_id]);
      let prior = existing.rows[0];
      let effectivePayload = row.payload;
      if (!prior) {
        let decisionLookup: { payloadKey: 'approvalId' | 'questionId'; decisionId: string } | null = null;
        switch (row.kind) {
          case 'tool_approval': {
            const approvalId = str(row.payload?.approvalId);
            if (approvalId) decisionLookup = { payloadKey: 'approvalId', decisionId: approvalId };
            break;
          }
          case 'tool_question': {
            const questionId = str(row.payload?.questionId);
            if (questionId) decisionLookup = { payloadKey: 'questionId', decisionId: questionId };
            break;
          }
        }
        if (decisionLookup) {
          const legacyMatch = await db.query(`
            SELECT id, position, payload->>'id' AS payload_id FROM conversation_messages
            WHERE conversation_id = $1
              AND deleted_at IS NULL
              AND kind = $2
              AND payload->>'${ decisionLookup.payloadKey }' = $3
            ORDER BY position ASC NULLS LAST, seq ASC
            LIMIT 1
          `, [header.id, row.kind, decisionLookup.decisionId]);
          prior = legacyMatch.rows[0];
          const existingPayloadId = str(prior?.payload_id);
          if (prior && existingPayloadId && effectivePayload && typeof effectivePayload === 'object') {
            effectivePayload = { ...effectivePayload, id: existingPayloadId };
          }
        }
      }
      if (prior) {
        const update = await db.query(`
          UPDATE conversation_messages SET
            producer_id = COALESCE(producer_id, $3),
            role = $4, content = $5, tool_calls = $6::jsonb, tool_call_id = $7,
            tool_name = $8, tool_result = $9::jsonb, model = $10, status = ${ guardedStatusSql },
            kind = $12, turn_id = $13, meta = $14::jsonb,
            tags = ARRAY(SELECT DISTINCT tag FROM unnest(conversation_messages.tags || $16::text[]) AS tag),
            created_at = ${ guardedCreatedAtSql },
            payload = ${ guardedPayloadSql },
            deleted_at = NULL, updated_at = now()
          WHERE conversation_id = $1 AND id = $2
            AND (producer_id IS DISTINCT FROM $3 OR role IS DISTINCT FROM $4 OR content IS DISTINCT FROM $5
              OR tool_calls IS DISTINCT FROM $6::jsonb OR tool_call_id IS DISTINCT FROM $7
              OR tool_name IS DISTINCT FROM $8 OR tool_result IS DISTINCT FROM $9::jsonb
              OR model IS DISTINCT FROM $10 OR status IS DISTINCT FROM ${ guardedStatusSql } OR kind IS DISTINCT FROM $12
              OR turn_id IS DISTINCT FROM $13 OR meta IS DISTINCT FROM $14::jsonb
              OR NOT (conversation_messages.tags @> $16::text[])
              OR payload IS DISTINCT FROM ${ guardedPayloadSql }
              OR ${ clampCreatedAtEarlierSql }
              OR deleted_at IS NOT NULL)
        `, [header.id, prior.id, row.producer_id, row.role, row.content, row.tool_calls === null ? null : JSON.stringify(row.tool_calls),
          row.tool_call_id, row.tool_name, row.tool_result === null ? null : JSON.stringify(row.tool_result), row.model,
          row.status, row.kind, row.turn_id, JSON.stringify(row.meta), JSON.stringify(effectivePayload), tags]);
        changed ||= (update.rowCount ?? 0) > 0;
        continue;
      }

      const createdAt = row.created_ms === null ? new Date() : new Date(row.created_ms);
      // Preserve renderer-owned relative order. Insert before the first later
      // timestamp in current position order, shifting only the required tail.
      const positionResult = await db.query(`
        SELECT COALESCE(
          (SELECT position FROM conversation_messages
            WHERE conversation_id = $1 AND deleted_at IS NULL AND position IS NOT NULL AND created_at > $2
            ORDER BY position ASC NULLS LAST, seq ASC LIMIT 1),
          (SELECT COALESCE(MAX(position) + 1, 0) FROM conversation_messages
            WHERE conversation_id = $1 AND deleted_at IS NULL AND position IS NOT NULL)
        )::int AS position
      `, [header.id, createdAt]);
      const position = Number(positionResult.rows[0]?.position ?? 0);
      await db.query(`
        UPDATE conversation_messages SET position = position + 1, updated_at = now()
        WHERE conversation_id = $1 AND deleted_at IS NULL AND position IS NOT NULL AND position >= $2
      `, [header.id, position]);
      await db.query(`
        INSERT INTO conversation_messages (
          id, conversation_id, producer_id, role, content, tool_calls, tool_call_id, tool_name, tool_result,
          model, status, kind, turn_id, position, meta, tags, payload, created_at, updated_at
        ) VALUES (
          $1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9::jsonb, $10, $11, $12, $13, $14,
          $15::jsonb, $16::text[], $17::jsonb, $18, now()
        )
      `, [row.id, header.id, row.producer_id, row.role, row.content,
        row.tool_calls === null ? null : JSON.stringify(row.tool_calls), row.tool_call_id, row.tool_name,
        row.tool_result === null ? null : JSON.stringify(row.tool_result), row.model, row.status, row.kind,
        row.turn_id, position, JSON.stringify(row.meta), tags, JSON.stringify(row.payload), createdAt]);
      changed = true;
    }

    if (changed) await refreshHeader(db, header.id);
  }
  return headers[0]?.id ?? null;
}

/** Stored "Showing in pane" chips are re-validated on every load (older builds saved full URLs). */
export async function loadThreadStateWith(
  db: Queryable,
  idOrThreadId: string,
  chips: ChatPaneReferenceHydrator = new ChatPaneReferenceHydrator(),
): Promise<ChatThreadState | null> {
  return readThreadStateWith(db, idOrThreadId, chips);
}

/** Fast bounded tail read for Remote PWA sync: loads at most maxConv conversation rows + maxTrace trace rows in order. */
export async function loadRecentThreadMessagesWith(
  db: Queryable,
  idOrThreadId: string,
  maxConv = 400,
  maxTrace = 150,
  chips: ChatPaneReferenceHydrator = new ChatPaneReferenceHydrator(),
): Promise<any[] | null> {
  if (!idOrThreadId) return null;
  const headerId = await resolveHeaderId(db, idOrThreadId);
  if (!headerId) return null;
  const meta = await db.query(`
    SELECT (thread_state->'thread'->'remote'->>'threadId') IS NOT NULL AS is_remote
    FROM conversation_history
    WHERE id = $1
  `, [headerId]);
  const isRemote = meta.rows[0]?.is_remote === true;
  const convPred = `(
    m.kind IN ('user', 'sulla', 'streaming', 'html', 'proactive', 'assistant', 'error', 'notice')
    OR (m.kind IS NULL AND m.role IN ('user', 'assistant'))
  )`;
  const descOrder = isRemote ? 'm.created_at DESC, m.id DESC' : 'm.position DESC NULLS LAST, m.seq DESC';
  const ascOrder = isRemote ? 'created_at ASC, id ASC' : 'position ASC NULLS LAST, seq ASC';
  const r = await db.query(`
    WITH conv_rows AS (
      SELECT m.id, m.position, m.seq, m.created_at, m.payload
      FROM conversation_messages m
      WHERE m.conversation_id = $1 AND m.deleted_at IS NULL AND m.payload IS NOT NULL AND ${ convPred }
      ORDER BY ${ descOrder }
      LIMIT $2
    ),
    trace_rows AS (
      SELECT m.id, m.position, m.seq, m.created_at, m.payload
      FROM conversation_messages m
      WHERE m.conversation_id = $1 AND m.deleted_at IS NULL AND m.payload IS NOT NULL AND NOT ${ convPred }
      ORDER BY ${ descOrder }
      LIMIT $3
    ),
    combined AS (
      SELECT * FROM conv_rows
      UNION ALL
      SELECT * FROM trace_rows
    )
    SELECT payload, ROUND((EXTRACT(EPOCH FROM created_at) * 1000)::numeric)::bigint AS created_at_ms FROM combined ORDER BY ${ ascOrder }
  `, [headerId, Math.max(1, Math.floor(maxConv)), Math.max(0, Math.floor(maxTrace))]);
  const parser = new ConversationMessageRowTimestampParser();
  const rows = r.rows;
  return MemoryWaitNoticeStatus.filterTransient(chips.messages(
    rows.map(row => row.payload),
    (_message, index) => parser.toEpochMs(rows[index]?.created_at_ms ?? rows[index]?.created_at),
  ));
}

/** Reads ordered message pages with one index-aligned query per thread kind. */
export class ConversationMessagePageReader {
  constructor(private readonly db: Queryable) {}

  async loadNewest(
    idOrThreadId: string,
    limit = 100,
    chips: ChatPaneReferenceHydrator = new ChatPaneReferenceHydrator(),
  ): Promise<ChatThreadStatePage> {
    const db = this.db;
    if (!idOrThreadId) return { state: null, hasMore: false, cursor: null, approxBytes: 0 };
    const safeLimit = Math.max(1, Math.min(100, Math.floor(limit) || 100));
    const headerResult = await db.query(`
      SELECT h.id, h.thread_id, h.title, h.thread_state
      FROM conversation_history h
      WHERE h.id = $1 OR h.thread_id = $1
      ORDER BY (h.type = 'chat') DESC,
               (h.source IS DISTINCT FROM 'thread-placeholder') DESC,
               h.last_active_at DESC NULLS LAST
      LIMIT 1
    `, [idOrThreadId]);
    const header = headerResult.rows[0];
    if (!header) return { state: null, hasMore: false, cursor: null, approxBytes: 0 };
    const remoteThreadId = header.thread_state?.thread?.remote?.threadId;
    const isRemote = typeof remoteThreadId === 'string' && remoteThreadId.length > 0;
    const candidates = isRemote
      ? await db.query(`
          SELECT m.id, m.position, m.seq::text AS seq, m.created_at,
                 ROUND((EXTRACT(EPOCH FROM m.created_at) * 1000)::numeric)::bigint AS created_at_ms,
                 to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
                 m.payload, octet_length(m.payload::text)::bigint AS payload_bytes
          FROM conversation_messages m
          WHERE m.conversation_id = $1 AND m.deleted_at IS NULL AND m.payload IS NOT NULL
          ORDER BY m.created_at DESC, m.id DESC
          LIMIT $2
        `, [header.id, safeLimit + 1])
      : await db.query(`
          SELECT m.id, m.position, m.seq::text AS seq, m.created_at,
                 ROUND((EXTRACT(EPOCH FROM m.created_at) * 1000)::numeric)::bigint AS created_at_ms,
                 m.payload, octet_length(m.payload::text)::bigint AS payload_bytes
          FROM conversation_messages m
          WHERE m.conversation_id = $1 AND m.deleted_at IS NULL AND m.payload IS NOT NULL
          ORDER BY m.position DESC NULLS LAST, m.seq DESC
          LIMIT $2
        `, [header.id, safeLimit + 1]);

    const pageRows: any[] = [];
    let approxBytes = 0;
    for (const row of candidates.rows.slice(0, safeLimit)) {
      const bytes = Number(row.payload_bytes) || 0;
      // A single message is indivisible; otherwise stop before exceeding the
      // first-page transfer budget and let the cursor page the older rows.
      if (pageRows.length > 0 && approxBytes + bytes > MESSAGE_PAGE_MAX_PAYLOAD_UNITS) break;
      pageRows.push(row);
      approxBytes += bytes;
    }
    const oldest = pageRows.at(-1);
    const oldestPosition = oldest ? ConversationMessagePageCursor.normalizePosition(oldest.position) : null;
    let hasMore = candidates.rows.length > pageRows.length;
    if (oldest && !hasMore) {
      const older = isRemote
        ? await db.query(`
            SELECT EXISTS (
              SELECT 1 FROM conversation_messages m
              WHERE m.conversation_id = $1 AND m.deleted_at IS NULL AND m.payload IS NOT NULL
                AND (m.created_at, m.id) < ($2::timestamptz, $3::text)
            ) AS has_more
          `, [header.id, oldest.cursor_created_at, String(oldest.id)])
        : oldestPosition !== null
          ? await db.query(`
              SELECT EXISTS (
                SELECT 1 FROM conversation_messages m
                WHERE m.conversation_id = $1 AND m.deleted_at IS NULL AND m.payload IS NOT NULL
                  AND (m.position IS NULL OR m.position < $2::integer OR (m.position = $2::integer AND m.seq < $3::bigint))
              ) AS has_more
            `, [header.id, oldestPosition, String(oldest.seq)])
          : await db.query(`
              SELECT EXISTS (
                SELECT 1 FROM conversation_messages m
                WHERE m.conversation_id = $1 AND m.deleted_at IS NULL AND m.payload IS NOT NULL
                  AND (m.position IS NULL AND m.seq < $2::bigint)
              ) AS has_more
            `, [header.id, String(oldest.seq)]);
      hasMore = older.rows[0]?.has_more === true;
    }
    const orderedRows = pageRows.reverse();
    const parser = new ConversationMessageRowTimestampParser();
    const messages = MemoryWaitNoticeStatus.filterTransient(chips.messages(
      orderedRows.map(row => row.payload),
      (_message, index) => parser.toEpochMs(orderedRows[index]?.created_at_ms ?? orderedRows[index]?.created_at),
    ));
    const base = header.thread_state && typeof header.thread_state === 'object' ? header.thread_state : null;
    if (!base && messages.length === 0) return { state: null, hasMore: false, cursor: null, approxBytes };
    const { partialHistory: _partialHistory, ...state }: ChatThreadState = base ?? {
      thread: { id: header.thread_id || header.id, title: header.title ?? '', messages: [] },
    };
    const cursor = oldest
      ? isRemote
        ? ConversationMessagePageCursor.encode({
          version: 1,
          kind: 'remote',
          createdAt: String(oldest.cursor_created_at),
          id: String(oldest.id),
        })
        : ConversationMessagePageCursor.encode({
          version: 1,
          kind: 'local',
          position: oldestPosition,
          seq: String(oldest.seq),
        })
      : null;
    return {
      state: {
        ...state,
        ...(hasMore ? { partialHistory: true } : {}),
        thread: { ...(state.thread ?? {} as any), messages },
      } as ChatThreadState,
      hasMore,
      cursor,
      approxBytes,
    };
  }

  async loadBefore(
    idOrThreadId: string,
    cursor: string | undefined,
    beforeMessageId: string | undefined,
    limit = 50,
    chips: ChatPaneReferenceHydrator = new ChatPaneReferenceHydrator(),
  ): Promise<ChatMessagePage> {
    const db = this.db;
    const headerId = await resolveHeaderId(db, idOrThreadId);
    if (!headerId || (!cursor && !beforeMessageId)) return { data: [], hasMore: false, cursor: null };
    const safeLimit = Math.max(1, Math.min(200, Math.floor(limit) || 50));
    const header = await db.query(`
      SELECT thread_state->'thread'->'remote'->>'threadId' AS remote_thread_id
      FROM conversation_history WHERE id = $1 LIMIT 1
    `, [headerId]);
    const remoteThreadId = header.rows[0]?.remote_thread_id;
    const isRemote = typeof remoteThreadId === 'string' && remoteThreadId.length > 0;
    let key = ConversationMessagePageCursor.decode(cursor);
    if ((!key || (key.kind === 'remote') !== isRemote) && beforeMessageId) {
      const anchor = await db.query(`
        SELECT m.id, m.position, m.seq::text AS seq,
               to_char(m.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at
        FROM conversation_messages m
        WHERE m.conversation_id = $1 AND m.deleted_at IS NULL AND m.payload IS NOT NULL
          AND (m.id = $2 OR m.id = $3 OR m.payload->>'id' = $2)
        ORDER BY (m.id = $3) DESC, m.position ASC NULLS LAST, m.seq ASC
        LIMIT 1
      `, [headerId, beforeMessageId, `${idOrThreadId}:${beforeMessageId}`]);
      const row = anchor.rows[0];
      if (row) key = isRemote
        ? { version: 1, kind: 'remote', createdAt: String(row.cursor_created_at), id: String(row.id) }
        : { version: 1, kind: 'local', position: ConversationMessagePageCursor.normalizePosition(row.position), seq: String(row.seq) };
    }
    if (!key || (key.kind === 'remote') !== isRemote) return { data: [], hasMore: false, cursor: null };
    const keyPosition = key.position ?? null;
    const result = isRemote
      ? await db.query(`
          SELECT id, created_at,
                 ROUND((EXTRACT(EPOCH FROM created_at) * 1000)::numeric)::bigint AS created_at_ms,
                 to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS cursor_created_at,
                 payload
          FROM conversation_messages
          WHERE conversation_id = $1 AND deleted_at IS NULL AND payload IS NOT NULL
            AND (created_at, id) < ($2::timestamptz, $3::text)
          ORDER BY created_at DESC, id DESC
          LIMIT $4
        `, [headerId, key.createdAt ?? null, key.id ?? null, safeLimit + 1])
      : keyPosition !== null
        ? await db.query(`
            SELECT m.id, m.position, m.seq::text AS seq, m.created_at,
                   ROUND((EXTRACT(EPOCH FROM m.created_at) * 1000)::numeric)::bigint AS created_at_ms,
                   m.payload
            FROM conversation_messages m
            WHERE m.conversation_id = $1 AND m.deleted_at IS NULL AND m.payload IS NOT NULL
              AND (m.position IS NULL OR m.position < $2::integer OR (m.position = $2::integer AND m.seq < $3::bigint))
            ORDER BY m.position DESC NULLS LAST, m.seq DESC
            LIMIT $4
          `, [headerId, keyPosition, key.seq ?? null, safeLimit + 1])
        : await db.query(`
            SELECT m.id, m.position, m.seq::text AS seq, m.created_at,
                   ROUND((EXTRACT(EPOCH FROM m.created_at) * 1000)::numeric)::bigint AS created_at_ms,
                   m.payload
            FROM conversation_messages m
            WHERE m.conversation_id = $1 AND m.deleted_at IS NULL AND m.payload IS NOT NULL
              AND (m.position IS NULL AND m.seq < $2::bigint)
            ORDER BY m.position DESC NULLS LAST, m.seq DESC
            LIMIT $3
          `, [headerId, key.seq ?? null, safeLimit + 1]);
    const pageRows = result.rows.slice(0, safeLimit);
    const oldest = pageRows.at(-1);
    const nextCursor = oldest
      ? isRemote
        ? ConversationMessagePageCursor.encode({ version: 1, kind: 'remote', createdAt: String(oldest.cursor_created_at), id: String(oldest.id) })
        : ConversationMessagePageCursor.encode({
          version: 1,
          kind: 'local',
          position: ConversationMessagePageCursor.normalizePosition(oldest.position),
          seq: String(oldest.seq),
        })
      : null;
    const orderedRows = pageRows.reverse();
    const parser = new ConversationMessageRowTimestampParser();
    return {
      data: MemoryWaitNoticeStatus.filterTransient(chips.messages(
        orderedRows.map(row => row.payload),
        (_message, index) => parser.toEpochMs(orderedRows[index]?.created_at_ms ?? orderedRows[index]?.created_at),
      )),
      hasMore: result.rows.length > safeLimit,
      cursor: nextCursor,
    };
  }
}

/** Load only the newest ordered page of messages while keeping thread metadata intact. */
export function loadThreadStatePageWith(
  db: Queryable,
  idOrThreadId: string,
  limit = 100,
  chips: ChatPaneReferenceHydrator = new ChatPaneReferenceHydrator(),
): Promise<ChatThreadStatePage> {
  return new ConversationMessagePageReader(db).loadNewest(idOrThreadId, limit, chips);
}

/** `chips: null` reads the stored payloads exactly (commit receipts only; never for display). */
async function readThreadStateWith(db: Queryable, idOrThreadId: string, chips: ChatPaneReferenceHydrator | null): Promise<ChatThreadState | null> {
  if (!idOrThreadId) return null;
  const headerId = await resolveHeaderId(db, idOrThreadId);
  if (!headerId) return null;
  const r = await db.query(`
    SELECT h.id, h.thread_id, h.title, h.thread_state,
           COALESCE(msgs.messages, '[]'::jsonb) AS messages,
           COALESCE(msgs.message_created_at_ms, '[]'::jsonb) AS message_created_at_ms
    FROM conversation_history h
    LEFT JOIN LATERAL (
      SELECT
        jsonb_agg(m.payload ORDER BY
          CASE WHEN h.thread_state->'thread'->'remote'->>'threadId' IS NOT NULL THEN m.created_at END,
          CASE WHEN h.thread_state->'thread'->'remote'->>'threadId' IS NOT NULL THEN m.id END,
          m.position, m.seq) AS messages,
        jsonb_agg(ROUND((EXTRACT(EPOCH FROM m.created_at) * 1000)::numeric)::bigint ORDER BY
          CASE WHEN h.thread_state->'thread'->'remote'->>'threadId' IS NOT NULL THEN m.created_at END,
          CASE WHEN h.thread_state->'thread'->'remote'->>'threadId' IS NOT NULL THEN m.id END,
          m.position, m.seq) AS message_created_at_ms
      FROM conversation_messages m
      WHERE m.conversation_id = h.id AND m.deleted_at IS NULL AND m.payload IS NOT NULL
    ) msgs ON TRUE
    WHERE h.id = $1
  `, [headerId]);
  const row = r.rows[0];
  if (!row) return null;
  const stored: any[] = Array.isArray(row.messages) ? row.messages : [];
  const createdAtMsList: unknown[] = Array.isArray(row.message_created_at_ms) ? row.message_created_at_ms : [];
  const parser = new ConversationMessageRowTimestampParser();
  const messages: any[] = MemoryWaitNoticeStatus.filterTransient(chips
    ? chips.messages(stored, (_message, index) => parser.toEpochMs(createdAtMsList[index]))
    : stored);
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
  return (await loadMessagesBeforePageWith(db, idOrThreadId, undefined, beforeMessageId, limit, chips)).data;
}

export interface ChatMessagePage {
  data: any[];
  hasMore: boolean;
  cursor: string | null;
}

/** Load an older keyset page; legacy callers may supply only beforeMessageId as the anchor. */
export function loadMessagesBeforePageWith(
  db: Queryable,
  idOrThreadId: string,
  cursor: string | undefined,
  beforeMessageId: string | undefined,
  limit = 50,
  chips: ChatPaneReferenceHydrator = new ChatPaneReferenceHydrator(),
): Promise<ChatMessagePage> {
  return new ConversationMessagePageReader(db).loadBefore(idOrThreadId, cursor, beforeMessageId, limit, chips);
}

/** Returns every persisted row for one logical assistant reply with a single metadata query. */
export async function findRowsByReplyWith(
  db: Queryable,
  runId: string,
  replyId: string,
): Promise<ProducerAttributedConversationRow[]> {
  if (!runId || !replyId) return [];
  const result = await db.query(`
    SELECT id, conversation_id, meta, payload
    FROM conversation_messages
    WHERE meta->>'runId' = $1 AND meta->>'replyId' = $2
    ORDER BY conversation_id, position, seq
  `, [runId, replyId]);
  return result.rows;
}

export async function deleteThreadStateWith(db: Queryable, idOrThreadId: string): Promise<void> {
  const headerId = await resolveHeaderId(db, idOrThreadId);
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
  const headerId = await resolveHeaderId(db, threadId);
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

export async function getLatestUserMessageTimestampWith(db: Queryable, idOrThreadId: string): Promise<number> {
  if (!idOrThreadId) return 0;
  const headerId = await resolveHeaderId(db, idOrThreadId);
  const linked = await resolveLinkedHeaderIds(db, idOrThreadId);
  const headerIds = [...new Set([...(headerId ? [headerId] : []), ...linked.map(item => item.id)])];
  if (!headerIds.length) return 0;
  const r = await db.query(`
    SELECT EXTRACT(EPOCH FROM MAX(created_at)) * 1000 AS ts_ms
    FROM conversation_messages
    WHERE conversation_id = ANY($1::text[])
      AND deleted_at IS NULL
      AND role = 'user'
  `, [headerIds]);
  const n = Number(r.rows[0]?.ts_ms ?? 0);
  return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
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

/**
 * Move a thread's transcript from its hidden placeholder header (id =
 * threadId) onto the real tab row once linkThreads has connected them.
 * Idempotent: no placeholder, no tab row, or tabId === threadId → no-op.
 */
export async function adoptThreadMessagesWith(db: Queryable, tabId: string, threadId: string): Promise<boolean> {
  if (!tabId || !threadId || tabId === threadId) return false;
  await lockThread(db, threadId);
  const r = await db.query(`
    SELECT
      (SELECT id FROM conversation_history WHERE id = $2 AND source = 'thread-placeholder' AND hidden = TRUE) AS placeholder,
      (SELECT id FROM conversation_history WHERE id = $1) AS tab
  `, [tabId, threadId]);
  const { placeholder, tab } = r.rows[0] ?? {};
  if (!placeholder || !tab) return false;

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
  /**
   * Same-process writers of one thread (snapshot, delta, append, adopt) queue
   * here under the same keys they pass to the conv-thread advisory lock, so
   * they wait in Node rather than on a pooled connection blocked in Postgres.
   */
  private static readonly writes = new ConversationThreadWriteQueue();
  private static readonly headerRecounts = new ConversationHeaderRecountSchedule();
  private static readonly snapshots = new ConversationThreadSnapshotCoalescer(
    ConversationThreadStore.writes,
    // Same rows saveThreadStateWith writes: a remote-bound thread never stores streaming rows.
    (threadId, state) => threadStateToRows(threadId, state).filter(row => !state?.thread?.remote || row.kind !== 'streaming').map(row => ({
      id: row.id,
      meta: row.meta,
      superseded: row.payload?.superseded === true,
    })),
  );

  /** Save only explicit renderer deltas; omitted messages are never interpreted as deletions. */
  static saveThreadDelta(threadId: string, delta: ChatThreadDelta): Promise<string> {
    return this.writes.run([threadId], () =>
      postgresClient.transaction(client => saveThreadDeltaWith(client, threadId, delta)));
  }

  static saveThreadState(threadId: string, state: ChatThreadState): Promise<string> {
    const serialized = JSON.stringify(state);
    if (serialized === undefined) return Promise.reject(new Error('saveThreadState: state is not serializable'));
    // Capture an immutable copy before waiting behind another save. Per-thread
    // FIFO ordering prevents a slow older acquisition/reply from replacing a
    // newer transcript snapshot in this Desktop process.
    // A burst of snapshots queued behind another write collapses into the newest
    // one when that one alone stores the same result (see ConversationThreadSnapshotCoalescer).
    const snapshot = JSON.parse(serialized) as ChatThreadState;
    return this.snapshots.save(threadId, snapshot, latest => saveSnapshotWithReceipt(threadId, latest, this.headerRecounts));
  }

  static loadThreadState(idOrThreadId: string): Promise<ChatThreadState | null> {
    return postgresClient.transaction(client => loadThreadStateWith(client, idOrThreadId));
  }

  static loadRecentMessages(idOrThreadId: string, maxConv = 400, maxTrace = 150): Promise<any[] | null> {
    return postgresClient.transaction(client => loadRecentThreadMessagesWith(client, idOrThreadId, maxConv, maxTrace));
  }

  static loadThreadStatePage(idOrThreadId: string, limit = 100): Promise<ChatThreadStatePage> {
    return postgresClient.transaction(client => loadThreadStatePageWith(client, idOrThreadId, limit));
  }

  static async appendMessages(threadId: string, messages: readonly any[]): Promise<string | null> {
    if (!threadId || messages.length === 0) return null;
    // Learn the lock keys with a short unlocked read, then queue behind this
    // process's other writers of those threads. The transaction re-resolves and
    // takes the advisory locks itself, so a link changed in between stays safe.
    const lockKeys = await postgresClient.transaction(async(client) => {
      const headers = await resolveLinkedHeaderIds(client, threadId);
      return headers.flatMap(header => [header.localThreadId, header.id]);
    });
    if (!lockKeys.length) return null;
    return this.writes.run(lockKeys, () =>
      postgresClient.transaction(client => appendThreadMessagesWith(client, threadId, messages)));
  }

  static loadReportMessagesForThread(threadId: string, conversationId: string): Promise<SavedOutcomeReport[]> {
    return postgresClient.transaction(client => loadReportMessagesForThreadWith(client, threadId, conversationId));
  }

  static loadMessagesBefore(idOrThreadId: string, beforeMessageId: string, limit = 50): Promise<any[]> {
    return postgresClient.transaction(client => loadMessagesBeforeWith(client, idOrThreadId, beforeMessageId, limit));
  }

  static loadMessagesBeforePage(
    idOrThreadId: string,
    cursor: string | undefined,
    beforeMessageId: string | undefined,
    limit = 50,
  ): Promise<ChatMessagePage> {
    return postgresClient.transaction(client => loadMessagesBeforePageWith(client, idOrThreadId, cursor, beforeMessageId, limit));
  }

  static findRowsByReply(runId: string, replyId: string): Promise<ProducerAttributedConversationRow[]> {
    return postgresClient.transaction(client => findRowsByReplyWith(client, runId, replyId));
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

  static getLatestUserMessageTimestamp(idOrThreadId: string): Promise<number> {
    return postgresClient.transaction(client => getLatestUserMessageTimestampWith(client, idOrThreadId));
  }

  static adoptThreadMessages(tabId: string, threadId: string): Promise<boolean> {
    return this.writes.run([threadId], () =>
      postgresClient.transaction(client => adoptThreadMessagesWith(client, tabId, threadId)));
  }

  static async findSelectedAgent(backendThreadId: string, afterPendingChatSave?: string): Promise<string | null> {
    // The picker saves the renderer chat first. If that snapshot is still in flight, wait for
    // its receipt, then verify the selected persona against the exact backend thread as usual.
    if (afterPendingChatSave) await this.writes.pending(afterPendingChatSave);
    return postgresClient.transaction(client => findSelectedAgentWith(client, backendThreadId));
  }
}
