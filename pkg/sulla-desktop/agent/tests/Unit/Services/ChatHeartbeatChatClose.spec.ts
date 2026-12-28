// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeAll, describe, expect, it, vi } from 'vitest';

type Row = { id: string; thread_id: string; status?: string; archived?: boolean; title?: string };
const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => any>(), events: new Map<string, (...args: any[]) => any>(),
  archived: [] as string[], deleted: [] as string[], closed: [] as string[],
  rows: new Map<string, Row[]>(), byId: new Map<string, Row>(), cleared: [] as Row[],
}));
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {},
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => any) => { mocks.handlers.set(channel, handler) },
    on: (channel: string, handler: (...args: any[]) => any) => { mocks.events.set(channel, handler) },
  },
}));
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { query: async() => [] } }));
vi.mock('@pkg/agent/services/SullaLogger', async(importOriginal) => ({
  ...await importOriginal<object>(), getSullaLogger: () => ({ flushTranscript: async() => true }),
}));
vi.mock('@pkg/main/DatabaseReadGuard', () => ({ getDatabaseReadGuard: () => ({ run: (callback: () => unknown) => callback() }) }));
vi.mock('@pkg/main/mainEvents', () => ({ default: { emit: () => undefined, on: () => undefined } }));
vi.mock('@pkg/main/sync/syncQueue', () => ({ enqueueSyncOp: () => undefined }));
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({
  ConversationHistoryModel: {
    listByThread: async(threadId: string) => mocks.rows.get(threadId) ?? [{ id: `tab-${ threadId }`, thread_id: threadId }],
    getById: async(id: string) => mocks.byId.get(id) ?? ({ id, thread_id: id }),
    getByThread: async(threadId: string) => mocks.rows.get(threadId)?.[0] ?? null,
    closeConversation: async(id: string) => { mocks.closed.push(id) },
    clearHistory: async() => mocks.cleared,
    archiveConversation: async(id: string) => { mocks.archived.push(id) },
    deleteConversation: async(id: string) => { mocks.deleted.push(id) },
  },
}));
vi.mock('@pkg/agent/app/Providers/ChatHeartbeatServiceProvider', async(importOriginal) => {
  const actual = await importOriginal<typeof import('@pkg/agent/app/Providers/ChatHeartbeatServiceProvider')>();
  const { MemoryChatHeartbeatStore } = await import('../../Support/MemoryChatHeartbeatStore');
  const { MemoryHeartbeatStore } = await import('../../Support/MemoryHeartbeatStore');
  return {
    ...actual,
    chatHeartbeatProvider: new actual.ChatHeartbeatServiceProvider({
      jobChanges: { onJobChange: () => () => undefined },
      jobHeartbeats: new MemoryHeartbeatStore([]), records: new MemoryChatHeartbeatStore(),
      getJob: async() => undefined, hasRunningChildren: async() => false,
      taskForThread: async() => null, conversationForThread: async() => null,
    }),
  };
});

import { ChatHeartbeatServiceProvider, chatHeartbeatProvider } from '@pkg/agent/app/Providers/ChatHeartbeatServiceProvider';
import { initConversationHistoryIpc } from '@pkg/main/conversationHistoryIpc';
import { initThreadShelfIpc } from '@pkg/main/threadShelf';
import { MemoryChatHeartbeatStore } from '../../Support/MemoryChatHeartbeatStore';
import { MemoryHeartbeatStore } from '../../Support/MemoryHeartbeatStore';

describe('closing a chat ends its heartbeat', () => {
  beforeAll(() => { initThreadShelfIpc({} as any); initConversationHistoryIpc() });

  const on = (threadId: string) => chatHeartbeatProvider.scheduler().configure(threadId, { intervalMinutes: 5, setBy: 'human' },
    async() => ({ channel: 'sulla-desktop' }));

  // Story: closing, archiving or deleting a chat ends its heartbeat
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
  // Catches: an archived or deleted chat that keeps getting heartbeat wakes
  it.each([
    ['thread-shelf:archive-conversation', 'archived-chat'],
    ['thread-shelf:delete-conversation', 'deleted-chat'],
  ])('%s turns the chat heartbeat off with chat_closed', async(channel, threadId) => {
    await on(threadId);
    await on('bystander-chat');
    const result = await mocks.handlers.get(channel)!({}, threadId);
    expect(result).toMatchObject({ ok: true });
    expect(await chatHeartbeatProvider.scheduler().read(threadId)).toMatchObject({ enabled: false, stopReason: 'chat_closed' });
    expect(await chatHeartbeatProvider.scheduler().read('bystander-chat')).toMatchObject({ enabled: true });
  });

  // Story: closing, archiving or deleting a chat ends its heartbeat
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
  // Catches: a closed chat tab, or a chat removed by Clear history, that keeps getting heartbeat wakes
  it('closing a chat tab turns its heartbeat off with chat_closed', async() => {
    mocks.byId.set('tab-row-7', { id: 'tab-row-7', thread_id: 'tab-thread-7' });
    await on('tab-thread-7');
    await on('open-tab-thread');
    await mocks.events.get('conversation-history:close')!({}, 'tab-row-7');
    expect(mocks.closed).toContain('tab-row-7');
    await vi.waitFor(async() => expect(await chatHeartbeatProvider.scheduler().read('tab-thread-7'))
      .toMatchObject({ enabled: false, stopReason: 'chat_closed' }));
    expect(await chatHeartbeatProvider.scheduler().read('open-tab-thread')).toMatchObject({ enabled: true });
  });

  it.each([
    ['event', 'conversation-history:clear'],
    ['handler', 'conversation-history:clear-confirmed'],
  ])('clearing history (%s %s) turns off the heartbeats of the cleared chats', async(kind, channel) => {
    const thread = `cleared-${ channel }`;
    mocks.cleared = [{ id: `row-${ thread }`, thread_id: thread }];
    await on(thread);
    await on('kept-chat');
    const handler = (kind === 'event' ? mocks.events : mocks.handlers).get(channel);
    expect(handler, channel).toBeTypeOf('function');
    await handler!({}, undefined);
    await vi.waitFor(async() => expect(await chatHeartbeatProvider.scheduler().read(thread))
      .toMatchObject({ enabled: false, stopReason: 'chat_closed' }));
    expect(await chatHeartbeatProvider.scheduler().read('kept-chat')).toMatchObject({ enabled: true });
    mocks.cleared = [];
  });

  // Story: a heartbeat whose chat was closed while the app was down is off after restore
  // Asked: Dec 28, 2026 · Source: Jonathon in chat (heartbeat contracts epic)
  // Catches: a closed chat tab whose heartbeat comes back to life on the next app start
  it('on restore turns off heartbeats of chats whose every tab is closed, and keeps reopened ones', async() => {
    const records = new MemoryChatHeartbeatStore();
    const make = () => new ChatHeartbeatServiceProvider({
      jobChanges: { onJobChange: () => () => undefined },
      jobHeartbeats: new MemoryHeartbeatStore([]), records,
      getJob: async() => undefined, hasRunningChildren: async() => false, taskForThread: async() => null,
    });
    mocks.rows.set('closed-thread', [{ id: 'c1', thread_id: 'closed-thread', status: 'active' }]);
    mocks.rows.set('reopened-thread', [{ id: 'r1', thread_id: 'reopened-thread', status: 'active' }]);
    const first = make();
    for (const threadId of ['closed-thread', 'reopened-thread']) {
      await first.scheduler().configure(threadId, { intervalMinutes: 5, setBy: 'human' }, async() => ({ channel: 'sulla-desktop' }));
    }
    // While the app is down: one chat's only tab is closed; the other was closed then reopened as a new row.
    mocks.rows.set('closed-thread', [{ id: 'c1', thread_id: 'closed-thread', status: 'closed' }]);
    mocks.rows.set('reopened-thread', [
      { id: 'r1', thread_id: 'reopened-thread', status: 'closed' }, { id: 'r2', thread_id: 'reopened-thread', status: 'active' },
    ]);
    const restored = make();
    await restored.scheduler().hydrate();
    expect(await restored.scheduler().read('closed-thread')).toMatchObject({ enabled: false, stopReason: 'chat_closed' });
    expect(await restored.scheduler().read('reopened-thread')).toMatchObject({ enabled: true });
    mocks.rows.clear();
  });
});
