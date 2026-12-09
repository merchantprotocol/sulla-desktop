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

dbDescribe('ConversationThreadStore producer identity against real PostgreSQL', () => {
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

  it('stores replayed retry ids as one producer row and restores the latest attempt payload', async() => {
    // risk: durable duplicate replies — restart/replay must not leave both message ids in the transcript.
    const threadId = `producer-replay-${ randomUUID() }`;
    threadIds.push(threadId);
    const runId = `run-${ randomUUID() }`;
    const replyId = `reply-${ randomUUID() }`;
    const producerId = `${ replyId }:s0`;
    const attemptOne: ProducerIdentity = {
      producerKind: 'assistant_reply', runId, replyId, attempt: 1, streamId: 'replay-stream-one', segment: 0,
    };
    const attemptTwo: ProducerIdentity = {
      producerKind: 'assistant_reply', runId, replyId, attempt: 2, streamId: 'replay-stream-two', segment: 0,
    };

    await ConversationThreadStore.saveThreadState(threadId, {
      thread: { id: threadId, title: 'Producer replay', messages: [
        { id: 'replay-attempt-one', kind: 'sulla', text: 'Partial attempt', producer: attemptOne, replyDisposition: 'interim' },
      ] },
    });
    await ConversationThreadStore.saveThreadState(threadId, {
      thread: { id: threadId, title: 'Producer replay', messages: [
        { id: 'replay-attempt-two', kind: 'sulla', text: 'Latest attempt payload', producer: attemptTwo, replyDisposition: 'final' },
      ] },
    });
    await ConversationThreadStore.saveThreadState(threadId, {
      thread: { id: threadId, title: 'Producer replay', messages: [
        { id: 'replay-stale-attempt-one', kind: 'sulla', text: 'Stale replay must not win', producer: attemptOne, replyDisposition: 'interim' },
      ] },
    });

    const rows = await database.query<{ id: string; producer_id: string; meta: Record<string, unknown>; payload: any }>(`
      SELECT id, producer_id, meta, payload FROM conversation_messages
      WHERE conversation_id = $1 AND producer_id = $2 AND deleted_at IS NULL
    `, [threadId, producerId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.meta).toMatchObject({ ...attemptTwo, disposition: 'final' });
    expect(rows[0]?.payload).toMatchObject({ id: 'replay-attempt-two', text: 'Latest attempt payload', producer: attemptTwo });

    const restored = await ConversationThreadStore.loadThreadState(threadId);
    expect(restored?.thread.messages).toHaveLength(1);
    expect(restored?.thread.messages[0]).toMatchObject({ id: 'replay-attempt-two', text: 'Latest attempt payload', producer: attemptTwo });
  }, 60_000);

  it('prefers a final payload over an interim payload for the same attempt', async() => {
    // risk: reply completeness — an interim snapshot from an attempt must not replace that attempt's final output.
    const threadId = `producer-final-over-interim-${ randomUUID() }`;
    threadIds.push(threadId);
    const producer: ProducerIdentity = {
      producerKind: 'assistant_reply', runId: `run-${ randomUUID() }`, replyId: `reply-${ randomUUID() }`,
      attempt: 1, streamId: 'same-attempt-stream', segment: 0,
    };
    await ConversationThreadStore.saveThreadState(threadId, {
      thread: { id: threadId, title: 'Final over interim', messages: [
        { id: 'interim-message', kind: 'sulla', text: 'Interim answer', producer, replyDisposition: 'interim' },
      ] },
    });
    await ConversationThreadStore.saveThreadState(threadId, {
      thread: { id: threadId, title: 'Final over interim', messages: [
        { id: 'final-message', kind: 'sulla', text: 'Final answer', producer, replyDisposition: 'final' },
      ] },
    });

    const rows = await database.query<{ payload: any; meta: Record<string, unknown> }>(`
      SELECT payload, meta FROM conversation_messages
      WHERE conversation_id = $1 AND producer_id = $2 AND deleted_at IS NULL
    `, [threadId, `${ producer.replyId }:s${ producer.segment }`]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ id: 'final-message', text: 'Final answer' });
    expect(rows[0]?.meta).toMatchObject({ disposition: 'final' });
  }, 60_000);

  it('scopes identical producer keys to separate conversations', async() => {
    // risk: tenant/thread isolation — producer ids are unique only within their conversation.
    const threadIdsInCase = [`producer-scope-a-${ randomUUID() }`, `producer-scope-b-${ randomUUID() }`];
    threadIds.push(...threadIdsInCase);
    const producer: ProducerIdentity = {
      producerKind: 'assistant_reply', runId: `run-${ randomUUID() }`, replyId: `reply-${ randomUUID() }`,
      attempt: 1, streamId: 'shared-key-stream', segment: 0,
    };
    for (const [index, threadId] of threadIdsInCase.entries()) {
      await ConversationThreadStore.saveThreadState(threadId, {
        thread: { id: threadId, title: 'Producer scope', messages: [
          { id: `scope-message-${ index }`, kind: 'sulla', text: `Conversation ${ index }`, producer },
        ] },
      });
    }

    const rows = await database.query<{ conversation_id: string }>(`
      SELECT conversation_id FROM conversation_messages
      WHERE producer_id = $1 AND deleted_at IS NULL ORDER BY conversation_id
    `, [`${ producer.replyId }:s${ producer.segment }`]);
    expect(rows.map(row => row.conversation_id).sort()).toEqual([...threadIdsInCase].sort());
  }, 60_000);

  it('keeps legacy messages without producer metadata on the id-based path', async() => {
    // risk: transcript compatibility — existing unannotated payloads remain readable and have no inferred identity.
    const threadId = `legacy-producer-${ randomUUID() }`;
    threadIds.push(threadId);
    const legacyPayload = { id: 'legacy-message', kind: 'sulla', text: 'An older unannotated reply' };
    await ConversationThreadStore.saveThreadState(threadId, {
      thread: { id: threadId, title: 'Legacy producer identity row', messages: [legacyPayload] },
    });

    const [legacyRow] = await database.query<{ producer_id: string | null; meta: Record<string, unknown> }>(
      'SELECT producer_id, meta FROM conversation_messages WHERE conversation_id = $1', [threadId]);
    expect(legacyRow?.producer_id).toBeNull();
    expect(legacyRow?.meta).toEqual({});
    const restored = await ConversationThreadStore.loadThreadState(threadId);
    expect(restored?.thread.messages).toEqual([legacyPayload]);
  }, 60_000);

  it('upserts repeated inputProducerIds with different message ids', async() => {
    // risk: duplicate user/inbox/completion inputs — replaying a durable input must update its original row.
    const threadId = `input-producer-${ randomUUID() }`;
    threadIds.push(threadId);
    const inputProducerId = `user:${ randomUUID() }`;
    await ConversationThreadStore.saveThreadState(threadId, {
      thread: { id: threadId, title: 'Input replay', messages: [
        { id: 'input-first-id', kind: 'user', text: 'First input attempt', metadata: { inputProducerId } },
      ] },
    });
    await ConversationThreadStore.saveThreadState(threadId, {
      thread: { id: threadId, title: 'Input replay', messages: [
        { id: 'input-replayed-id', kind: 'user', text: 'Replayed input payload', metadata: { inputProducerId } },
      ] },
    });

    const rows = await database.query<{ payload: any }>(`
      SELECT payload FROM conversation_messages
      WHERE conversation_id = $1 AND producer_id = $2 AND deleted_at IS NULL
    `, [threadId, inputProducerId]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.payload).toMatchObject({ id: 'input-replayed-id', text: 'Replayed input payload', metadata: { inputProducerId } });
    const restored = await ConversationThreadStore.loadThreadState(threadId);
    expect(restored?.thread.messages).toHaveLength(1);
    expect(restored?.thread.messages[0]).toMatchObject({ id: 'input-replayed-id', text: 'Replayed input payload' });
  }, 60_000);

  it('folds superseded attempts into the winning row metadata', async() => {
    // risk: streamed retries — obsolete partial attempts must not load as additional message rows.
    const threadId = `producer-superseded-${ randomUUID() }`;
    threadIds.push(threadId);
    const runId = `run-${ randomUUID() }`;
    const replyId = `reply-${ randomUUID() }`;
    const superseded: ProducerIdentity = {
      producerKind: 'assistant_reply', runId, replyId, attempt: 1, streamId: 'superseded-stream', segment: 0,
    };
    const winner: ProducerIdentity = {
      producerKind: 'assistant_reply', runId, replyId, attempt: 2, streamId: 'winning-stream', segment: 0,
    };

    await ConversationThreadStore.saveThreadState(threadId, {
      thread: { id: threadId, title: 'Superseded retry', messages: [
        { id: 'superseded-message', kind: 'sulla', text: 'Do not persist as a row', producer: superseded, replyDisposition: 'interim', superseded: true },
        { id: 'winning-message', kind: 'sulla', text: 'Only active payload', producer: winner, replyDisposition: 'final' },
      ] },
    });

    const rows = await database.query<{ meta: Record<string, any>; payload: any }>(`
      SELECT meta, payload FROM conversation_messages
      WHERE conversation_id = $1 AND producer_id = $2 AND deleted_at IS NULL
    `, [threadId, `${ replyId }:s0`]);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.meta).toMatchObject({ ...winner, disposition: 'final', supersededAttempts: [{ attempt: 1, streamId: 'superseded-stream' }] });
    expect(rows[0]?.payload).toMatchObject({ id: 'winning-message', text: 'Only active payload' });
    const restored = await ConversationThreadStore.loadThreadState(threadId);
    expect(restored?.thread.messages).toHaveLength(1);
    expect(restored?.thread.messages[0]?.id).toBe('winning-message');
  }, 60_000);
});
