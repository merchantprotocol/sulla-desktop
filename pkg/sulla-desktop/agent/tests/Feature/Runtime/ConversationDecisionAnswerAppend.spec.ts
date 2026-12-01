// SPDX-License-Identifier: GPL-2.0-or-later
import { randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Pool, PoolClient } from 'pg';
import {
  appendDecisionAnswerWith, deleteMessagesWith, deleteThreadStateWith, loadThreadStateWith, saveThreadStateWith,
} from '@pkg/agent/database/models/ConversationThreadStore';
import { TestDatabase } from '../../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : describe.skip;

dbDescribe('decision answer transcript append on migrated PostgreSQL', () => {
  const database = new TestDatabase();
  const prefix = `append-test-${randomUUID()}`;
  const answer = { decisionId: 'q', kind: 'user', text: 'Blue', createdAt: 1_795_000_000_000 } as const;
  let pool: Pool;

  class TranscriptFixture {
    constructor(readonly thread: string) {}

    async transaction<T>(work: (client: PoolClient) => Promise<T>): Promise<T> {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL lock_timeout = '5s'");
        const result = await work(client);
        await client.query('COMMIT');
        return result;
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally {
        client.release();
      }
    }

    save(messages = [{ id: 'before', kind: 'sulla', text: 'Previous turn' }], thread = this.thread) {
      return this.transaction(tx => saveThreadStateWith(tx, thread, { thread: { id: thread, messages } }));
    }

    append(entry = answer as Parameters<typeof appendDecisionAnswerWith>[2]) {
      return this.transaction(tx => appendDecisionAnswerWith(tx, this.thread, entry));
    }

    async rows(headerId = this.thread) {
      return (await pool.query(`
        SELECT position, payload, role, deleted_at FROM conversation_messages
        WHERE conversation_id = $1 ORDER BY position, seq
      `, [headerId])).rows;
    }
  }

  beforeAll(async() => {
    await database.initialize();
    const { Pool } = await import('pg');
    pool = new Pool({ connectionString: database.appUrl(), max: 4 });
  }, 60_000);

  afterAll(async() => {
    await pool?.query('DELETE FROM conversation_history WHERE id LIKE $1', [`${prefix}%`]);
    await pool?.end();
    await database.dispose();
  });

  it('rolls back the append and header refresh with the caller transaction', async() => {
    // risk: displaying a phantom answer before the settlement transaction commits
    const fixture = new TranscriptFixture(`${prefix}-rollback`);
    await fixture.save();
    const before = await fixture.rows();

    await expect(fixture.transaction(async(tx) => {
      expect(await appendDecisionAnswerWith(tx, fixture.thread, answer)).toBe('appended');
      const own = await loadThreadStateWith(tx, fixture.thread);
      expect(own?.thread.messages.map(m => m.id)).toEqual(['before', 'decision-answer:q']);
      expect(await fixture.rows()).toEqual(before);
      throw new Error('settlement failed');
    })).rejects.toThrow('settlement failed');

    expect(await fixture.rows()).toEqual(before);
    expect((await pool.query('SELECT message_count FROM conversation_history WHERE id = $1', [fixture.thread])).rows[0]?.message_count).toBe(1);
    await expect(fixture.append()).resolves.toBe('appended');
  });

  it('adopts the existing placeholder and serializes concurrent retries and an unrelated tab save', async() => {
    // risk: duplicate answer, lost concurrent history, stale snapshot overwrites, and ordering drift
    const fixture = new TranscriptFixture(`${prefix}-race`);
    const tab = `${prefix}-tab`;
    await fixture.save();
    await pool.query(`
      INSERT INTO conversation_history (id, thread_id, type, title, status, source)
      VALUES ($1, $2, 'chat', 'Actual tab', 'active', 'desktop')
    `, [tab, fixture.thread]);

    const [first, second] = await Promise.all([
      fixture.append(), fixture.append(),
      fixture.save([{ id: 'unrelated', kind: 'user', text: 'Unrelated' }], tab),
    ]);
    expect([first, second].sort()).toEqual(['appended', 'existing']);
    await expect(fixture.append({ ...answer, createdAt: answer.createdAt + 100 })).resolves.toBe('existing');
    await expect(fixture.append({ ...answer, text: 'Red' })).rejects.toThrow('Conflicting decision answer');
    const beforeStale = await fixture.rows(tab);
    const beforeState = (await pool.query('SELECT thread_state FROM conversation_history WHERE id = $1', [tab])).rows[0];
    await expect(fixture.append({ ...answer, decisionId: 'other', kind: 'notice' })).resolves.toBe('appended');
    expect((await pool.query('SELECT thread_state FROM conversation_history WHERE id = $1', [tab])).rows[0]).toEqual(beforeState);
    const afterOtherAnswer = await fixture.rows(tab);
    await fixture.save([{ id: 'decision-answer:q', kind: 'user', text: 'Stale renderer copy' }], tab);
    expect(await fixture.rows(tab)).toEqual(afterOtherAnswer);
    expect(await fixture.rows()).toEqual([]);
    expect(beforeStale[0]?.payload.id).toBe('before');
    // Adoption may preserve a pre-existing position tie between tab and
    // placeholder; the appended answer itself must occupy its own position.
    const answerPosition = beforeStale.find(row => row.payload.id === 'decision-answer:q')?.position;
    expect(beforeStale.filter(row => row.position === answerPosition)).toHaveLength(1);
    expect(answerPosition).toBeGreaterThan(beforeStale[0]?.position);
    expect(beforeStale.map(row => row.payload.id).sort()).toEqual(['before', 'decision-answer:q', 'unrelated']);
    expect(beforeStale.find(row => row.payload.id === 'decision-answer:q')).toMatchObject({
      role: 'user', payload: { id: 'decision-answer:q', kind: 'user', text: 'Blue', createdAt: answer.createdAt },
    });
    expect((await pool.query('SELECT title, thread_state FROM conversation_history WHERE id = $1', [tab])).rows[0])
      .toMatchObject({ title: 'Actual tab', thread_state: { thread: { id: tab, messages: [] } } });
  });

  it('does not create a missing header or revive a deleted header or message', async() => {
    // risk: a late answer silently re-creates a deleted thread or message
    const fixture = new TranscriptFixture(`${prefix}-deleted`);
    await expect(fixture.append()).resolves.toBe('unavailable');
    expect((await pool.query('SELECT id FROM conversation_history WHERE id = $1', [fixture.thread])).rowCount).toBe(0);
    await fixture.save();
    await fixture.append({ ...answer, kind: 'notice' });
    await fixture.transaction(tx => deleteMessagesWith(tx, fixture.thread, ['decision-answer:q']));
    const tombstone = (await fixture.rows()).find(row => row.payload.id === 'decision-answer:q');
    expect(tombstone).toMatchObject({ role: 'system', deleted_at: expect.any(Date) });
    await expect(fixture.append({ ...answer, kind: 'notice' })).resolves.toBe('unavailable');
    await expect(fixture.append({ ...answer, decisionId: 'next' })).resolves.toBe('appended');
    expect((await fixture.rows()).find(row => row.payload.id === 'decision-answer:q')).toEqual(tombstone);
    expect((await fixture.rows()).at(-1)).toMatchObject({ position: 2, payload: { id: 'decision-answer:next' } });
    await fixture.transaction(tx => deleteThreadStateWith(tx, fixture.thread));
    await expect(fixture.append({ ...answer, decisionId: 'after-clear' })).resolves.toBe('unavailable');

    await fixture.save();
    await pool.query('UPDATE conversation_history SET deleted_at = now() WHERE id = $1', [fixture.thread]);
    await expect(fixture.append({ ...answer, decisionId: 'after-delete' })).resolves.toBe('unavailable');
    expect((await fixture.rows()).map(row => row.payload.id)).toEqual(['before', 'decision-answer:q', 'decision-answer:next']);
  });
});
