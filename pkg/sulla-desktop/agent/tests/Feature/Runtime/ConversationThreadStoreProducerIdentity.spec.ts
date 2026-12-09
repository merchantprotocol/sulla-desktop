// SPDX-License-Identifier: GPL-2.0-or-later

import { randomUUID } from 'node:crypto';

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';

import { postgresClient } from '@pkg/agent/database/PostgresClient';
import { ConversationThreadStore } from '@pkg/agent/database/models/ConversationThreadStore';
import { PostgresClient } from '@pkg/agent/database/PostgresClient';
import type { ProducerIdentity } from '@pkg/agent/types/ProducerIdentity';
import { TestDatabase } from '../../Support/TestDatabase';

const dbDescribe = TestDatabase.available() ? describe : describe.skip;
const databaseUrlBefore = process.env.SULLA_DATABASE_URL;
const poolMaxBefore = process.env.SULLA_DATABASE_POOL_MAX;
const classifierBefore = (postgresClient as any).classifier;

dbDescribe('ConversationThreadStore producer metadata against real PostgreSQL', () => {
  const database = new TestDatabase();
  const threadIds: string[] = [];
  const client = new PostgresClient();

  beforeAll(async() => {
    await database.initialize();
    process.env.SULLA_DATABASE_URL = database.appUrl();
    process.env.SULLA_DATABASE_POOL_MAX = '1';
    await client.initialize();
    const pool = (client as any).pool;
    const realConnect = pool.connect.bind(pool);
    const schema = database.schema.replaceAll('"', '""');
    pool.connect = async() => {
      const pooledClient = await realConnect();
      await pooledClient.query(`SET search_path TO "${ schema }", public`);
      return pooledClient;
    };
    (postgresClient as any).classifier = null;
    vi.spyOn(postgresClient, 'transaction').mockImplementation((callback: any) => client.transaction(callback));
  }, 60_000);

  afterAll(async() => {
    if (threadIds.length) await database.query('DELETE FROM conversation_history WHERE id = ANY($1::text[])', [threadIds]).catch(() => undefined);
    vi.restoreAllMocks();
    await client.end();
    await database.dispose();
    if (databaseUrlBefore === undefined) delete process.env.SULLA_DATABASE_URL;
    else process.env.SULLA_DATABASE_URL = databaseUrlBefore;
    if (poolMaxBefore === undefined) delete process.env.SULLA_DATABASE_POOL_MAX;
    else process.env.SULLA_DATABASE_POOL_MAX = poolMaxBefore;
    (postgresClient as any).classifier = classifierBefore;
  }, 60_000);

  it('persists both streamed retry attempts, restores the superseded identity marker, and finds the reply in one repository call', async() => {
    // risk: durable duplicate replies — a cut-stream retry must remain auditable while only the replacement stays active.
    const threadId = `producer-${ randomUUID() }`;
    threadIds.push(threadId);
    const runId = `run-${ randomUUID() }`;
    const replyId = `reply-${ randomUUID() }`;
    const attemptOne: ProducerIdentity = {
      producerKind: 'assistant_reply', runId, replyId, attempt: 1, streamId: 'stream-attempt-one', segment: 0,
    };
    const attemptTwo: ProducerIdentity = {
      producerKind: 'assistant_reply', runId, replyId, attempt: 2, streamId: 'stream-attempt-two', segment: 0,
    };

    await ConversationThreadStore.saveThreadState(threadId, {
      thread: {
        id: threadId,
        title: 'Producer identity acceptance',
        messages: [
          {
            id: 'attempt-one', kind: 'sulla', text: 'Partial output before provider retry',
            producer: attemptOne, replyDisposition: 'interim', superseded: true, supersededBy: attemptTwo,
          },
          {
            id: 'attempt-two', kind: 'sulla', text: 'Successful replacement output',
            producer: attemptTwo, replyDisposition: 'final',
          },
        ],
      },
    });

    const persisted = await ConversationThreadStore.findRowsByReply(runId, replyId);
    expect(persisted).toHaveLength(2);
    expect(persisted.map(row => row.meta)).toEqual([
      { ...attemptOne, disposition: 'interim', supersededBy: attemptTwo, superseded: true },
      { ...attemptTwo, disposition: 'final' },
    ]);
    expect(persisted.map(row => row.payload.producer)).toEqual([attemptOne, attemptTwo]);
    expect(persisted[0]?.payload.supersededBy).toEqual(attemptTwo);

    const restored = await ConversationThreadStore.loadThreadState(threadId);
    const messages = restored?.thread.messages ?? [];
    expect(messages).toHaveLength(2);
    expect(messages.find((message: any) => message.producer?.attempt === 1)?.supersededBy).toEqual(attemptTwo);
    const active = messages.filter((message: any) => !message.supersededBy);
    expect(active).toHaveLength(1);
    expect(active[0].producer).toEqual(attemptTwo);
  }, 60_000);

  it('loads legacy payload rows with empty metadata unchanged', async() => {
    // risk: transcript compatibility — pre-identity rows must continue to restore without new required fields.
    const threadId = `legacy-producer-${ randomUUID() }`;
    threadIds.push(threadId);
    const legacyPayload = { id: 'legacy-message', kind: 'sulla', text: 'An older unannotated reply' };
    await ConversationThreadStore.saveThreadState(threadId, {
      thread: { id: threadId, title: 'Legacy producer identity row', messages: [] },
    });
    await database.query(`
      INSERT INTO conversation_messages (id, conversation_id, role, content, kind, position, payload)
      VALUES ($1, $2, 'assistant', $3, 'sulla', 0, $4::jsonb)
    `, [`${ threadId }:legacy-message`, threadId, legacyPayload.text, JSON.stringify(legacyPayload)]);

    const restored = await ConversationThreadStore.loadThreadState(threadId);
    expect(restored?.thread.messages).toEqual([legacyPayload]);
    const [legacyRow] = await database.query<{ meta: Record<string, unknown> }>(
      'SELECT meta FROM conversation_messages WHERE id = $1', [`${ threadId }:legacy-message`]);
    expect(legacyRow?.meta).toEqual({});
  }, 60_000);
});
