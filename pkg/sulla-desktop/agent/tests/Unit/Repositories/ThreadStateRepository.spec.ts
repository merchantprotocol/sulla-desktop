// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import {
  FallbackThreadStateRepository,
  LogRecoveryThreadStateRepository,
  MemoryThreadStateRepository,
  RedisThreadStateRepository,
  type ThreadStateRepository,
} from '../../../app/Repositories/ThreadStateRepository';
import type { BaseThreadState } from '../../../nodes/Graph';

const state = (threadId: string, content: string): BaseThreadState => ({
  messages: [{ role: 'user', content, metadata: {} }], metadata: { threadId },
} as BaseThreadState);

const redisClient = () => {
  const values = new Map<string, string>();
  return {
    status: 'ready', ping: vi.fn(async() => 'PONG'),
    setex: vi.fn(async(key: string, _ttl: number, value: string) => { values.set(key, value); return 'OK'; }),
    get: vi.fn(async(key: string) => values.get(key) ?? null),
    del: vi.fn(async(key: string) => values.delete(key) ? 1 : 0),
  };
};

describe('ThreadStateRepository strategies', () => {
  // risk: duplicate replies after recovery — JSONL producer and input identity must survive reconstruction.
  it('keeps JSONL producer fields and still reads legacy records', async() => {
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-state-jsonl-'));
    const log = path.join(directory, 'conversation.jsonl');
    const nestedProducer = {
      producerKind: 'assistant_reply', runId: 'run-1', replyId: 'R', attempt: 1, streamId: 'stream-1', segment: 1,
    };
    const metadataProducer = {
      producerKind: 'assistant_reply', runId: 'run-2', replyId: 'R2', attempt: 1, streamId: 'stream-2', segment: 1,
    };
    const flatProducer = {
      producerKind: 'assistant_reply', runId: 'run-3', replyId: 'R3', attempt: 2, streamId: 'stream-3', segment: 1,
    };
    const records = [
      { type: 'message', role: 'assistant', content: 'partial', ts: '2026-12-09T01:00:00.000Z', id: 'assistant-a', producer: nestedProducer, disposition: 'interim' },
      { type: 'message', role: 'user', content: 'input', inputProducerId: 'user:input-1' },
      { type: 'message', role: 'assistant', content: 'metadata producer', id: 'assistant-metadata', metadata: { producer: metadataProducer } },
      { type: 'message', role: 'assistant', content: 'flat producer', id: 'assistant-flat', ...flatProducer, disposition: 'final' },
      { type: 'message', role: 'user', content: 'legacy without producer fields' },
    ];
    fs.writeFileSync(log, records.map(record => JSON.stringify(record)).join('\n'));

    try {
      const repository = new LogRecoveryThreadStateRepository({
        getByThread: async() => ({ id: 'conversation', log_file: log, channel_id: 'test-channel' } as any),
      }, () => 1234);
      const restored = await repository.load('thread-1');

      expect(restored?.messages[0]).toMatchObject({
        id: 'assistant-a', role: 'assistant', content: 'partial', producer: nestedProducer, disposition: 'interim',
      });
      expect(restored?.messages[1]).toMatchObject({ role: 'user', content: 'input', metadata: { inputProducerId: 'user:input-1' } });
      expect(restored?.messages[2]).toMatchObject({ id: 'assistant-metadata', producer: metadataProducer });
      expect(restored?.messages[3]).toMatchObject({ id: 'assistant-flat', producer: flatProducer, disposition: 'final' });
      expect(restored?.messages[4]).toMatchObject({ role: 'user', content: 'legacy without producer fields', metadata: { timestamp: 1234 } });
      expect(restored?.messages[4]).not.toHaveProperty('producer');
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
  });

  it('keeps memory repository instances isolated and returns deep copies', async() => {
    // risk: cross-agent thread leakage
    const first = new MemoryThreadStateRepository();
    const second = new MemoryThreadStateRepository();
    const saved = state('same-id', 'first');
    await first.save(saved);
    saved.messages[0].content = 'caller mutation';

    expect((await first.load('same-id'))?.messages[0].content).toBe('first');
    expect(await second.load('same-id')).toBeNull();
  });

  it('resolves the current Redis client after a reconnect replaces it', async() => {
    // risk: conversation loss after Redis reconnect
    const first = redisClient();
    const second = redisClient();
    let current = first;
    const source = { getClient: () => current };
    const repository = new RedisThreadStateRepository(source);

    expect(await repository.available()).toBe(true);
    current = second;
    expect(await repository.available()).toBe(true);

    expect(first.ping).toHaveBeenCalledTimes(1);
    expect(second.ping).toHaveBeenCalledTimes(1);
  });

  it('preserves Redis serialization, TTL, and delete behavior', async() => {
    // risk: thread data integrity
    const client = redisClient();
    const repository = new RedisThreadStateRepository({ getClient: () => client }, 42);
    await repository.save(state('redis-id', 'durable'));

    expect(client.setex).toHaveBeenCalledWith('sulla:threadstate:redis-id', 42, expect.any(String));
    expect((await repository.load('redis-id'))?.messages[0].content).toBe('durable');
    await repository.delete('redis-id');
    expect(await repository.load('redis-id')).toBeNull();
  });

  it('falls back to memory on Redis failure and uses recovery only after both caches miss', async() => {
    // risk: conversation loss during Redis outage
    const client = redisClient();
    client.setex.mockRejectedValueOnce(new Error('offline'));
    const redis = new RedisThreadStateRepository({ getClient: () => client });
    const memory = new MemoryThreadStateRepository();
    const recovery: ThreadStateRepository = {
      save: vi.fn(async() => undefined), delete: vi.fn(async() => undefined),
      load: vi.fn(async(threadId: string) => state(threadId, 'from-log')),
    };
    const repository = new FallbackThreadStateRepository(redis, memory, recovery, {
      log: vi.fn(), error: vi.fn(),
    });

    await repository.save(state('fallback-id', 'from-memory'));
    client.status = 'end';
    expect((await repository.load('fallback-id'))?.messages[0].content).toBe('from-memory');
    expect(recovery.load).not.toHaveBeenCalled();
    await repository.delete('fallback-id');
    expect((await repository.load('fallback-id'))?.messages[0].content).toBe('from-log');
  });
});
