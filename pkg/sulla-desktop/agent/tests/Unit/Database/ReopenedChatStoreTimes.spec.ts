// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
//
// Epic D Round 2 — Postgres never loses a chat's original times or order on reopen. Real SQL on an in-process
// PostgreSQL (PGlite): the conversation store's own statements run unchanged against the columns it uses.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import {
  appendThreadMessagesWith, ConversationMessagePageReader, loadRecentThreadMessagesWith,
  loadThreadStateWith, saveThreadDeltaWith, saveThreadStateWith, threadStateToRows,
} from '@pkg/agent/database/models/ConversationThreadStore';
import { QuestionChatSyncRepository } from '@pkg/agent/repositories/QuestionChatSyncRepository';

const SCHEMA = `
  CREATE TABLE conversation_history (
    id TEXT PRIMARY KEY, thread_id TEXT, type TEXT NOT NULL, title TEXT, status TEXT DEFAULT 'active',
    message_count INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now(), last_active_at TIMESTAMPTZ DEFAULT now(),
    pinned BOOLEAN DEFAULT FALSE, hidden BOOLEAN NOT NULL DEFAULT FALSE, source TEXT, last_message_preview TEXT,
    deleted_at TIMESTAMPTZ, thread_state JSONB, contractor_id TEXT, unread_count INTEGER NOT NULL DEFAULT 0,
    archived BOOLEAN NOT NULL DEFAULT FALSE, archived_at TIMESTAMPTZ, pinned_at TIMESTAMPTZ, updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), tags TEXT[] NOT NULL DEFAULT '{}'
  );
  CREATE TABLE conversation_messages (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversation_history(id) ON DELETE CASCADE,
    seq BIGINT GENERATED ALWAYS AS IDENTITY, role TEXT NOT NULL, content TEXT, tool_calls JSONB, tool_call_id TEXT,
    tool_name TEXT, tool_result JSONB, parts JSONB, model TEXT, status TEXT, routed_to TEXT, source TEXT, contractor_id TEXT,
    meta JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ, kind TEXT, turn_id TEXT, position INTEGER, payload JSONB,
    producer_id TEXT, tags TEXT[] NOT NULL DEFAULT '{}'
  );
  CREATE UNIQUE INDEX idx_conversation_messages_producer_id
    ON conversation_messages (conversation_id, producer_id)
    WHERE producer_id IS NOT NULL;
`;

let pg: PGlite;
const db = { query: async(text: string, params?: any[]) => {
  const result = await pg.query(text, params ?? []);
  return { rows: result.rows as any[], rowCount: result.affectedRows ?? null };
} };

beforeAll(async() => { pg = new PGlite() }, 60_000);
afterAll(async() => { await pg?.close() });
beforeEach(async() => {
  await pg.exec('DROP TABLE IF EXISTS conversation_messages; DROP TABLE IF EXISTS conversation_history;');
  await pg.exec(SCHEMA);
});

const T0 = 1_765_000_000_000;
const REOPEN = T0 + 6 * 3_600_000;
const THREAD = 'thread-1';
const at = (seconds: number) => T0 + seconds * 1000;

const msg = (id: string, kind: string, createdAt: number, extra: Record<string, unknown> = {}) =>
  ({ id, kind, text: `text ${ id }`, createdAt, ...extra });
const chat = (createdAt: (seconds: number) => number) => [
  msg('u1', 'user', createdAt(0)),
  msg('s1', 'sulla', createdAt(1)),
  msg('decision-question-q1', 'tool_question', createdAt(2), { questionId: 'q1' }),
  msg('decision-approval-a1', 'tool_approval', createdAt(3), { approvalId: 'a1' }),
  msg('u2', 'user', createdAt(4)),
];
const state = (messages: any[]) => ({ thread: { id: THREAD, title: 'Synthetic chat', messages } });

const rowsOf = async() => (await pg.query<{ id: string; created_ms: string; payload_ms: string | null; position: number | null; updated_at: string }>(`
  SELECT id, ROUND(EXTRACT(EPOCH FROM created_at) * 1000)::text AS created_ms, payload->>'createdAt' AS payload_ms, position, updated_at::text
  FROM conversation_messages ORDER BY position ASC NULLS FIRST, seq ASC`)).rows;
const loadedIds = async() => ((await loadThreadStateWith(db, THREAD))?.thread.messages ?? []).map((m: any) => m.id);

describe('reopening a chat never rewrites stored times or order (conversation store)', () => {
  // Story: Jonathon's chat keeps every original time and its order in Postgres no matter how many times the tab reopens and saves
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R1/R2/R3, Break-it: reopen twice quickly)
  // Catches: a reopen save overwriting created_at/payload.createdAt with the reopen time, reordering rows, or bumping updated_at
  it('treats two reopen-stamped saves as a no-op on times, order and updated_at', async() => {
    await saveThreadStateWith(db, THREAD, state(chat(at)));
    const before = await rowsOf();
    expect(before.map(row => Number(row.created_ms))).toEqual([at(0), at(1), at(2), at(3), at(4)]);

    await saveThreadStateWith(db, THREAD, state(chat(() => REOPEN)));
    await saveThreadStateWith(db, THREAD, state(chat(() => REOPEN + 5)));

    expect(await rowsOf()).toEqual(before);
    expect(await loadedIds()).toEqual(['u1', 's1', 'decision-question-q1', 'decision-approval-a1', 'u2']);
  });

  // Story: A chat already damaged by an earlier reopen heals the next time its real times arrive
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R3, pre-fix corrupted chats)
  // Catches: the guard only blocking forward drift but refusing to correct a row stored with the reopen time
  it('moves a row stored with the reopen time back to its original time, never forward', async() => {
    await saveThreadStateWith(db, THREAD, state(chat(() => REOPEN)));
    await saveThreadStateWith(db, THREAD, state(chat(at)));

    const rows = await rowsOf();
    expect(rows.map(row => Number(row.created_ms))).toEqual([at(0), at(1), at(2), at(3), at(4)]);
    expect(rows.map(row => Number(row.payload_ms))).toEqual([at(0), at(1), at(2), at(3), at(4)]);
  });

  // Story: A thinking line keeps its real start after reopen so its elapsed time stays right
  // Asked: 2026-12-16 7:27 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (expanded live recurrence)
  // Catches: payload.startedAt staying at the reopen time while createdAt is pulled back
  it('clamps startedAt of a thinking row to the original time', async() => {
    await saveThreadStateWith(db, THREAD, state([msg('think-1', 'thinking', at(1), { startedAt: at(1) })]));
    await saveThreadStateWith(db, THREAD, state([msg('think-1', 'thinking', REOPEN, { startedAt: REOPEN })]));

    const stored = (await loadThreadStateWith(db, THREAD))!.thread.messages[0];
    expect(stored.createdAt).toBe(at(1));
    expect(stored.startedAt).toBe(at(1));
  });

  // Story: Fractional-millisecond times do not make a plain reopen look like an edit
  // Asked: 2026-12-16 7:27 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (Break-it; Postgres stores microseconds)
  // Catches: a ms/us rounding mismatch making every reopen save rewrite the row and bump updated_at
  it('settles on whole milliseconds and stops rewriting a row whose time has a fractional millisecond', async() => {
    const fractional = (seconds: number) => at(seconds) + 0.4;
    await saveThreadStateWith(db, THREAD, state(chat(fractional)));
    await saveThreadStateWith(db, THREAD, state(chat(fractional)));
    const settled = await rowsOf();
    expect(settled.map(row => Number(row.created_ms))).toEqual([at(0), at(1), at(2), at(3), at(4)]);

    await saveThreadStateWith(db, THREAD, state(chat(fractional)));

    expect(await rowsOf()).toEqual(settled);
  });

  // Story: Jonathon sends a message right after reopening and it appears after everything already in the chat
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R5)
  // Catches: a post-reopen delta write landing above older cards or rewriting the reopen-stamped history it carries
  it('appends a post-reopen message at the end through a delta write that carries reopen-stamped history', async() => {
    await saveThreadStateWith(db, THREAD, state(chat(at)));
    const before = await rowsOf();
    const sentAfter = msg('u3', 'user', REOPEN + 1000);

    await saveThreadDeltaWith(db, THREAD, { state: state([...chat(() => REOPEN), sentAfter]), messages: [...chat(() => REOPEN), sentAfter] });

    expect(await loadedIds()).toEqual(['u1', 's1', 'decision-question-q1', 'decision-approval-a1', 'u2', 'u3']);
    expect((await rowsOf()).slice(0, 5)).toEqual(before);
  });

  // Story: Jonathon's chat list sorts by real activity: reopening an old chat does not make it look newly active
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R1; last_active_at only for newly inserted rows)
  // Catches: a reopen save bumping last_active_at, or a genuinely new message not advancing it
  it('advances last_active_at only for a newly inserted message', async() => {
    await saveThreadStateWith(db, THREAD, state(chat(at)));
    await pg.query(`UPDATE conversation_history SET last_active_at = to_timestamp($1 / 1000.0) WHERE id = $2`, [at(10), THREAD]);
    const lastActiveMs = async() => Number((await pg.query<{ ms: string }>(
      `SELECT ROUND(EXTRACT(EPOCH FROM last_active_at) * 1000)::text AS ms FROM conversation_history WHERE id = $1`, [THREAD])).rows[0].ms);

    await saveThreadStateWith(db, THREAD, state(chat(() => REOPEN)));
    expect(await lastActiveMs()).toBe(at(10));

    await saveThreadStateWith(db, THREAD, state([...chat(() => REOPEN), msg('u3', 'user', at(20))]));
    expect(await lastActiveMs()).toBe(at(20));
  });

  // Story: A message carrying a zero or negative sentinel timestamp is never stored as 1970-01-01T00:00:00Z
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R3/R6; PR #4094 Must-Fix 4)
  // Catches: threadStateToRows mapping createdAt: 0 or negative numbers to epoch zero instead of NULL (now() fallback on insert)
  it('maps zero and negative createdAt sentinels to null created_ms instead of 1970-01-01', async() => {
    const mapped = threadStateToRows(THREAD, state([
      msg('zero', 'user', 0),
      msg('negative', 'user', -5000),
      msg('valid', 'user', at(5)),
    ]));
    expect(mapped.map(row => row.created_ms)).toEqual([null, null, at(5)]);

    const beforeSave = Date.now() - 5000;
    await saveThreadStateWith(db, THREAD, state([msg('zero', 'user', 0), msg('negative', 'user', -5000)]));

    const rows = await rowsOf();
    for (const row of rows) {
      expect(Number(row.created_ms)).toBeGreaterThanOrEqual(beforeSave);
    }
  });
});

describe('resolved decision cards stay resolved in Postgres against replayed pending frames (ConversationDecisionPayloadGuard)', () => {
  const BACKEND_THREAD = 'backend-thread-1';
  const linkedState = (messages: any[]) => ({
    thread: { id: THREAD, title: 'Synthetic chat', backendThreadId: BACKEND_THREAD, messages },
  });
  const linkHeader = async() => {
    await pg.query(`UPDATE conversation_history SET source = 'desktop' WHERE id = $1`, [THREAD]);
  };
  const decisionRow = async(id: string) => (await pg.query<{
    id: string; status: string | null; payload: any; updated_at: string; created_ms: string;
  }>(`
    SELECT id, status, payload, updated_at::text, ROUND(EXTRACT(EPOCH FROM created_at) * 1000)::text AS created_ms
    FROM conversation_messages WHERE id = $1`, [`${ THREAD }:${ id }`])).rows[0];

  // Story: Already-resolved approval and question cards in Postgres never revert to pending when a reopened client or replay writes stale pending frames
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R4, Break-it; PR #4094 Must-Fix 2)
  // Catches: saveThreadStateWith, saveThreadDeltaWith, or appendThreadMessagesWith (including legacy ws_tool_* matches) overwriting resolved fields, status column, or bumping updated_at
  it('preserves resolved tool_approval and tool_question cards across state, delta, and append writes as true no-ops', async() => {
    const resolvedApproval = msg('ws_tool_a1', 'tool_approval', at(2), {
      approvalId: 'a1',
      decision: 'approved',
      reason: 'verified safe',
      resolvedAt: at(3),
      decidedAt: at(3),
      resolutionNote: 'approved by human',
      requestedBy: 'builder',
    });
    const resolvedQuestion = msg('ws_tool_q1', 'tool_question', at(4), {
      questionId: 'q1',
      status: 'answered',
      answers: [{ question: 'Deploy?', selected: ['Yes'] }],
      resolutionNote: 'answered in chat',
      resolvedAt: at(5),
      expiresAt: at(60),
    });

    await saveThreadStateWith(db, THREAD, linkedState([resolvedApproval, resolvedQuestion]));
    await linkHeader();
    const settledApproval = await decisionRow('ws_tool_a1');
    const settledQuestion = await decisionRow('ws_tool_q1');
    expect(settledQuestion.status).toBe('answered');

    const stalePendingApproval = msg('ws_tool_a1', 'tool_approval', REOPEN, {
      approvalId: 'a1',
      decision: 'pending',
      resolutionError: 'stale timeout error',
    });
    const stalePendingQuestion = msg('ws_tool_q1', 'tool_question', REOPEN, {
      questionId: 'q1',
      status: 'pending',
      resolutionError: 'stale delivery error',
    });

    // 1. Full state save with stale pending frames + stale resolutionError + missing requestedBy/expiresAt
    await saveThreadStateWith(db, THREAD, linkedState([stalePendingApproval, stalePendingQuestion]));
    expect(await decisionRow('ws_tool_a1')).toEqual(settledApproval);
    expect(await decisionRow('ws_tool_q1')).toEqual(settledQuestion);

    // 2. Delta save with missing decision/status fields
    const missingDecisionApproval = msg('ws_tool_a1', 'tool_approval', REOPEN, { approvalId: 'a1' });
    const missingStatusQuestion = msg('ws_tool_q1', 'tool_question', REOPEN, { questionId: 'q1' });
    await saveThreadDeltaWith(db, THREAD, {
      state: linkedState([missingDecisionApproval, missingStatusQuestion]),
      messages: [missingDecisionApproval, missingStatusQuestion],
    });
    expect(await decisionRow('ws_tool_a1')).toEqual(settledApproval);
    expect(await decisionRow('ws_tool_q1')).toEqual(settledQuestion);

    // 3. Backend append matching legacy ws_tool_* rows via canonical decision-* IDs
    await appendThreadMessagesWith(db, BACKEND_THREAD, [
      { ...stalePendingApproval, id: 'decision-approval-a1' },
      { ...stalePendingQuestion, id: 'decision-question-q1' },
    ]);
    expect(await decisionRow('ws_tool_a1')).toEqual(settledApproval);
    expect(await decisionRow('ws_tool_q1')).toEqual(settledQuestion);
    expect(await rowsOf()).toHaveLength(2);
  });

  // Story: Resolved decision cards stay protected even when timestamps are missing/null, while pending cards can still resolve normally
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R4; PR #4094 Must-Fix 2)
  // Catches: earliestMs IS NULL bypassing the decision payload guard, or the guard blocking legitimate pending->resolved transitions
  it('protects resolved cards when timestamps are null and still permits pending-to-resolved transitions', async() => {
    const resolvedNoTime = {
      id: 'decision-question-null-ts',
      kind: 'tool_question',
      text: 'Pick?',
      questionId: 'q-null-ts',
      status: 'answered',
      answers: [{ question: 'Pick?', selected: ['B'] }],
      resolutionError: 'kept-existing-error',
    };
    const pendingCard = msg('decision-approval-open', 'tool_approval', at(10), {
      approvalId: 'a-open',
      decision: 'pending',
    });

    await saveThreadStateWith(db, THREAD, linkedState([resolvedNoTime, pendingCard]));
    await pg.query(
      `UPDATE conversation_messages SET created_at = to_timestamp(0) WHERE id = $1`,
      [`${ THREAD }:decision-question-null-ts`],
    );
    const beforeNullTs = await decisionRow('decision-question-null-ts');

    // Stale pending replay with no createdAt (earliestMs IS NULL) must not downgrade resolved card or drop its existing resolutionError.
    await saveThreadStateWith(db, THREAD, linkedState([
      { id: 'decision-question-null-ts', kind: 'tool_question', text: 'Pick?', questionId: 'q-null-ts', status: 'pending' },
      msg('decision-approval-open', 'tool_approval', at(10), { approvalId: 'a-open', decision: 'approved', resolvedAt: at(11) }),
    ]));

    const afterNullTs = await decisionRow('decision-question-null-ts');
    expect(afterNullTs.status).toBe('answered');
    expect(afterNullTs.payload).toMatchObject({
      status: 'answered',
      answers: [{ question: 'Pick?', selected: ['B'] }],
      resolutionError: 'kept-existing-error',
    });
    expect(afterNullTs.updated_at).toBe(beforeNullTs.updated_at);

    // Legitimate pending -> approved transition still updates cleanly.
    const resolvedOpen = await decisionRow('decision-approval-open');
    expect(resolvedOpen.payload).toMatchObject({ decision: 'approved', resolvedAt: at(11) });
  });
});

describe('legacy pane_reference chips hydrate fallback timestamps from Postgres created_at across all read paths', () => {
  // Story: Legacy pane chips stored without payload.createdAt keep their DB created_at timestamp on every store read path
  // Asked: 2026-12-16 7:27 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R6; PR #4094 Gap 7)
  // Catches: loadThreadStateWith, loadRecentThreadMessagesWith, loadNewest, or loadBefore hydrating legacy pane_reference chips with 0 or Date.now()
  it('hydrates DB created_at ms into pane_reference chips across loadThreadState, loadRecent, loadNewest, and loadBefore', async() => {
    const legacyChip = (toolCallId: string, createdAt?: number) => ({
      id: `pane-ref:${ THREAD }:${ toolCallId }`,
      kind: 'pane_reference',
      threadId: THREAD,
      toolCallId,
      status: 'shown',
      item: { kind: 'url', url: `https://example.com/${ toolCallId }` },
      ...(createdAt !== undefined ? { createdAt } : {}),
    });

    await saveThreadStateWith(db, THREAD, state([
      msg('u0', 'user', at(0)),
      legacyChip('call-older'),
      msg('u1', 'user', at(2)),
      legacyChip('call-newer', 0),
    ]));
    await pg.query(
      `UPDATE conversation_messages SET created_at = to_timestamp($2::double precision / 1000.0) WHERE id = $1`,
      [`${ THREAD }:pane-ref:${ THREAD }:call-older`, at(1)],
    );
    await pg.query(
      `UPDATE conversation_messages SET created_at = to_timestamp($2::double precision / 1000.0) WHERE id = $1`,
      [`${ THREAD }:pane-ref:${ THREAD }:call-newer`, at(3)],
    );

    const full = (await loadThreadStateWith(db, THREAD))!.thread.messages;
    expect(full.find((m: any) => m.toolCallId === 'call-older')?.createdAt).toBe(at(1));
    expect(full.find((m: any) => m.toolCallId === 'call-newer')?.createdAt).toBe(at(3));

    const recent = (await loadRecentThreadMessagesWith(db, THREAD))!;
    expect(recent.find((m: any) => m.toolCallId === 'call-older')?.createdAt).toBe(at(1));
    expect(recent.find((m: any) => m.toolCallId === 'call-newer')?.createdAt).toBe(at(3));

    const reader = new ConversationMessagePageReader(db);
    const newest = await reader.loadNewest(THREAD, 2);
    expect((newest.state!.thread.messages as any[]).find(m => m.toolCallId === 'call-newer')?.createdAt).toBe(at(3));

    const older = await reader.loadBefore(THREAD, newest.cursor ?? undefined, undefined, 2);
    expect((older.data as any[]).find(m => m.toolCallId === 'call-older')?.createdAt).toBe(at(1));
  });
});

describe('long chat paging is NULL-safe (ConversationMessagePageReader)', () => {
  // Story: Jonathon scrolls back through a long chat and every message appears once, in order, even rows saved before positions existed
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (Break-it: long chat with paged history)
  // Catches: a NULL position making the keyset cursor skip or repeat older rows
  it('pages through rows with NULL positions without skipping or repeating any', async() => {
    const all = Array.from({ length: 7 }, (_, i) => msg(`m${ i }`, i % 2 === 0 ? 'user' : 'sulla', at(i)));
    await saveThreadStateWith(db, THREAD, state(all));
    await pg.query(`UPDATE conversation_messages SET position = NULL WHERE id IN ($1, $2)`, [`${ THREAD }:m0`, `${ THREAD }:m1`]);

    const reader = new ConversationMessagePageReader(db);
    const newest = await reader.loadNewest(THREAD, 2);
    const collected: string[] = (newest.state!.thread.messages as any[]).map(m => m.id);
    let cursor = newest.cursor;
    let hasMore = newest.hasMore;
    for (let guard = 0; hasMore && guard < 10; guard++) {
      const page = await reader.loadBefore(THREAD, cursor ?? undefined, undefined, 2);
      collected.unshift(...page.data.map((m: any) => m.id));
      cursor = page.cursor;
      hasMore = page.hasMore;
    }

    expect(collected).toHaveLength(7);
    expect(new Set(collected).size).toBe(7);
    expect(collected.slice(2)).toEqual(['m2', 'm3', 'm4', 'm5', 'm6']);
    expect(collected.slice(0, 2).sort()).toEqual(['m0', 'm1']);
  });
});

describe('question cards settle on a real human reply by original time (QuestionChatSyncRepository)', () => {
  beforeEach(async() => {
    await pg.exec('CREATE TABLE IF NOT EXISTS agent_job_tasks (job_id TEXT, task_index INTEGER, thread_id TEXT)');
    // hasHumanReplyAfter also reads phone-relay receipts from claude_messages.
    await pg.exec(`CREATE TABLE IF NOT EXISTS claude_messages (
      id TEXT PRIMARY KEY, contractor_id TEXT NOT NULL DEFAULT 'c1', conversation_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'user',
      content TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'sent', routed_to TEXT,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ)`);
  });
  const repoOver = () => new QuestionChatSyncRepository({
    query: async<T>(sql: string, params?: unknown[]) => (await pg.query(sql, params as any[])).rows as T[],
  });
  const restamp = (id: string, column: number | null, payload: unknown) => pg.query(
    `UPDATE conversation_messages
     SET created_at = COALESCE(to_timestamp($2::double precision / 1000.0), created_at),
         payload = jsonb_set(payload, '{createdAt}', $3::jsonb)
     WHERE id = $1`, [`${ THREAD }:${ id }`, column, JSON.stringify(payload)]);

  // Story: Answering a question in chat settles its card, but a message Jonathon sent before the question was asked never does
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (Break-it; LEAST guard on stored vs payload time)
  // Catches: a reopen-stamped message (payload or column time pushed later) counting as a reply, a garbage payload time crashing the check, or a real reply being ignored
  it('ignores messages whose earliest stored time is before the question and accepts a real later reply', async() => {
    await saveThreadStateWith(db, THREAD, state([
      msg('payload-drifted', 'user', at(1)),
      msg('column-drifted', 'user', at(2)),
      msg('garbage-payload-time', 'user', at(3)),
    ]));
    await restamp('payload-drifted', null, REOPEN);
    await restamp('column-drifted', REOPEN, at(2));
    await restamp('garbage-payload-time', null, 'not-a-number');
    const askedAt = at(10);

    expect(await repoOver().hasHumanReplyAfter(THREAD, askedAt)).toBe(false);

    await saveThreadStateWith(db, THREAD, state([msg('real-reply', 'user', at(30))]));
    expect(await repoOver().hasHumanReplyAfter(THREAD, askedAt)).toBe(true);
  });
});
