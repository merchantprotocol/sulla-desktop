// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeAll, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({ handlers: new Map<string, (...args: any[]) => any>(), archived: [] as string[], deleted: [] as string[] }));
vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => 'test', isPackaged: false }, safeStorage: {},
  ipcMain: { handle: (channel: string, handler: (...args: any[]) => any) => { mocks.handlers.set(channel, handler) } },
}));
vi.mock('@pkg/main/SleepPreventionService', () => ({ acquireChatActivity: vi.fn(), releaseChatActivity: vi.fn() }));
vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({
  ConversationHistoryModel: {
    listByThread: async(threadId: string) => [{ id: `tab-${ threadId }`, thread_id: threadId }],
    getById: async(id: string) => ({ id, thread_id: id }),
    getByThread: async() => null,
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

import { chatHeartbeatProvider } from '@pkg/agent/app/Providers/ChatHeartbeatServiceProvider';
import { initThreadShelfIpc } from '@pkg/main/threadShelf';

describe('closing a chat ends its heartbeat', () => {
  beforeAll(() => { initThreadShelfIpc({} as any) });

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
});
