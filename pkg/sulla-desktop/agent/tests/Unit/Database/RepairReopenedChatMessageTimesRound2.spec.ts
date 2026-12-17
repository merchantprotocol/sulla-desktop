// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
//
// Migration 0202 against real Postgres semantics (PGlite): chats damaged by the old reopen bug get their original
// times and order back, safely. All rows are synthetic.
import { PGlite } from '@electric-sql/pglite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { up } from '@pkg/agent/database/migrations/0202_repair_reopened_chat_message_times_round2';

const T0 = 1_765_000_000_000;
const m = (n: number) => T0 + n * 600_000; // ten-minute steps, well beyond every drift threshold
const REOPEN = m(500);
const UNTOUCHED_UPDATED_AT = '2026-01-02 03:04:05+00';

let db: PGlite;

beforeEach(async() => {
  db = new PGlite();
  await db.exec(`
    CREATE TABLE conversation_history (id TEXT PRIMARY KEY, thread_id TEXT, thread_state JSONB);
    CREATE TABLE conversation_messages (
      id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversation_history(id),
      seq BIGINT GENERATED ALWAYS AS IDENTITY, kind TEXT, tool_call_id TEXT, position INTEGER, payload JSONB,
      created_at TIMESTAMPTZ NOT NULL DEFAULT now(), updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ
    );
    CREATE TABLE human_decisions (id TEXT PRIMARY KEY, record JSONB NOT NULL);
  `);
});
afterEach(async() => { await db.close() });

async function conversation(id: string, remote = false) {
  await db.query('INSERT INTO conversation_history (id, thread_id, thread_state) VALUES ($1, $1, $2::jsonb)',
    [id, JSON.stringify(remote ? { thread: { remote: { threadId: 'remote-thread' } } } : { thread: {} })]);
}

interface RowSpec { kind?: string; toolCallId?: string; position: number; col: number; payload: Record<string, unknown> }
async function row(conv: string, id: string, spec: RowSpec) {
  const payload = { kind: spec.kind ?? 'user', ...spec.payload };
  await db.query(
    `INSERT INTO conversation_messages (id, conversation_id, kind, tool_call_id, position, payload, created_at, updated_at)
     VALUES ($1, $2, $3, $4, $5, $6::jsonb, to_timestamp($7::double precision / 1000.0), $8)`,
    [`${ conv }:${ id }`, conv, spec.kind ?? 'user', spec.toolCallId ?? null, spec.position, JSON.stringify(payload), spec.col, UNTOUCHED_UPDATED_AT]);
}

interface Snapshot { created: number; payload: number | null; started: number | null; position: number | null; updatedAt: string }
async function snapshot(conv: string): Promise<Record<string, Snapshot>> {
  const { rows } = await db.query<any>(`
    SELECT substr(id, length(conversation_id) + 2) AS id, ROUND(EXTRACT(EPOCH FROM created_at) * 1000)::text AS created,
           payload->>'createdAt' AS payload, payload->>'startedAt' AS started, position, updated_at::text AS updated_at
    FROM conversation_messages WHERE conversation_id = $1 ORDER BY position ASC NULLS LAST, seq ASC`, [conv]);
  return Object.fromEntries(rows.map(r => [r.id, {
    created: Number(r.created), payload: r.payload === null ? null : Number(r.payload),
    started: r.started === null ? null : Number(r.started), position: r.position, updatedAt: r.updated_at,
  }]));
}
const order = async(conv: string) => (await db.query<{ id: string }>(
  `SELECT substr(id, length(conversation_id) + 2) AS id FROM conversation_messages WHERE conversation_id = $1 ORDER BY position ASC, seq ASC`, [conv])).rows.map(r => r.id);

// Story: A chat damaged by the old reopen bug gets its original times back, for every kind of row, in one safe upgrade
// Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (Break-it: pre-fix corrupted chats repaired safely; R3/R4/R6)
// Catches: any of the six repair passes leaving a reopen time in place, touching updated_at, or touching a remote-bound chat
describe('migration 0202: repair reopened chat message times (passes 1-5)', () => {
  async function damagedChat() {
    await conversation('c1');
    await db.query(`INSERT INTO human_decisions (id, record) VALUES ('q1', $1::jsonb)`, [JSON.stringify({ createdAt: m(1) })]);
    await row('c1', 'u1', { position: 0, col: m(0), payload: { createdAt: m(0) } });
    // Pass 1: a question card re-stamped with the reopen time; the decision inbox knows when it was asked.
    await row('c1', 'question', { kind: 'tool_question', position: 1, col: REOPEN, payload: { questionId: 'q1', createdAt: REOPEN } });
    // Pass 3: a tool row re-stamped; its step knows when it started.
    await row('c1', 'tool-1', { kind: 'tool', toolCallId: 'call-1', position: 2, col: REOPEN, payload: { createdAt: REOPEN, meta: { step: { startedAt: m(2), stepId: 'step-1' } } } });
    // Pass 2: an opened-file card re-stamped; its sibling tool call knows when the file was opened.
    await row('c1', 'file', { kind: 'inline_file_reference', toolCallId: 'call-1', position: 3, col: REOPEN, payload: { createdAt: REOPEN, threadId: 'c1', fileId: 'file-1', toolCallId: 'call-1' } });
    // Pass 4: a user message whose id embeds the send time.
    await row('c1', 'u2', { position: 4, col: REOPEN, payload: { id: `user_${ m(4) }_abc`, createdAt: REOPEN } });
    // Pass 5: nothing but the stored column remembers the time; a thinking row's startedAt follows it.
    await row('c1', 'think', { kind: 'thinking', position: 5, col: m(5), payload: { createdAt: REOPEN, startedAt: REOPEN } });
    // Remote-bound chats are never repaired here.
    await conversation('remote', true);
    await row('remote', 'card', { kind: 'tool_question', position: 0, col: REOPEN, payload: { questionId: 'q1', createdAt: REOPEN } });
  }

  it('restores each row from the best source of its original time', async() => {
    await damagedChat();

    await up(db as any);

    const rows = await snapshot('c1');
    expect(rows.u1).toMatchObject({ created: m(0), payload: m(0) });
    expect(rows.question).toMatchObject({ created: m(1), payload: m(1) });
    expect(rows['tool-1']).toMatchObject({ created: m(2), payload: m(2) });
    expect(rows.file).toMatchObject({ created: m(2), payload: m(2) });
    expect(rows.u2).toMatchObject({ created: m(4), payload: m(4) });
    expect(rows.think).toMatchObject({ created: m(5), payload: m(5), started: m(5) });
    expect(await order('c1')).toEqual(['u1', 'question', 'tool-1', 'file', 'u2', 'think']);
    expect((await snapshot('remote')).card).toMatchObject({ created: REOPEN, payload: REOPEN });
  });

  it('is idempotent and never touches updated_at', async() => {
    await damagedChat();

    await up(db as any);
    const afterFirst = { c1: await snapshot('c1'), remote: await snapshot('remote') };
    await up(db as any);

    expect({ c1: await snapshot('c1'), remote: await snapshot('remote') }).toEqual(afterFirst);
    for (const rows of Object.values(afterFirst)) {
      for (const snap of Object.values(rows)) expect(snap.updatedAt).toBe('2026-01-02 03:04:05+00');
    }
  });

  // Story: Legacy rows stored with zero or negative sentinel payload timestamps are repaired from their valid created_at column idempotently
  // Asked: 2026-12-16 7:27 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (Break-it legacy repair; PR #4094 Gap 5)
  // Catches: Pass 5 leaving payload.createdAt <= 0 or thinking/streaming payload.startedAt <= 0 unfixed, or mutating on a second migration run
  it('repairs zero and negative sentinel payload createdAt and startedAt from created_at idempotently', async() => {
    await conversation('c-zero');
    await row('c-zero', 'zero-user', { position: 0, col: m(1), payload: { createdAt: 0 } });
    await row('c-zero', 'neg-user', { position: 1, col: m(2), payload: { createdAt: -500 } });
    await row('c-zero', 'zero-think', { kind: 'thinking', position: 2, col: m(3), payload: { createdAt: 0, startedAt: 0 } });
    await row('c-zero', 'neg-stream', { kind: 'streaming', position: 3, col: m(4), payload: { createdAt: m(4), startedAt: -100 } });

    await up(db as any);
    const afterFirst = await snapshot('c-zero');
    expect(afterFirst['zero-user']).toMatchObject({ created: m(1), payload: m(1), updatedAt: UNTOUCHED_UPDATED_AT });
    expect(afterFirst['neg-user']).toMatchObject({ created: m(2), payload: m(2), updatedAt: UNTOUCHED_UPDATED_AT });
    expect(afterFirst['zero-think']).toMatchObject({ created: m(3), payload: m(3), started: m(3), updatedAt: UNTOUCHED_UPDATED_AT });
    expect(afterFirst['neg-stream']).toMatchObject({ created: m(4), payload: m(4), started: m(4), updatedAt: UNTOUCHED_UPDATED_AT });

    await up(db as any);
    expect(await snapshot('c-zero')).toEqual(afterFirst);
  });
});

// Story: A card that the old bug dumped at the bottom of the chat goes back between the right messages
// Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R4, Break-it: pre-fix corrupted chats)
// Catches: a repaired card keeping its tail position, a legitimate chat being reshuffled by one odd time, or a clock spike reordering most of a chat
describe('migration 0202: pass 6 position re-seating', () => {
  it('moves a repaired card from the tail back to its place in the timeline', async() => {
    await conversation('c2');
    await db.query(`INSERT INTO human_decisions (id, record) VALUES ('q2', $1::jsonb)`, [JSON.stringify({ createdAt: m(2) })]);
    await row('c2', 'u1', { position: 0, col: m(0), payload: { createdAt: m(0) } });
    await row('c2', 's1', { kind: 'sulla', position: 1, col: m(1), payload: { createdAt: m(1) } });
    await row('c2', 'u2', { position: 2, col: m(3), payload: { createdAt: m(3) } });
    await row('c2', 's2', { kind: 'sulla', position: 3, col: m(4), payload: { createdAt: m(4) } });
    await row('c2', 'u3', { position: 4, col: m(5), payload: { createdAt: m(5) } });
    await row('c2', 'question', { kind: 'tool_question', position: 5, col: REOPEN, payload: { questionId: 'q2', createdAt: REOPEN } });

    await up(db as any);

    expect(await order('c2')).toEqual(['u1', 's1', 'question', 'u2', 's2', 'u3']);
    expect((await snapshot('c2')).question.payload).toBe(m(2));
  });

  it('leaves a chat alone when a single row has an odd time', async() => {
    await conversation('c3');
    const times = [0, 1, 100, 3, 4, 5]; // one legitimate-looking but late row at position 2
    for (const [position, n] of times.entries()) await row('c3', `r${ position }`, { position, col: m(n), payload: { createdAt: m(n) } });

    await up(db as any);

    expect(await order('c3')).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5']);
    expect((await snapshot('c3')).r2.position).toBe(2);
  });

  it('refuses to reorder a chat when most of it would move (clock spike)', async() => {
    await conversation('c4');
    const times = [100, 101, 2, 3, 4, 5]; // two spiked rows first make every later row look displaced
    for (const [position, n] of times.entries()) await row('c4', `r${ position }`, { position, col: m(n), payload: { createdAt: m(n) } });

    await up(db as any);

    expect(await order('c4')).toEqual(['r0', 'r1', 'r2', 'r3', 'r4', 'r5']);
  });
});
