// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Real SQL on an in-process PostgreSQL (PGlite). A restored chat tab can save the
// same conversation under a new chat thread id; each message must stay one row.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';

import { up as up0177 } from '@pkg/agent/database/migrations/0177_soft_delete_rekeyed_chat_duplicates';
import {
  deleteMessagesWith, loadMessagesBeforeWith, loadThreadStateWith, saveThreadStateWith,
  type ChatThreadState, type Queryable,
} from '@pkg/agent/database/models/ConversationThreadStore';

const SCHEMA = `
  CREATE TABLE conversation_history (
    id TEXT PRIMARY KEY, thread_id TEXT, type TEXT NOT NULL, title TEXT, status TEXT DEFAULT 'active',
    message_count INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now(), last_active_at TIMESTAMPTZ DEFAULT now(),
    pinned BOOLEAN DEFAULT FALSE, hidden BOOLEAN NOT NULL DEFAULT FALSE, source TEXT, last_message_preview TEXT,
    deleted_at TIMESTAMPTZ, thread_state JSONB
  );
  CREATE TABLE conversation_messages (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversation_history(id) ON DELETE CASCADE,
    seq BIGINT GENERATED ALWAYS AS IDENTITY, role TEXT NOT NULL, content TEXT, tool_calls JSONB, tool_call_id TEXT,
    tool_name TEXT, tool_result JSONB, model TEXT, status TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ, kind TEXT, turn_id TEXT, position INTEGER, payload JSONB
  );
`;

let pg: PGlite;
const db: Queryable = {
  query: async(text: string, params?: any[]) => {
    const result = await pg.query(text, params ?? []);
    return { rows: result.rows as any[], rowCount: result.affectedRows ?? null };
  },
};

function chat(chatThreadId: string, messages: Array<{ id: string; kind: string; text: string }>): ChatThreadState {
  return { thread: { id: chatThreadId, title: 'Restored tab', messages } };
}

/** A real tab header whose renderer chat thread id is `chatThreadId` (relinked on relaunch). */
async function tab(id: string, chatThreadId: string): Promise<void> {
  await pg.query(
    `INSERT INTO conversation_history (id, thread_id, type, title, source) VALUES ($1, $2, 'chat', 'Tab', 'desktop')
     ON CONFLICT (id) DO UPDATE SET thread_id = EXCLUDED.thread_id`,
    [id, chatThreadId],
  );
}

async function rows(conversationId: string) {
  return (await pg.query<any>(
    `SELECT id, payload->>'id' AS message_id, payload->>'text' AS text, position, deleted_at IS NULL AS live
     FROM conversation_messages WHERE conversation_id = $1 ORDER BY seq`,
    [conversationId],
  )).rows;
}

async function insertRow(id: string, conversationId: string, messageId: string, text: string, deleted = false): Promise<void> {
  await pg.query(
    `INSERT INTO conversation_messages (id, conversation_id, role, content, kind, position, payload, deleted_at)
     VALUES ($1, $2, 'assistant', $4, 'sulla',
             (SELECT COALESCE(MAX(position), -1) + 1 FROM conversation_messages WHERE conversation_id = $2),
             jsonb_build_object('id', $3::text, 'kind', 'sulla', 'text', $4::text),
             CASE WHEN $5 THEN now() ELSE NULL END)`,
    [id, conversationId, messageId, text, deleted],
  );
}

beforeAll(async() => { pg = new PGlite() }, 60_000);
afterAll(async() => { await pg?.close() });
beforeEach(async() => {
  await pg.exec('DROP TABLE IF EXISTS conversation_messages; DROP TABLE IF EXISTS conversation_history;');
  await pg.exec(SCHEMA);
});

describe('saving a conversation under a new chat thread id (real SQL)', () => {
  it('updates the stored rows instead of inserting the restored tail again', async() => {
    // risk: data accuracy — every reply showed twice after a relaunch re-keyed the tab
    await tab('tab-1', 'chat-A');
    await saveThreadStateWith(db, 'chat-A', chat('chat-A', [
      { id: 'm1', kind: 'user', text: 'question' },
      { id: 'm2', kind: 'sulla', text: 'answer' },
    ]));

    await tab('tab-1', 'chat-B');
    await saveThreadStateWith(db, 'chat-B', chat('chat-B', [
      { id: 'm1', kind: 'user', text: 'question' },
      { id: 'm2', kind: 'sulla', text: 'answer, finished' },
      { id: 'm3', kind: 'user', text: 'follow-up' },
    ]));

    expect(await rows('tab-1')).toEqual([
      { id: 'chat-A:m1', message_id: 'm1', text: 'question', position: 0, live: true },
      { id: 'chat-A:m2', message_id: 'm2', text: 'answer, finished', position: 1, live: true },
      { id: 'chat-B:m3', message_id: 'm3', text: 'follow-up', position: 2, live: true },
    ]);
    const restored = await loadThreadStateWith(db, 'chat-B', null as any);
    expect(restored?.thread.messages.map(m => m.id)).toEqual(['m1', 'm2', 'm3']);
    const header = await pg.query<any>(`SELECT message_count FROM conversation_history WHERE id = 'tab-1'`);
    expect(header.rows[0].message_count).toBe(3);
  });

  it('does not revive a retired duplicate copy under the new id', async() => {
    // risk: data accuracy — the cleanup's soft-deleted copy must not come back on the next save
    await tab('tab-1', 'chat-B');
    await insertRow('chat-A:m1', 'tab-1', 'm1', 'answer');
    await insertRow('chat-B:m1', 'tab-1', 'm1', 'answer', true);

    await saveThreadStateWith(db, 'chat-B', chat('chat-B', [{ id: 'm1', kind: 'sulla', text: 'answer, edited' }]));

    expect(await rows('tab-1')).toEqual([
      { id: 'chat-A:m1', message_id: 'm1', text: 'answer, edited', position: 0, live: true },
      { id: 'chat-B:m1', message_id: 'm1', text: 'answer', position: 1, live: false },
    ]);
  });

  it('never re-keys onto another conversation that holds the same message id', async() => {
    // risk: tenant isolation — one conversation's save must not write into another conversation
    await tab('tab-other', 'chat-Z');
    await insertRow('chat-Z:m1', 'tab-other', 'm1', 'other conversation');
    await tab('tab-1', 'chat-B');

    await saveThreadStateWith(db, 'chat-B', chat('chat-B', [{ id: 'm1', kind: 'sulla', text: 'this conversation' }]));

    expect(await rows('tab-other')).toEqual([
      { id: 'chat-Z:m1', message_id: 'm1', text: 'other conversation', position: 0, live: true },
    ]);
    expect(await rows('tab-1')).toEqual([
      { id: 'chat-B:m1', message_id: 'm1', text: 'this conversation', position: 0, live: true },
    ]);
  });

  it('deletes and pages by message id even when the row was stored under the earlier chat id', async() => {
    // risk: data accuracy — a discarded reply must disappear, and scroll-up must find its anchor
    await tab('tab-1', 'chat-B');
    await insertRow('chat-A:m1', 'tab-1', 'm1', 'first');
    await insertRow('chat-A:m2', 'tab-1', 'm2', 'second');
    await insertRow('chat-A:m3', 'tab-1', 'm3', 'third');

    const page = await loadMessagesBeforeWith(db, 'chat-B', 'm3', 50, { messages: (m: any[]) => m } as any);
    expect(page.map(m => m.id)).toEqual(['m1', 'm2']);

    await deleteMessagesWith(db, 'chat-B', ['m2']);
    expect((await rows('tab-1')).map(r => [r.id, r.live])).toEqual([
      ['chat-A:m1', true], ['chat-A:m2', false], ['chat-A:m3', true],
    ]);
  });
});

describe('migration 0177 retires duplicate copies (real SQL)', () => {
  it('soft-deletes later copies, keeps the earliest, and is idempotent', async() => {
    // risk: irreversible data loss — cleanup must only soft-delete exact re-keyed copies
    await tab('tab-1', 'chat-B');
    await tab('tab-2', 'chat-Y');
    await insertRow('chat-A:m1', 'tab-1', 'm1', 'reply');
    await insertRow('chat-A:m2', 'tab-1', 'm2', 'other reply');
    await insertRow('chat-B:m1', 'tab-1', 'm1', 'reply');
    await insertRow('chat-C:m1', 'tab-1', 'm1', 'reply');
    await insertRow('chat-B:m2~4', 'tab-1', 'm2', 'repeated id inside one save');
    await insertRow('chat-Y:m1', 'tab-2', 'm1', 'same id, different conversation');
    await pg.query(`UPDATE conversation_history SET message_count = 5 WHERE id = 'tab-1'`);

    await pg.exec(up0177);

    expect((await rows('tab-1')).map(r => [r.id, r.live])).toEqual([
      ['chat-A:m1', true], ['chat-A:m2', true], ['chat-B:m1', false], ['chat-C:m1', false], ['chat-B:m2~4', true],
    ]);
    expect((await rows('tab-2')).map(r => [r.id, r.live])).toEqual([['chat-Y:m1', true]]);
    const counts = await pg.query<any>(`SELECT id, message_count FROM conversation_history ORDER BY id`);
    expect(counts.rows).toEqual([{ id: 'tab-1', message_count: 3 }, { id: 'tab-2', message_count: 0 }]);

    const before = (await pg.query<any>(`SELECT id, deleted_at, updated_at FROM conversation_messages ORDER BY seq`)).rows;
    await pg.exec(up0177);
    const after = (await pg.query<any>(`SELECT id, deleted_at, updated_at FROM conversation_messages ORDER BY seq`)).rows;
    expect(after).toEqual(before);
    expect(after).toHaveLength(6);
  });
});
