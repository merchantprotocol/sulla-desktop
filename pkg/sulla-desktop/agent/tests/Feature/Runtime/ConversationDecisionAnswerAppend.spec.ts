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

    let appends: string[] | undefined;
    await fixture.transaction(tx => saveThreadStateWith({
      async query(sql, params) {
        if (!appends && sql.includes('FOR UPDATE') && params?.[0] === tab) {
          // Both retries run after the tab save's lookup but before its lock.
          // Adoption fills the tab snapshot with the placeholder's UI ID.
          appends = await Promise.all([fixture.append(), fixture.append()]);
        }
        return tx.query(sql, params);
      },
    }, tab, { thread: { id: tab, messages: [{ id: 'unrelated', kind: 'user', text: 'Unrelated' }] } }));
    expect(appends?.sort()).toEqual(['appended', 'existing']);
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

  it('resolves and adopts a JSON-only link through append, alias reads, and rollback of a thread clear', async() => {
    // risk: a committed answer lands outside the transcript or survives a committed clear
    const fixture = new TranscriptFixture(`${prefix}-json`);
    const tab = `${fixture.thread}-tab`;
    await fixture.save();
    await pool.query(`
      INSERT INTO conversation_history (id, type, source, thread_state)
      VALUES ($1, 'chat', 'desktop', $2::jsonb)
    `, [tab, JSON.stringify({ thread: { id: tab, backendThreadId: fixture.thread, messages: [] } })]);
    await expect(fixture.append()).resolves.toBe('appended');
    expect(await fixture.rows()).toEqual([]);
    const load = (key: string) => fixture.transaction(tx => loadThreadStateWith(tx, key));
    expect((await load(fixture.thread))?.thread.messages.map(m => m.id)).toEqual(['before', 'decision-answer:q']);
    expect(await load(tab)).toEqual(await load(fixture.thread));

    await expect(fixture.transaction(async(tx) => {
      await deleteThreadStateWith(tx, fixture.thread);
      expect(await loadThreadStateWith(tx, tab)).toBeNull();
      throw new Error('clear cancelled');
    })).rejects.toThrow('clear cancelled');
    expect((await load(tab))?.thread.messages).toHaveLength(2);
    await fixture.transaction(tx => deleteThreadStateWith(tx, fixture.thread));
    expect(await load(tab)).toBeNull();
    await expect(fixture.append()).resolves.toBe('unavailable');
  });

  it.each(['contradictory', 'ambiguous'] as const)('fails closed on %s bindings instead of mutating any candidate', async(mode) => {
    // risk: answers leak into a different conversation or deletes erase the wrong chat
    const fixture = new TranscriptFixture(`${prefix}-${mode}`);
    const tab = `${fixture.thread}-tab`;
    await fixture.save();
    const binding = mode === 'contradictory' ? `${fixture.thread}-other-owner` : fixture.thread;
    await pool.query(`
      INSERT INTO conversation_history (id, thread_id, type, source, thread_state)
      VALUES ($1, $2, 'chat', 'desktop', $3::jsonb)
    `, [tab, fixture.thread, JSON.stringify({ thread: { id: tab, backendThreadId: binding, messages: [] } })]);
    if (mode === 'ambiguous') {
      await pool.query(`
        INSERT INTO conversation_history (id, thread_id, type, source)
        VALUES ($1, $2, 'chat', 'desktop')
      `, [`${tab}-second`, fixture.thread]);
    }
    const before = await fixture.rows();
    await expect(fixture.append()).resolves.toBe('unavailable');
    await fixture.transaction(async(tx) => {
      expect(await loadThreadStateWith(tx, fixture.thread)).toBeNull();
      await deleteMessagesWith(tx, fixture.thread, ['before']);
      await deleteThreadStateWith(tx, fixture.thread);
    });
    expect(await fixture.rows()).toEqual(before);
    expect(await fixture.rows(tab)).toEqual([]);
  });

  it.each(['unbound-tab', 'lone-placeholder'] as const)('keeps an explicitly bound placeholder private from an unproven alias (%s)', async(shape) => {
    // risk: an empty tab binding lets a renderer alias read, claim, or erase another backend's transcript
    const alias = new TranscriptFixture(`${prefix}-unproven-${shape}`);
    const backend = new TranscriptFixture(`${alias.thread}-backend`);
    const tab = `${alias.thread}-tab`;
    await alias.transaction(tx => saveThreadStateWith(tx, alias.thread, {
      thread: { id: alias.thread, backendThreadId: backend.thread, messages: [{ id: 'private', kind: 'user', text: 'Backend history' }] },
    }));
    if (shape === 'unbound-tab') {
      await pool.query(`
        INSERT INTO conversation_history (id, thread_id, type, source)
        VALUES ($1, $2, 'chat', 'desktop')
      `, [tab, alias.thread]);
    }
    const before = await alias.rows();
    const headers = async() => (await pool.query(`
      SELECT id, thread_state FROM conversation_history WHERE id IN ($1, $2) ORDER BY id
    `, [alias.thread, tab])).rows;
    const beforeHeaders = await headers();

    await expect(alias.append()).resolves.toBe('unavailable');
    for (const key of shape === 'unbound-tab' ? [alias.thread, tab] : [alias.thread]) {
      await alias.transaction(async(tx) => {
        expect(await loadThreadStateWith(tx, key)).toBeNull();
        await deleteMessagesWith(tx, key, ['private']);
        await deleteThreadStateWith(tx, key);
      });
    }
    expect(await headers()).toEqual(beforeHeaders);
    expect(await alias.rows()).toEqual(before);
    expect(await alias.rows(tab)).toEqual([]);

    if (shape === 'unbound-tab') {
      await pool.query('UPDATE conversation_history SET thread_state = $2::jsonb WHERE id = $1', [
        tab, JSON.stringify({ thread: { id: alias.thread, backendThreadId: backend.thread, messages: [] } }),
      ]);
      // Exact agreement authorizes renderer reads, but only B may append.
      const state = await alias.transaction(tx => loadThreadStateWith(tx, alias.thread));
      expect(state?.thread.messages.map(message => message.id)).toEqual(['private']);
      await expect(alias.append()).resolves.toBe('unavailable');
    }
    await expect(backend.append()).resolves.toBe('appended');
    const target = shape === 'unbound-tab' ? tab : alias.thread;
    expect((await alias.rows(target)).map(row => row.payload.id)).toEqual(['private', 'decision-answer:q']);
    if (shape === 'unbound-tab') {
      expect(await alias.rows()).toEqual([]);
      await alias.transaction(tx => deleteMessagesWith(tx, alias.thread, ['decision-answer:q']));
      expect((await alias.rows(tab)).at(-1)?.deleted_at).toEqual(expect.any(Date));
      await expect(backend.append()).resolves.toBe('unavailable');
    }
  });

  it('revalidates ownership after a relink between lookup and the row lock', async() => {
    // risk: a decision leaks into a tab that switched to a different backend thread
    const fixture = new TranscriptFixture(`${prefix}-relink`);
    const tab = `${fixture.thread}-tab`;
    await pool.query(`
      INSERT INTO conversation_history (id, thread_id, type, source)
      VALUES ($1, $2, 'chat', 'desktop')
    `, [tab, fixture.thread]);
    await fixture.save(undefined, tab);
    const before = await fixture.rows(tab);
    let relinked = false;
    await expect(fixture.transaction(tx => appendDecisionAnswerWith({
      async query(sql, params) {
        if (!relinked && sql.includes('FOR UPDATE') && params?.[0] === tab) {
          await pool.query('UPDATE conversation_history SET thread_id = $2 WHERE id = $1', [tab, `${fixture.thread}-new`]);
          relinked = true;
        }
        return tx.query(sql, params);
      },
    }, fixture.thread, answer))).resolves.toBe('unavailable');
    expect(relinked).toBe(true);
    expect(await fixture.rows(tab)).toEqual(before);
  });

  it.each(['explicit', 'cache'] as const)('tombstones an adopted answer via the tab alias (%s)', async(mode) => {
    // risk: an explicit removal is ignored, or a stale save/retry resurrects it
    const fixture = new TranscriptFixture(`${prefix}-alias-${mode}`);
    const tab = `${fixture.thread}-tab`;
    const outside = new TranscriptFixture(`${fixture.thread}-outside`);
    await fixture.save();
    await outside.save();
    await fixture.append();
    await outside.append();
    await pool.query(`
      INSERT INTO conversation_history (id, thread_id, type, source)
      VALUES ($1, $2, 'chat', 'desktop')
    `, [tab, fixture.thread]);

    if (mode === 'explicit') {
      await fixture.transaction(tx => deleteMessagesWith(tx, tab, ['decision-answer:q']));
    } else {
      await fixture.transaction(tx => saveThreadStateWith(tx, tab, {
        thread: { id: tab, messages: [{ id: 'decision-answer:q', kind: 'user', text: 'Stale cache' }],
          remote: { removedFromCache: ['decision-answer:q'] } },
      }));
    }
    const savedAnswer = (await fixture.rows(tab)).find(row => row.payload.id === 'decision-answer:q');
    expect(savedAnswer).toMatchObject({ position: 1, deleted_at: expect.any(Date), payload: { text: 'Blue' } });
    expect((await outside.rows()).at(-1)?.deleted_at).toBeNull();
    await fixture.save([{ id: 'decision-answer:q', kind: 'user', text: 'Stale renderer copy' }], tab);
    await expect(fixture.append()).resolves.toBe('unavailable');
    expect((await fixture.rows(tab)).find(row => row.payload.id === 'decision-answer:q')).toEqual(savedAnswer);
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
