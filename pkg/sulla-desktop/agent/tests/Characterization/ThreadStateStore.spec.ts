// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { DeferredStallInput } from '../../app/Services/DeferredStallInput';
import { injectSteer } from '../../utils/steerChannel';
import type { BaseThreadState } from '../../nodes/Graph';

const boundary = vi.hoisted(() => {
  const redisValues = new Map<string, string>();
  const redis = {
    status: 'ready',
    ping: vi.fn(async() => 'PONG'),
    setex: vi.fn(async(key: string, _ttl: number, value: string) => {
      redisValues.set(key, value);
      return 'OK';
    }),
    get: vi.fn(async(key: string) => redisValues.get(key) ?? null),
    del: vi.fn(async(key: string) => redisValues.delete(key) ? 1 : 0),
  };

  return { getByThread: vi.fn(), readConversation: vi.fn(), redis, redisValues };
});

vi.mock('../../database/RedisClient', () => ({
  redisClient: { getClient: () => boundary.redis },
}));

vi.mock('../../database/models/ConversationHistoryModel', () => ({
  ConversationHistoryModel: { getByThread: boundary.getByThread },
}));

vi.mock('../../services/ConversationHistoryReader', () => ({
  ConversationHistoryReader: class {
    readConversation = boundary.readConversation;
  },
}));

const makeState = (threadId: string, content = 'hello'): BaseThreadState => ({
  messages: [{ role: 'user', content, metadata: {} }],
  metadata: { threadId },
} as BaseThreadState);

describe('ThreadStateStore characterization', () => {
  beforeEach(() => {
    boundary.redis.status = 'ready';
    boundary.redisValues.clear();
    vi.clearAllMocks();
    boundary.getByThread.mockResolvedValue(null);
    boundary.readConversation.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('saves a deep copy, loads it, and deletes both durable and fallback state', async() => {
    // risk: thread data integrity
    const store = await import('../../nodes/ThreadStateStore');
    const state = makeState('thread-crud');

    await store.saveThreadState(state);
    state.messages[0].content = 'mutated after save';

    expect((await store.loadThreadState('thread-crud'))?.messages[0].content).toBe('hello');
    await store.deleteThreadState('thread-crud');
    expect(await store.loadThreadState('thread-crud')).toBeNull();
  });

  it('keeps independent thread values isolated while Redis is unavailable', async() => {
    // risk: cross-thread data leakage
    boundary.redis.status = 'end';
    const store = await import('../../nodes/ThreadStateStore');

    await store.saveThreadState(makeState('thread-a', 'alpha'));
    await store.saveThreadState(makeState('thread-b', 'beta'));

    expect((await store.loadThreadState('thread-a'))?.messages[0].content).toBe('alpha');
    expect((await store.loadThreadState('thread-b'))?.messages[0].content).toBe('beta');
    await store.deleteThreadState('thread-a');
    await store.deleteThreadState('thread-b');
  });

  it('falls back after a Redis write failure and recovers that value while Redis remains down', async() => {
    // risk: thread data loss during infrastructure failure
    const store = await import('../../nodes/ThreadStateStore');
    boundary.redis.setex.mockRejectedValueOnce(new Error('redis down'));

    await store.saveThreadState(makeState('thread-fallback', 'preserved'));
    boundary.redis.status = 'end';

    expect((await store.loadThreadState('thread-fallback'))?.messages[0].content).toBe('preserved');
    await store.deleteThreadState('thread-fallback');
  });

  it('reconstructs messages from the stored Postgres transcript when caches miss', async() => {
    // risk: conversation recovery
    boundary.redis.status = 'end';
    boundary.getByThread.mockResolvedValue({
      id: 'conversation-1', channel_id: 'channel-1', log_file: null, last_summary: null, summary: 'summary',
    });
    boundary.readConversation.mockResolvedValue([
      {
        key: 't:1', source: 'transcript', threadId: 'thread-log', type: 'message', role: 'user', ts: '2026-11-04T00:00:00Z',
        event: { type: 'message', role: 'user', content: 'restored', ts: '2026-11-04T00:00:00Z' },
      },
      {
        key: 't:2', source: 'transcript', threadId: 'thread-log', type: 'tool', role: null, ts: null,
        event: { type: 'tool', content: 'ignored' },
      },
    ]);

    const store = await import('../../nodes/ThreadStateStore');
    const restored = await store.loadThreadState('thread-log');

    expect(boundary.readConversation).toHaveBeenCalledWith('thread-log', expect.objectContaining({ eventTypes: ['message'] }));
    expect(restored?.messages.map(message => message.content)).toEqual(['restored']);
    expect(restored?.metadata.threadId).toBe('thread-log');
  });
  it('never restores a pending stall steer, but restores unrelated and terminal input', async() => {
    // risk: a process restart can never validate the previous process's stall episode.
    const store = await import('../../nodes/ThreadStateStore');
    const state = makeState('thread-stall-restart', 'keep this history');
    injectSteer(state, {
      role: 'user', content: '', metadata: DeferredStallInput.metadata('parent', 'thread-stall-restart', [{
        jobId: 'running', taskIndex: 0, results: [], noticeKind: 'stall',
        stall: { childThread: 'child', baseline: 'previous-process' },
      }]),
    });
    injectSteer(state, {
      role: 'user', content: 'child returned normally',
      metadata: { source: 'sub_agent_completion', completionEntries: [{ jobId: 'completed', taskIndex: 0, results: [] }] },
    });
    await store.saveThreadState(state);
    expect(state.messages).toHaveLength(3);
    const restored = await store.loadThreadState('thread-stall-restart');
    expect(restored?.messages.map(message => message.content)).toEqual(['keep this history', 'child returned normally']);
    expect(restored?.messages[1].metadata?.steerPending).toBe(true);
    await store.deleteThreadState('thread-stall-restart');
  });

});
