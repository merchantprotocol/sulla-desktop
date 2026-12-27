// SPDX-License-Identifier: GPL-2.0-or-later
// Real SQL on an in-process PostgreSQL (PGlite). The tables mirror the columns the conversations
// store uses (migrations 0019, 0058, 0127, 0128, 0184); the store's own statements run unchanged.
import { PGlite } from '@electric-sql/pglite';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// The restore scenarios below drive the real renderer chat; its IPC is never reached (the store is called directly).
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(() => Promise.resolve()), on: vi.fn(), removeListener: vi.fn() } }));

import { loadThreadStateWith, saveThreadDeltaWith, saveThreadStateWith, type ChatThreadDelta } from '@pkg/agent/database/models/ConversationThreadStore';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { RestoringThreadPersister } from '@pkg/pages/chat/services/RestoringThreadPersister';
import { ThreadDbRestore } from '@pkg/pages/chat/services/ThreadDbRestore';
import { asMessageId, asThreadId } from '@pkg/pages/chat/types/chat';

import type { ThreadState } from '@pkg/pages/chat/models/Thread';

import {
  completeSnapshotStillRemovesExplicitly, lostCommitOfPartialIsNotClaimedOrReplayed, partialSnapshotKeepsCanonicalHistory,
  type ScenarioDatabase,
} from '../Support/PartialSnapshotScenarios';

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
const db: ScenarioDatabase = {
  query: async(text: string, params?: any[]) => {
    const result = await pg.query(text, params ?? []);
    return { rows: result.rows as any[], rowCount: result.affectedRows ?? null };
  },
  transaction: async(work, afterCommit) => {
    await pg.query('BEGIN');
    try {
      const result = await work(db);
      await pg.query('COMMIT');
      afterCommit?.();
      return result;
    } catch (error) {
      try { await pg.query('ROLLBACK') } catch { /* already committed */ }
      throw error;
    }
  },
};

beforeAll(async() => { pg = new PGlite() }, 60_000);
afterAll(async() => { await pg?.close() });
beforeEach(async() => {
  await pg.exec('DROP TABLE IF EXISTS conversation_messages; DROP TABLE IF EXISTS conversation_history;');
  await pg.exec(SCHEMA);
});

describe('conversation store write safety for partial browser-cache snapshots (real SQL)', () => {
  it('appends only a new message from a partial snapshot and leaves all canonical rows untouched', async() => {
    await partialSnapshotKeepsCanonicalHistory(db);
  }, 60_000);

  it('soft-deletes only messages explicitly removed', async() => {
    await completeSnapshotStillRemovesExplicitly(db);
  }, 60_000);

  it('does not claim or replay a partial snapshot whose COMMIT reply was lost', async() => {
    await lostCommitOfPartialIsNotClaimedOrReplayed(db);
  }, 60_000);
});

const OPUS = { id: 'claude-opus-5-5', name: 'opus-5.5', tier: 'hosted', ctx: '' };
const LUNA = { id: 'gpt-6-luna', name: 'GPT-6 Luna', tier: 'hosted' as const, ctx: '' };

/** The stored thread: real title, model, provider and agent. */
function storedThread(id: string) {
  return {
    thread: { id, title: 'T&B Staging Test', providerId: 'claude-code', agentId: 'a-stored', messages: [
      { id: 'm0', kind: 'user', text: 'zero', createdAt: 1 }, { id: 'm1', kind: 'sulla', text: 'one', createdAt: 2 },
    ] },
    queue: [], model: OPUS,
  };
}

/**
 * A tab restoring `id` whose database read never answers, run by the real chat and restore.
 * Its saves go to the real store SQL, one transaction at a time.
 */
function restoringTab(id: string, deadlineMs = 60_000) {
  let writes: Promise<unknown> = Promise.resolve();
  const store = {
    loadPageAsync: (): ReturnType<ConstructorParameters<typeof ThreadDbRestore>[0]['store']['loadPageAsync']> => new Promise(() => undefined),
    saveDelta: (delta: ChatThreadDelta, acknowledge: () => void) => {
      const json = JSON.parse(JSON.stringify(delta));
      writes = writes.then(async() => {
        await db.transaction(client => saveThreadDeltaWith(client, id, json));
        acknowledge();
      });
    },
    save:      (state: ThreadState) => {
      const json = JSON.parse(JSON.stringify(state));
      writes = writes.then(() => db.transaction(client => saveThreadStateWith(client, id, json)));
    },
    load: () => null, list: () => [], remove: () => undefined,
  };
  const holder = new RestoringThreadPersister(store as unknown as ConstructorParameters<typeof RestoringThreadPersister>[0]);
  const chat = new ChatController({ threadId: asThreadId(id), persister: holder });
  const restore = new ThreadDbRestore({ id: asThreadId(id), chat, holder, store: store as unknown as ConstructorParameters<typeof ThreadDbRestore>[0]['store'], adopt: state => chat.adoptRestoredState(state), linkTab: () => undefined, deadlineMs });
  // What the page does on its own during the read: a live reply arrives, the selector normalises the model.
  chat.appendMessage({ id: asMessageId('live'), kind: 'sulla', createdAt: 3, text: 'live' } as any);
  chat.switchModel({ id: '', name: 'Default', tier: 'hosted', ctx: '' });
  return { chat, restore, written: () => { chat.flushPersistence(); return writes } };
}

describe('saves from a restore that never read the stored settings (real SQL)', () => {
  // risk: data loss — a timed-out restore overwrote the stored title, model, provider and agent with placeholders.
  it('keeps every stored setting when the read times out', async() => {
    await saveThreadStateWith(db, 'R1', storedThread('R1'));
    const { restore, written } = restoringTab('R1', 5);
    await restore.run();
    await written();
    const loaded = await loadThreadStateWith(db, 'R1');
    expect(loaded?.thread).toMatchObject({ title: 'T&B Staging Test', providerId: 'claude-code', agentId: 'a-stored' });
    expect(loaded?.model).toEqual(OPUS);
    expect(loaded?.thread.messages.map((m: any) => m.id)).toEqual(['m0', 'm1', 'live']);
    expect(loaded).not.toHaveProperty('settingsPatch');
    expect((await db.query(`SELECT title FROM conversation_history WHERE id = 'R1'`)).rows[0].title).toBe('T&B Staging Test');
  }, 60_000);

  // risk: data loss — closing the tab mid-read overwrote stored settings; a human rename / pick must still win.
  it('keeps stored settings on tab close and applies only what the human changed', async() => {
    await saveThreadStateWith(db, 'R2', storedThread('R2'));
    const { chat, restore, written } = restoringTab('R2');
    chat.renameByHuman('New chat');
    chat.selectForChatByHuman(LUNA, 'codex', 'a-stored');
    void restore.run();
    restore.flush();
    await written();
    const loaded = await loadThreadStateWith(db, 'R2');
    expect(loaded?.thread).toMatchObject({ title: 'New chat', providerId: 'codex', agentId: 'a-stored' });
    expect(loaded?.model).toEqual(LUNA);
    expect(loaded?.thread.messages.map((m: any) => m.id)).toEqual(['m0', 'm1', 'live']);
  }, 60_000);

  // risk: data loss — with nothing stored yet, the live state is the only copy and is written whole.
  it('writes the whole live state when nothing is stored yet', async() => {
    const { chat, restore, written } = restoringTab('R3');
    chat.renameByHuman('First name');
    void restore.run();
    restore.flush();
    await written();
    const loaded = await loadThreadStateWith(db, 'R3');
    expect(loaded?.thread.title).toBe('First name');
    expect(loaded?.thread.messages.map((m: any) => m.id)).toEqual(['live']);
    expect(loaded).not.toHaveProperty('settingsPatch');
  }, 60_000);

  // risk: data integrity — a complete save still replaces the stored settings as before.
  it('still stores a complete save\'s settings as they are', async() => {
    await saveThreadStateWith(db, 'R4', storedThread('R4'));
    await saveThreadStateWith(db, 'R4', { ...storedThread('R4'), thread: { ...storedThread('R4').thread, title: 'Renamed', agentId: null }, model: LUNA });
    const loaded = await loadThreadStateWith(db, 'R4');
    expect(loaded?.thread).toMatchObject({ title: 'Renamed', agentId: null });
    expect(loaded?.model).toEqual(LUNA);
  }, 60_000);
});

describe('an incomplete save merges live collections and bindings into the stored state (real SQL)', () => {
  const REMOTE = { accountId: 'acc', workspaceId: 'ws', threadId: 'remote_1', deviceId: 'd1', name: 'iMac' };
  const queued = (id: string) => ({ id, sendId: `s-${ id }`, text: id, attachments: [], queuedAt: 1, enqueuedAtMs: 1, route: 'new_turn', deliveryStatus: 'pending' });

  // risk: data loss — staged attachments and queued work made during a timed-out restore were dropped by the store.
  it('stores live queue and staged items by id and keeps live removals removed', async() => {
    await saveThreadStateWith(db, 'R5', { ...storedThread('R5'), queue: [queued('q-stored')], staged: [{ id: 's-stored', name: 'a', size: '1 KB' }] });
    const { chat, restore, written } = restoringTab('R5', 5);
    chat.stageAttachment({ id: 's-live', name: 'b', size: '2 KB' } as any);
    const q = chat.queueMessage('live work')!;
    await restore.run();
    await written();
    let loaded = await loadThreadStateWith(db, 'R5');
    expect(loaded?.queue.map((item: any) => item.id)).toEqual(['q-stored', q.id]);
    expect(loaded?.staged.map((item: any) => item.id)).toEqual(['s-stored', 's-live']);
    expect(loaded?.thread.title).toBe('T&B Staging Test');

    chat.removeQueuedMessage(q.id);
    await written();
    loaded = await loadThreadStateWith(db, 'R5');
    expect(loaded?.queue.map((item: any) => item.id)).toEqual(['q-stored']);
  }, 60_000);

  // risk: data integrity — a binding the live chat cleared during the read came back from the stored copy.
  it('drops a stored remote binding the live chat cleared', async() => {
    await saveThreadStateWith(db, 'R6', { ...storedThread('R6'), thread: { ...storedThread('R6').thread, remote: REMOTE } });
    const { chat, restore, written } = restoringTab('R6');
    chat.bindRemote(undefined);
    void restore.run();
    restore.flush();
    await written();
    const loaded = await loadThreadStateWith(db, 'R6');
    expect(loaded?.thread).not.toHaveProperty('remote');
    expect(loaded?.thread.title).toBe('T&B Staging Test');
  }, 60_000);
});
