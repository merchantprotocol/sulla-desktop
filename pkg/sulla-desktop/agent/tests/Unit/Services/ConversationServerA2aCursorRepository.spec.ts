// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import {
  ConversationServerA2aCursorRepository,
  ConversationServerA2aDedupeRepository,
  ConversationServerA2aSkipLedgerRepository,
  ConversationServerA2aThreadLedgerRepository,
  type ConversationServerA2aCursorSettings,
} from '../../../services/ConversationServerA2aCursorRepository';

class MemoryCursorSettings implements ConversationServerA2aCursorSettings {
  readonly values = new Map<string, unknown>();
  async get(property: string, defaultValue: unknown = null): Promise<unknown> {
    return this.values.has(property) ? this.values.get(property) : defaultValue;
  }
  async set(property: string, value: unknown, cast?: string): Promise<void> {
    if (cast === 'json') this.values.set(property, JSON.parse(JSON.stringify(value)));
    else this.values.set(property, value);
  }
  async delete(property: string): Promise<void> { this.values.delete(property); }
  async getByPattern(pattern: string): Promise<Record<string, unknown>> {
    const prefix = pattern.split('*')[0];
    return Object.fromEntries([...this.values.entries()].filter(([key]) => key.startsWith(prefix)));
  }
}

describe('durable A2A repositories', () => {
  it('keeps cursor, bounded dedupe, per-thread mapping and skip ledger in independent persisted settings', async() => { // risk: duplicate delivery, lost thread continuity, or hidden poison-message loss after restart
    const settings = new MemoryCursorSettings();
    const cursors = new ConversationServerA2aCursorRepository(settings);
    const dedupe = new ConversationServerA2aDedupeRepository(settings, 2);
    const threads = new ConversationServerA2aThreadLedgerRepository(settings, () => 'generated-thread');
    const skips = new ConversationServerA2aSkipLedgerRepository(settings, 2);

    await cursors.initialize('server-a', 'channel-a', 0);
    await cursors.advance('server-a', 'channel-a', 3);
    await dedupe.remember('server-a', 'channel-a', 'cloud-1');
    await dedupe.remember('server-a', 'channel-a', 'cloud-2');
    await dedupe.remember('server-a', 'channel-a', 'cloud-3');
    const localThreadId = await threads.getOrCreateLocalThreadId('server-a', 'channel-a', 'root-a', 'agent-a');
    expect(await threads.getLocalThreadId('server-a', 'channel-a', 'root-a', 'agent-a')).toBe(localThreadId);
    expect(await threads.getLocalThreadId('server-a', 'channel-a', 'root-a', 'agent-b')).toBeUndefined();
    await threads.rememberLocalThreadParticipant('server-a', 'channel-a', {
      threadRootId: 'root-a', registrationId: 'registration-a', localAgentId: 'agent-a', localThreadId,
    });
    await skips.record('server-a', 'channel-a', { messageId: 'poison-1', seq: 4, reason: 'invalid sender', recordedAt: '2026-11-28T20:00:00.000Z' });
    await skips.record('server-a', 'channel-a', { messageId: 'poison-2', seq: 5, reason: 'invalid body', recordedAt: '2026-11-28T20:00:01.000Z' });
    await skips.record('server-a', 'channel-a', { messageId: 'poison-3', seq: 6, reason: 'oversized metadata', recordedAt: '2026-11-28T20:00:02.000Z' });

    const restoredCursor = new ConversationServerA2aCursorRepository(settings);
    const restoredDedupe = new ConversationServerA2aDedupeRepository(settings, 2);
    const restoredThreads = new ConversationServerA2aThreadLedgerRepository(settings, () => 'wrong-new-thread');
    const restoredSkips = new ConversationServerA2aSkipLedgerRepository(settings, 2);

    expect(await restoredCursor.load('server-a', 'channel-a')).toBe(3);
    expect(await restoredCursor.load('server-a', 'channel-b')).toBeNull();
    expect(await restoredDedupe.has('server-a', 'channel-a', 'cloud-1')).toBe(false);
    expect(await restoredDedupe.has('server-a', 'channel-a', 'cloud-3')).toBe(true);
    expect(await restoredThreads.getOrCreateLocalThreadId('server-a', 'channel-a', 'root-a', 'agent-a')).toBe('generated-thread');
    expect(await restoredThreads.localThreadParticipants('server-a', 'channel-a', 'root-a')).toEqual([{
      threadRootId: 'root-a', registrationId: 'registration-a', localAgentId: 'agent-a', localThreadId: 'generated-thread',
    }]);
    expect(await restoredSkips.list('server-a', 'channel-a')).toEqual([
      { messageId: 'poison-2', seq: 5, reason: 'invalid body', recordedAt: '2026-11-28T20:00:01.000Z' },
      { messageId: 'poison-3', seq: 6, reason: 'oversized metadata', recordedAt: '2026-11-28T20:00:02.000Z' },
    ]);
    expect([...settings.values.keys()].filter(key => key.includes('channel-a'))).toHaveLength(5);
  });

  it('keeps a separate local thread id per agent/root even if later binding attempts provide another chat', async() => { // risk: Cloud replies scatter across chats or enter the human's active thread
    const settings = new MemoryCursorSettings();
    let nextId = 0;
    const threads = new ConversationServerA2aThreadLedgerRepository(settings, () => `remote-thread-${ ++nextId }`);

    await expect(threads.getOrCreateLocalThreadId('server-1', 'channel-1', 'cloud-root', 'agent-a')).resolves.toBe('remote-thread-1');
    await expect(threads.bindLocalThreadId('server-1', 'channel-1', 'cloud-root', 'agent-a', 'human-current-chat')).resolves.toBe('remote-thread-1');
    await expect(threads.getOrCreateLocalThreadId('server-1', 'channel-1', 'cloud-root', 'agent-b')).resolves.toBe('remote-thread-2');
    await expect(threads.getOrCreateLocalThreadId('server-1', 'channel-1', 'another-root', 'agent-b')).resolves.toBe('remote-thread-3');
  });

  it('prunes the least-recently-used Cloud thread roots within each channel bound', async() => { // risk: unbounded A2A conversation metadata growth over time
    const settings = new MemoryCursorSettings();
    const legacyRootKey = 'conversationServersA2aThread:server-1:channel-1:legacy-root';
    await settings.set(legacyRootKey, { participants: [], localThreadIds: { 'agent-a': 'legacy-thread' } }, 'json');
    let nextId = 0;
    const threads = new ConversationServerA2aThreadLedgerRepository(settings, () => `bounded-thread-${ ++nextId }`, 2);

    await expect(threads.getOrCreateLocalThreadId('server-1', 'channel-1', 'root-a', 'agent-a')).resolves.toBe('bounded-thread-1');
    await expect(threads.getOrCreateLocalThreadId('server-1', 'channel-1', 'root-b', 'agent-a')).resolves.toBe('bounded-thread-2');
    expect(settings.values.has(legacyRootKey)).toBe(false);
    await expect(threads.getOrCreateLocalThreadId('server-1', 'channel-1', 'root-a', 'agent-a')).resolves.toBe('bounded-thread-1');
    await expect(threads.getOrCreateLocalThreadId('server-1', 'channel-1', 'root-c', 'agent-a')).resolves.toBe('bounded-thread-3');

    expect(await threads.localThreadParticipants('server-1', 'channel-1', 'root-b')).toEqual([]);
    await expect(threads.getOrCreateLocalThreadId('server-1', 'channel-1', 'root-b', 'agent-a')).resolves.toBe('bounded-thread-4');
  });

  it('serializes concurrent thread creation and returns the same durable local thread id', async() => { // risk: a sender echo and catch-up race creates two chat threads for one Cloud conversation
    const settings = new MemoryCursorSettings();
    let nextId = 0;
    const threads = new ConversationServerA2aThreadLedgerRepository(settings, () => `thread-${ ++nextId }`);

    const threadIds = await Promise.all(Array.from({ length: 4 }, () => threads.getOrCreateLocalThreadId('server-1', 'channel-1', 'root-1', 'agent-a')));

    expect(threadIds).toEqual(['thread-1', 'thread-1', 'thread-1', 'thread-1']);
    expect(nextId).toBe(1);
  });
});
