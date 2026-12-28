// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

// Story (A14 S1, live acceptance 2026-12-23): with agents running, a settings read took 3.6 s
// because same-thread chat writers stacked up on pg_advisory_xact_lock while each held a pooled
// connection. On the real migrated Postgres schema these specs prove that same-process writers of
// one thread are serialised in Node, snapshot bursts collapse to the newest snapshot, the newest
// content always lands, no message is lost or reordered, and an unchanged save writes nothing.
import type { Pool, PoolClient } from 'pg';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ChatThreadState, Queryable } from '../../../database/models/ConversationThreadStore';
import { TestDatabase } from '../../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : process.env.CI ? describe : describe.skip;

/**
 * Watches postgresClient transactions: how many ran, and how many were open at once while
 * holding (or waiting for) the conv-thread advisory lock — the pile-up A14 measured.
 */
class TransactionConcurrencyProbe {
  total = 0;
  lockedOpen = 0;
  maxLockedOpen = 0;

  wrap<T>(original: (work: (client: PoolClient) => Promise<T>) => Promise<T>) {
    return (work: (client: PoolClient) => Promise<T>): Promise<T> => {
      this.total += 1;
      return original(async(client) => {
        let locked = false;
        const watched = new Proxy(client, { get: (target, property, receiver) => {
          if (property !== 'query') return Reflect.get(target, property, receiver);
          return (text: unknown, ...rest: unknown[]) => {
            if (!locked && typeof text === 'string' && text.includes('pg_advisory_xact_lock')) {
              locked = true;
              this.lockedOpen += 1;
              this.maxLockedOpen = Math.max(this.maxLockedOpen, this.lockedOpen);
            }
            return (target.query as any)(text, ...rest);
          };
        } });
        try { return await work(watched) } finally { if (locked) this.lockedOpen -= 1 }
      });
    };
  }

  reset(): void { this.total = 0; this.lockedOpen = 0; this.maxLockedOpen = 0 }
}

/** A real pooled client inside BEGIN/ROLLBACK-free transaction, recording each statement; optionally hides rowCount. */
class RecordingQueryable implements Queryable {
  readonly statements: string[] = [];

  constructor(private readonly client: PoolClient, private readonly hideRowCount = false) {}

  async query(text: string, params: any[] = []): Promise<{ rows: any[]; rowCount?: number | null }> {
    this.statements.push(text);
    const result = await this.client.query(text, params);
    return this.hideRowCount ? { rows: result.rows } : { rows: result.rows, rowCount: result.rowCount };
  }

  recounted(): boolean { return this.statements.some(sql => sql.includes('SET message_count = counts.n')) }
}

class ChatFixture {
  static readonly tab = 'a14-tab';
  static readonly backend = 'a14-backend';

  constructor(private readonly pool: Pool) {}

  static state(messages: Array<Record<string, unknown>>, remote?: Record<string, unknown>): ChatThreadState {
    return {
      thread: {
        id: ChatFixture.tab, title: 'A14 chat', backendThreadId: ChatFixture.backend,
        messages: messages.map(message => ({ kind: 'user', ...message })),
        ...(remote ? { remote } : {}),
      },
    } as unknown as ChatThreadState;
  }

  static message(id: string, createdAt: number, text: string, kind = 'user'): Record<string, unknown> {
    return { id, kind, createdAt, text };
  }

  /** Promote the placeholder header to a real, visible tab row linked to the backend thread (as a live chat tab is). */
  async promoteToLinkedTab(): Promise<void> {
    await this.pool.query(`UPDATE conversation_history SET source = 'chat-tab', hidden = FALSE WHERE id = $1`, [ChatFixture.tab]);
  }

  async transcript(): Promise<Array<{ id: string; text: string; position: number }>> {
    const { rows } = await this.pool.query(`
      SELECT id, payload->>'text' AS text, position FROM conversation_messages
      WHERE conversation_id = $1 AND deleted_at IS NULL AND payload IS NOT NULL ORDER BY position ASC, seq ASC`, [ChatFixture.tab]);
    return rows;
  }

  async headerVersion(): Promise<string> {
    const { rows: [row] } = await this.pool.query(`SELECT xmin::text || ':' || ctid::text AS version FROM conversation_history WHERE id = $1`, [ChatFixture.tab]);
    return row.version;
  }

  async messageCount(): Promise<number> {
    const { rows: [row] } = await this.pool.query(`SELECT message_count FROM conversation_history WHERE id = $1`, [ChatFixture.tab]);
    return Number(row.message_count);
  }

  async withTransaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const result = await work(client);
      await client.query('COMMIT');
      return result;
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release() }
  }
}

dbDescribe('ConversationThreadStore same-process write queue on real Postgres (A14 S1)', () => {
  const database = new TestDatabase();
  const probe = new TransactionConcurrencyProbe();
  let pool: Pool;
  let fixture: ChatFixture;
  let store: typeof import('../../../database/models/ConversationThreadStore');

  beforeAll(async() => {
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    process.env.PGOPTIONS = `-csearch_path=${ database.schema },public`;
    process.env.SULLA_DATABASE_POOL_MAX = '6';
    const { postgresClient } = await import('../../../database/PostgresClient');
    await postgresClient.initialize();
    // initialize() resets search_path on its first (only idle) connection; point it back at this spec's schema.
    await postgresClient.query(`SET search_path TO "${ database.schema }", public`);
    const original = postgresClient.transaction.bind(postgresClient) as any;
    vi.spyOn(postgresClient, 'transaction').mockImplementation(probe.wrap(original) as any);
    store = await import('../../../database/models/ConversationThreadStore');
    const { Pool: PgPool } = await import('pg');
    pool = new PgPool({ connectionString: database.appUrl(), max: 2 });
    fixture = new ChatFixture(pool);
  }, 60_000);

  afterAll(async() => {
    vi.restoreAllMocks();
    await pool?.end();
    const { postgresClient } = await import('../../../database/PostgresClient');
    await (postgresClient as any).pool?.end?.().catch(() => undefined);
    await database.dispose();
  });

  beforeEach(async() => {
    await pool.query(`DELETE FROM conversation_messages WHERE conversation_id = $1`, [ChatFixture.tab]);
    await pool.query(`DELETE FROM conversation_history WHERE id = $1 OR thread_id = $1`, [ChatFixture.tab]);
    probe.reset();
  });

  it('collapses a burst of snapshot saves into at most two transactions and stores the newest content', async() => {
    // risk: data accuracy + lock pile-up — a typing burst must not queue N full-thread rewrites, and the last text must win
    const { ConversationThreadStore } = store;
    const burst = Array.from({ length: 12 }, (_, i) => ConversationThreadStore.saveThreadState(ChatFixture.tab, ChatFixture.state([
      ChatFixture.message('q1', 1_000, 'question'),
      ChatFixture.message('a1', 2_000, `answer v${ i }`, 'sulla'),
    ])));
    const receipts = await Promise.all(burst);
    expect(new Set(receipts)).toEqual(new Set([ChatFixture.tab]));
    expect(probe.total).toBeLessThanOrEqual(2);
    expect(probe.maxLockedOpen).toBe(1);
    expect((await fixture.transcript()).map(row => [row.id, row.text])).toEqual([
      [`${ ChatFixture.tab }:q1`, 'question'],
      [`${ ChatFixture.tab }:a1`, 'answer v11'],
    ]);
  }, 60_000);

  it('collapses a remote-bound burst whose older snapshots carried a streaming row the store never writes', async() => {
    // risk: lock pile-up — remote threads drop streaming rows, so a finished stream must still let the burst collapse
    const { ConversationThreadStore } = store;
    const remote = { serverThreadId: 'srv-a14' };
    const saves = [
      ConversationThreadStore.saveThreadState(ChatFixture.tab, ChatFixture.state([ChatFixture.message('q1', 1_000, 'question')], remote)),
      ...Array.from({ length: 5 }, (_, i) => ConversationThreadStore.saveThreadState(ChatFixture.tab, ChatFixture.state([
        ChatFixture.message('q1', 1_000, 'question'),
        ChatFixture.message('live', 2_000, `partial ${ i }`, 'streaming'),
      ], remote))),
      ConversationThreadStore.saveThreadState(ChatFixture.tab, ChatFixture.state([
        ChatFixture.message('q1', 1_000, 'question'),
        ChatFixture.message('a1', 2_000, 'final answer', 'sulla'),
      ], remote)),
    ];
    await Promise.all(saves);
    expect(probe.total).toBeLessThanOrEqual(2);
    expect((await fixture.transcript()).map(row => [row.id, row.text])).toEqual([
      [`${ ChatFixture.tab }:q1`, 'question'],
      [`${ ChatFixture.tab }:a1`, 'final answer'],
    ]);
  }, 60_000);

  it('serialises agent appends with snapshot saves on one thread and loses or reorders no message', async() => {
    // risk: message loss/reorder + pool exhaustion — appendMessages used to bypass the per-thread FIFO
    const { ConversationThreadStore } = store;
    await ConversationThreadStore.saveThreadState(ChatFixture.tab, ChatFixture.state([ChatFixture.message('q1', 1_000, 'question')]));
    await fixture.promoteToLinkedTab();
    probe.reset();

    const writes: Array<Promise<unknown>> = [];
    for (let i = 0; i < 6; i++) {
      writes.push(ConversationThreadStore.appendMessages(ChatFixture.backend, [
        ChatFixture.message(`agent-${ i }`, 10_000 + i * 1_000, `agent reply ${ i }`, 'sulla'),
      ]));
      writes.push(ConversationThreadStore.saveThreadState(ChatFixture.tab, ChatFixture.state([
        ChatFixture.message('q1', 1_000, 'question'),
        ChatFixture.message(`user-${ i }`, 10_500 + i * 1_000, `user follow-up ${ i }`),
      ])));
    }
    await Promise.all(writes);

    const rows = await fixture.transcript();
    const expected = ['q1', ...Array.from({ length: 6 }, (_, i) => [`agent-${ i }`, `user-${ i }`]).flat()]
      .map(id => `${ ChatFixture.tab }:${ id }`);
    expect(rows.map(row => row.id)).toEqual(expected);
    expect(new Set(rows.map(row => row.position)).size).toBe(rows.length);
    // Every locked writer of this thread waited in Node: never two connections on the advisory lock at once.
    expect(probe.maxLockedOpen).toBe(1);
  }, 60_000);

  it('does not rewrite the thread header or recount when an identical snapshot is saved again', async() => {
    // risk: A14 slow-query regression — an unchanged re-save must not rewrite thread_state or rescan the transcript
    const { saveThreadStateWith } = store;
    const state = ChatFixture.state([ChatFixture.message('q1', 1_000, 'question'), ChatFixture.message('a1', 2_000, 'answer', 'sulla')]);
    await fixture.withTransaction(client => saveThreadStateWith(new RecordingQueryable(client), ChatFixture.tab, state));
    const before = await fixture.headerVersion();

    const resave = await fixture.withTransaction(async(client) => {
      const db = new RecordingQueryable(client);
      await saveThreadStateWith(db, ChatFixture.tab, structuredClone(state));
      return db;
    });

    expect(await fixture.headerVersion()).toBe(before);
    expect(resave.recounted()).toBe(false);
    expect(await fixture.messageCount()).toBe(2);
  }, 60_000);

  it('recounts the header when a message row was written', async() => {
    // risk: data accuracy — message_count / preview must move when a new message lands
    const { saveThreadStateWith } = store;
    await fixture.withTransaction(client => saveThreadStateWith(new RecordingQueryable(client), ChatFixture.tab,
      ChatFixture.state([ChatFixture.message('q1', 1_000, 'question')])));
    const db = await fixture.withTransaction(async(client) => {
      const recording = new RecordingQueryable(client);
      await saveThreadStateWith(recording, ChatFixture.tab, ChatFixture.state([
        ChatFixture.message('q1', 1_000, 'question'), ChatFixture.message('a1', 2_000, 'answer', 'sulla'),
      ]));
      return recording;
    });
    expect(db.recounted()).toBe(true);
    expect(await fixture.messageCount()).toBe(2);
  }, 60_000);

  it('recounts an unchanged save once the last recount is at least 10 minutes old, then not again', async() => {
    // risk: data accuracy — header drift must self-heal without rescanning on every unchanged save
    const { saveThreadStateWith, ConversationHeaderRecountSchedule } = store;
    let now = 5_000_000;
    const schedule = new ConversationHeaderRecountSchedule(10 * 60_000, 100, () => now);
    const state = ChatFixture.state([ChatFixture.message('q1', 1_000, 'question')]);
    const save = () => fixture.withTransaction(async(client) => {
      const recording = new RecordingQueryable(client);
      await saveThreadStateWith(recording, ChatFixture.tab, structuredClone(state), schedule);
      return recording.recounted();
    });
    expect(await save()).toBe(true); // a message row was written
    // Simulate incremental drift that only a full recount repairs.
    await pool.query('UPDATE conversation_history SET message_count = 99 WHERE id = $1', [ChatFixture.tab]);
    now += 10 * 60_000 - 1;
    expect(await save()).toBe(false);
    expect(await fixture.messageCount()).toBe(99);
    now += 1;
    expect(await save()).toBe(true);
    expect(await fixture.messageCount()).toBe(1);
    expect(await save()).toBe(false);
  }, 60_000);

  it('falls back to recounting when the driver does not report rowCount', async() => {
    // risk: data accuracy — an unknown write count must be treated as a change, never as "nothing written"
    const { saveThreadStateWith } = store;
    const state = ChatFixture.state([ChatFixture.message('q1', 1_000, 'question')]);
    await fixture.withTransaction(client => saveThreadStateWith(new RecordingQueryable(client), ChatFixture.tab, state));
    const db = await fixture.withTransaction(async(client) => {
      // Same content as the first save: only the missing rowCount can make this recount.
      const recording = new RecordingQueryable(client, true);
      await saveThreadStateWith(recording, ChatFixture.tab, structuredClone(state));
      return recording;
    });
    expect(db.recounted()).toBe(true);
    expect(await fixture.messageCount()).toBe(1);
  }, 60_000);
});
