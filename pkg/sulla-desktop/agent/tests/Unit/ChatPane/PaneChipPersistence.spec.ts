// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// Real SQL on an in-process PostgreSQL (PGlite), with the same conversation
// tables the store uses (see ConversationThreadStorePartialSnapshot.spec.ts).
// The conversation store's own save/load statements run unchanged, so
// "after restart" here is exactly the DB → renderer hydration path.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import { ChatPaneTestDesk } from './ChatPaneTestDesk';

import { ChatPaneReferenceRepository } from '../../../database/models/ChatPaneReferenceRepository';
import { ChatPaneReferenceRecorder, RecordingChatPaneShowPort } from '../../../services/ChatPaneReferenceRecorder';
import { ChatPaneShowService } from '../../../services/ChatPaneShowService';
import { ShowInPaneWorker } from '../../../tools/chat/show_in_pane';
import { loadThreadStateWith, saveThreadStateWith, type Queryable } from '../../../database/models/ConversationThreadStore';
import { TranscriptReporting } from '@pkg/pages/chat/components/transcript/toolGroups';
import { ChatPaneReferenceIntake } from '@pkg/pages/chat/services/ChatPaneReferenceIntake';
import { ChatPaneReferenceFactory, type ChatPaneReferenceRecord } from '@pkg/shared/chatPaneReference';

const SCHEMA = `
  CREATE TABLE conversation_history (
    id TEXT PRIMARY KEY, thread_id TEXT, type TEXT NOT NULL, title TEXT, status TEXT DEFAULT 'active',
    message_count INTEGER DEFAULT 0, created_at TIMESTAMPTZ DEFAULT now(), last_active_at TIMESTAMPTZ DEFAULT now(),
    pinned BOOLEAN DEFAULT FALSE, hidden BOOLEAN NOT NULL DEFAULT FALSE, source TEXT, last_message_preview TEXT,
    deleted_at TIMESTAMPTZ, thread_state JSONB, tags TEXT[] NOT NULL DEFAULT '{}'
  );
  CREATE TABLE conversation_messages (
    id TEXT PRIMARY KEY, conversation_id TEXT NOT NULL REFERENCES conversation_history(id) ON DELETE CASCADE,
    seq BIGINT GENERATED ALWAYS AS IDENTITY, role TEXT NOT NULL, content TEXT, tool_calls JSONB, tool_call_id TEXT,
    tool_name TEXT, tool_result JSONB, parts JSONB, model TEXT, status TEXT, routed_to TEXT, source TEXT, contractor_id TEXT,
    meta JSONB NOT NULL DEFAULT '{}'::jsonb, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now(), deleted_at TIMESTAMPTZ, kind TEXT, turn_id TEXT, position INTEGER, payload JSONB,
    producer_id TEXT, tags TEXT[] NOT NULL DEFAULT '{}'
  );
`;

let pg: PGlite;
const db: Queryable = {
  query: async(text: string, params?: any[]) => {
    const result = await pg.query(text, params ?? []);
    return { rows: result.rows as any[], rowCount: result.affectedRows ?? null };
  },
};
const transactions = {
  async transaction<T>(work: (client: Queryable) => Promise<T>): Promise<T> {
    await pg.query('BEGIN');
    try {
      const result = await work(db);
      await pg.query('COMMIT');
      return result;
    } catch (error) {
      await pg.query('ROLLBACK');
      throw error;
    }
  },
};

vi.mock('electron', () => ({ webContents: { getAllWebContents: () => [] } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), warn: vi.fn(), error: vi.fn() } } }));

const factory = new ChatPaneReferenceFactory();
const repository = new ChatPaneReferenceRepository(transactions);
const T0 = Date.parse('2026-11-29T18:00:00.000Z');

function chip(threadId: string, toolCallId: string, status: ChatPaneReferenceRecord['status'] = 'recorded_not_visible'): ChatPaneReferenceRecord {
  return factory.create({ threadId, toolCallId, status, createdAt: T0 + 5, item: { kind: 'file', fileId: 'file-1', path: 'Projects/p/plan.html', name: 'plan.html' } });
}

/** What a chat renderer saves for its thread (the UI ThreadState). */
function renderedChat(uiThreadId: string, backendThreadId: string, messages: any[]) {
  return { thread: { id: uiThreadId, title: 'Chat', backendThreadId, messages } };
}

const user = { id: 'm-user', kind: 'user', createdAt: T0, text: 'Show me the plan' };
const reply = { id: 'm-reply', kind: 'sulla', createdAt: T0 + 1, text: 'Here it is.' };

async function chipRows(): Promise<any[]> {
  return (await pg.query(`SELECT id, conversation_id, kind FROM conversation_messages WHERE kind = 'pane_reference' AND deleted_at IS NULL ORDER BY id`)).rows as any[];
}

beforeAll(async() => { pg = new PGlite() }, 60_000);
afterAll(async() => { await pg?.close() });
beforeEach(async() => {
  await pg.exec('DROP TABLE IF EXISTS conversation_messages; DROP TABLE IF EXISTS conversation_history;');
  await pg.exec(SCHEMA);
  await saveThreadStateWith(db, 'ui-root', renderedChat('ui-root', 'thread-root', [user, reply]) as any);
  await saveThreadStateWith(db, 'ui-other', renderedChat('ui-other', 'thread-other', [{ ...user, id: 'o-user' }]) as any);
});

describe('pane chips persist in the root chat conversation (real SQL)', () => {
  it('a chip for a chat that is not open is stored in that chat and hydrates as a transcript chip after restart', async() => {
    // risk: persistence — recorded_not_visible chips must appear when the chat is next loaded from the database.
    const record = chip('thread-root', 'call-1');

    expect(await repository.appendToChat(record)).toBe('appended');

    const restored = await loadThreadStateWith(db, 'ui-root');
    expect(restored?.thread.messages.map((message: any) => message.id)).toEqual(['m-user', 'm-reply', record.id]);
    const hydrated = restored!.thread.messages[2];
    expect(hydrated).toEqual(record);
    expect(factory.parse(hydrated)).toEqual(record);
    const entries = new TranscriptReporting().standardEntries(restored!.thread.messages as any, 'fatal');
    expect(entries.map(entry => entry.id)).toContain(record.id);
    // The other chat is untouched.
    const other = await loadThreadStateWith(db, 'ui-other');
    expect(other?.thread.messages.map((message: any) => message.id)).toEqual(['o-user']);
  }, 60_000);

  it('is idempotent per tool call, and a later renderer save of the hydrated chip never duplicates it', async() => {
    // risk: idempotency — retries and the renderer's own save must leave exactly one chip.
    const record = chip('thread-root', 'call-1');
    expect(await repository.appendToChat(record)).toBe('appended');
    expect(await repository.appendToChat(record)).toBe('exists');

    const restored = await loadThreadStateWith(db, 'ui-root');
    const next = { id: 'm-next', kind: 'user', createdAt: T0 + 10, text: 'Thanks' };
    await saveThreadStateWith(db, 'ui-root', renderedChat('ui-root', 'thread-root', [...restored!.thread.messages, next]) as any);

    expect(await chipRows()).toEqual([{ id: `ui-root:${ record.id }`, conversation_id: 'ui-root', kind: 'pane_reference' }]);
    const reloaded = await loadThreadStateWith(db, 'ui-root');
    expect(reloaded?.thread.messages.map((message: any) => message.id)).toEqual(['m-user', 'm-reply', record.id, 'm-next']);
  }, 60_000);

  it('stores a chip only in the conversation whose backend thread it names', async() => {
    // risk: isolation — a chip must never land in another chat, and an unknown thread stores nothing.
    expect(await repository.appendToChat(chip('thread-other', 'call-2'))).toBe('appended');
    expect(await repository.appendToChat(chip('thread-unknown', 'call-3'))).toBe('no-conversation');

    expect(await chipRows()).toEqual([{ id: `ui-other:${ chip('thread-other', 'call-2').id }`, conversation_id: 'ui-other', kind: 'pane_reference' }]);
  }, 60_000);

  it('a live chip pushed to the open chat is saved with its transcript and restores identically', async() => {
    // risk: persistence — a chip shown live must survive an app restart through the normal thread save.
    const messages: any[] = [user, reply];
    const intake = new ChatPaneReferenceIntake({
      backendThreadId:  () => 'thread-root',
      has:              id => messages.some(message => message.id === id),
      appendAndPersist: (message) => { messages.push(message) },
    });
    const record = chip('thread-root', 'call-live', 'shown');

    expect(intake.accept(JSON.parse(JSON.stringify(record)))).not.toBeNull();
    expect(intake.accept(JSON.parse(JSON.stringify(record)))).toBeNull();
    expect(intake.accept(chip('thread-other', 'call-elsewhere', 'shown'))).toBeNull();
    await saveThreadStateWith(db, 'ui-root', renderedChat('ui-root', 'thread-root', messages) as any);

    const restored = await loadThreadStateWith(db, 'ui-root');
    expect(restored?.thread.messages).toEqual([user, reply, record]);
  }, 60_000);

  it('refreshes the history header (count, last activity) with the chip, keeping the preview', async() => {
    // risk: data accuracy — history/search must not show a stale count or activity time for a hidden chat that got a chip.
    await pg.query(`UPDATE conversation_history SET last_active_at = '2026-01-01T00:00:00Z' WHERE id = 'ui-root'`);
    const before = (await pg.query(`SELECT message_count, last_message_preview FROM conversation_history WHERE id = 'ui-root'`)).rows[0] as any;
    expect(before.message_count).toBe(2);

    expect(await repository.appendToChat(chip('thread-root', 'call-1'))).toBe('appended');

    const after = (await pg.query(`SELECT message_count, last_active_at, last_message_preview FROM conversation_history WHERE id = 'ui-root'`)).rows[0] as any;
    expect(after.message_count).toBe(3);
    expect(new Date(after.last_active_at).getTime()).toBe(T0 + 5);
    expect(after.last_message_preview).toBe(before.last_message_preview);
    const other = (await pg.query(`SELECT message_count FROM conversation_history WHERE id = 'ui-other'`)).rows[0] as any;
    expect(other.message_count).toBe(1);
  }, 60_000);

  it('a show into a chat with no saved row tells the agent not_recorded and creates no rows', async() => {
    // risk: data accuracy — the agent must not be told an item was recorded when no transcript row exists.
    const desk = new ChatPaneTestDesk();
    desk.delegate('thread-worker', 'thread-never-saved');
    const port = new RecordingChatPaneShowPort(desk.router, new ChatPaneReferenceRecorder(repository, { notify: () => {} }, { log: () => {} }), { log: () => {} });
    const worker = new ShowInPaneWorker(new ChatPaneShowService(async() => port, async() => ({}) as any)) as any;
    worker.state = { metadata: { threadId: 'thread-worker' } };
    worker.toolCallId = 'toolu_1';
    const countRows = async() => (await pg.query(`SELECT (SELECT COUNT(*)::int FROM conversation_history) AS h, (SELECT COUNT(*)::int FROM conversation_messages) AS m`)).rows[0];
    const rowsBefore = await countRows();

    const response = await worker._validatedCall({ url: 'https://example.com/page' });
    const body = JSON.parse(response.responseString);

    expect(body).toMatchObject({ shown: false, status: 'not_recorded', reason: 'no-conversation' });
    expect(await countRows()).toEqual(rowsBefore);

    // The same tool against a saved chat records the chip and says so.
    desk.delegate('thread-worker-2', 'thread-root');
    worker.state = { metadata: { threadId: 'thread-worker-2' } };
    const saved = JSON.parse((await worker._validatedCall({ url: 'https://example.com/page' })).responseString);
    expect(saved.status).toBe('recorded_not_visible');
    expect(await chipRows()).toHaveLength(1);
  }, 60_000);
});
