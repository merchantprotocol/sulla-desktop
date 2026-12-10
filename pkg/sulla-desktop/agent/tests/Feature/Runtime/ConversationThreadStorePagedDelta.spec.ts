// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { getMessageCountWith, loadMessagesBeforePageWith, loadThreadStatePageWith, saveThreadDeltaWith } from '@pkg/agent/database/models/ConversationThreadStore';
import { TestDatabase } from '../../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : describe.skip;
const thread = (id: string, messages: any[] = [], remote = false) => ({
  thread: { id, title: id, messages, ...(remote ? { remote: { threadId: `remote-${ id }`, deviceId: 'synthetic' } } : {}) },
  queue: [], staged: [], artifacts: [], model: { id: '', name: 'Default', tier: 'hosted', ctx: '' },
}) as any;
const message = (id: string, createdAt: number, text = id, producer?: any) => ({ id, kind: 'user', createdAt, text, ...(producer ? { kind: 'sulla', producer } : {}) });

dbDescribe('paged conversation history preserves Jonathon’s data', () => {
  const database = new TestDatabase();
  let pool: import('pg').Pool;
  const db = { query: async(text: string, params?: any[]) => { const r = await pool.query(text, params ?? []); return { rows: r.rows, rowCount: r.rowCount } } };

  beforeAll(async() => { await database.initialize(); const { Pool } = await import('pg'); pool = new Pool({ connectionString: database.appUrl(), max: 2 }) }, 60_000);
  afterAll(async() => { await pool?.end(); await database.dispose() });

  // Story: Jonathon can save a partially loaded chat without losing or reordering older messages.
  // Asked: 2026-12-10 · Source: W1/W2 wake-load brief
  // Catches: treating an omitted page as deletion, or moving an edited row to the tail.
  it('applies a partial-page delta without deleting or reordering rows outside it', async() => {
    const id = 'paged-delta-preserves';
    const original = Array.from({ length: 120 }, (_, i) => message(`m-${ i + 1 }`, i + 1));
    await saveThreadDeltaWith(db, id, { state: thread(id), messages: original, removedMessageIds: [] });
    await saveThreadDeltaWith(db, id, { state: thread(id), messages: [message('m-61', 61, 'edited')], removedMessageIds: [] });
    const rows = await pool.query(`SELECT payload->>'id' id, payload->>'text' text, position FROM conversation_messages WHERE conversation_id=(SELECT id FROM conversation_history WHERE thread_id=$1 OR id=$1 LIMIT 1) AND deleted_at IS NULL ORDER BY position, seq`, [id]);
    expect(rows.rows).toHaveLength(120);
    expect(rows.rows.map(row => row.id)).toEqual(original.map(row => row.id));
    expect(rows.rows[60]).toMatchObject({ id: 'm-61', text: 'edited', position: 60 });
  }, 60_000);

  // Story: Jonathon’s explicit removals remove only the chosen messages, including remote cache removals.
  // Asked: 2026-12-10 · Source: W1/W2 wake-load brief
  // Catches: a bounded save deleting neighbors or ignoring remote removedFromCache ids.
  it('soft-deletes only explicit and remote removedFromCache ids', async() => {
    const id = 'paged-delta-removals';
    await saveThreadDeltaWith(db, id, { state: thread(id), messages: ['a', 'b', 'c', 'd'].map((x, i) => message(x, i)), removedMessageIds: [] });
    const remote = thread(id, [], true); remote.thread.remote.removedFromCache = ['c'];
    await saveThreadDeltaWith(db, id, { state: remote, messages: [], removedMessageIds: ['b'] });
    const rows = await pool.query(`SELECT payload->>'id' id, deleted_at IS NOT NULL deleted FROM conversation_messages WHERE conversation_id=(SELECT id FROM conversation_history WHERE thread_id=$1 OR id=$1 LIMIT 1) ORDER BY position`, [id]);
    expect(rows.rows).toEqual([{ id: 'a', deleted: false }, { id: 'b', deleted: true }, { id: 'c', deleted: true }, { id: 'd', deleted: false }]);
  }, 60_000);

  // Story: Jonathon can page from the newest message to message 1 without gaps or duplicates in local or remote chats.
  // Asked: 2026-12-10 · Source: W1/W2 wake-load brief
  // Catches: unstable tie ordering, skipped cursor rows, duplicate pages, or uncollapsed producer attempts.
  it.each([false, true])('pages all 250 %s rows exactly once with tied timestamps', async(remote) => {
    const id = `paged-250-${ remote ? 'remote' : 'local' }`;
    const producer = { producerKind: 'assistant_reply', runId: 'run-tie', replyId: 'reply-tie', attempt: 1, streamId: 'stream-1', segment: 1 };
    const messages = Array.from({ length: 250 }, (_, i) => i === 99 ? message('m-100-interim', 1_000, 'partial', producer) : message(`m-${ i + 1 }`, 1_000));
    const final = message('m-100-final', 1_000, 'final', { ...producer, attempt: 2, streamId: 'stream-2' });
    await saveThreadDeltaWith(db, id, { state: thread(id, [], remote), messages: [...messages, final], removedMessageIds: [] });
    await pool.query(`UPDATE conversation_messages SET created_at=now() WHERE conversation_id=(SELECT id FROM conversation_history WHERE thread_id=$1 OR id=$1 LIMIT 1)`, [id]);
    const newest = await loadThreadStatePageWith(db, id, 60);
    const seen = [...(newest.state?.thread.messages ?? [])];
    let cursor = newest.cursor;
    while (cursor) { const page = await loadMessagesBeforePageWith(db, id, cursor, undefined, 60); seen.unshift(...page.data); cursor = page.cursor; }
    expect(seen).toHaveLength(250);
    expect(new Set(seen.map((row: any) => row.id)).size).toBe(250);
    expect(new Set(seen.map((row: any) => row.id))).toEqual(new Set([...messages.filter(row => row.id !== 'm-100-interim').map(row => row.id), 'm-100-final']));
  }, 60_000);

  // Story: Jonathon’s chat message count stays exact when a row is repaired or moves between chats.
  // Asked: 2026-12-10 · Source: wake-load epic W1/F3 brief
  // Catches: payload-NULL repairs or cross-conversation ON CONFLICT moves drifting either header count.
  it('keeps header counts exact for payload-null repairs and cross-conversation rows', async() => {
    const source = 'count-source'; const target = 'count-target';
    await saveThreadDeltaWith(db, source, { state: thread(source), messages: [message('moving', 1)], removedMessageIds: [] });
    await saveThreadDeltaWith(db, target, { state: thread(target), messages: [], removedMessageIds: [] });
    await pool.query(`INSERT INTO conversation_messages (id, conversation_id, role, kind, position, meta, payload, created_at, updated_at) VALUES ($1,$2,'user','user',0,'{}',NULL,now(),now())`, [`${ target }:repair`, target]);
    await saveThreadDeltaWith(db, target, { state: thread(target), messages: [message('repair', 2), message('moving', 3)], removedMessageIds: [] });
    const counts = await pool.query(`SELECT id, message_count FROM conversation_history WHERE id = ANY($1::text[]) ORDER BY id`, [[source, target]]);
    expect(counts.rows).toEqual([{ id: source, message_count: 0 }, { id: target, message_count: 2 }]);
    expect(await getMessageCountWith(db, source)).toBe(0);
    expect(await getMessageCountWith(db, target)).toBe(2);
  }, 60_000);

  // Story: Jonathon can open a huge chat without the first database page exceeding 2 MB.
  // Asked: 2026-12-10 · Source: W1/W2 wake-load brief
  // Catches: returning the row-count page even when its serialized payload is too large.
  it('byte-bounds the first page and advertises older rows', async() => {
    const id = 'paged-byte-bound';
    const messages = Array.from({ length: 8 }, (_, i) => message(`large-${ i }`, i, 'x'.repeat(360_000)));
    await saveThreadDeltaWith(db, id, { state: thread(id), messages, removedMessageIds: [] });
    const page = await loadThreadStatePageWith(db, id, 100);
    expect(page.approxBytes).toBeLessThanOrEqual(2_000_000);
    expect(page.state!.thread.messages.length).toBeLessThan(messages.length);
    expect(page.hasMore).toBe(true);
    expect(page.cursor).toEqual(expect.any(String));
  }, 60_000);
});
