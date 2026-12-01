// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// ThreadDbRestore with the real ChatController and RestoringThreadPersister; only the store is in memory.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(() => Promise.resolve()), on: vi.fn(), removeListener: vi.fn() } }));

import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { RestoringThreadPersister } from '@pkg/pages/chat/services/RestoringThreadPersister';
import { ThreadDbRestore } from '@pkg/pages/chat/services/ThreadDbRestore';
import { asMessageId, asThreadId } from '@pkg/pages/chat/types/chat';

import type { ThreadState } from '@pkg/pages/chat/models/Thread';

const ID = asThreadId('t-tab');

function storedThread(): ThreadState {
  const chat = new ChatController({ threadId: ID });
  chat.renameThread('Stored title');
  const { partialHistory: _partial, ...state } = chat.serialize();
  state.thread.messages = [{ id: asMessageId('m0'), kind: 'user', createdAt: 1, text: 'zero' } as any];
  return state;
}

function setup(load: () => Promise<ThreadState | null>, adopt?: (chat: ChatController, state: ThreadState) => void) {
  const saves: ThreadState[] = [];
  const store = { loadAsync: vi.fn(load), save: (state: ThreadState) => { saves.push(state) }, load: () => null, list: () => [], remove: () => undefined };
  const holder = new RestoringThreadPersister(store);
  const chat = new ChatController({ threadId: ID, persister: holder });
  const restore = new ThreadDbRestore({
    id: ID, chat, holder, store,
    adopt:   state => (adopt ?? ((c, s) => c.adoptRestoredState(s)))(chat, state),
    linkTab: () => undefined,
  });
  return { saves, chat, restore };
}

afterEach(() => { vi.useRealTimers() });

describe('ThreadDbRestore', () => {
  // risk: data integrity — a model the human picked during the read produced two identical saves.
  it('saves exactly once when the page re-applies a model picked during the read', async() => {
    const { saves, chat, restore } = setup(async() => storedThread(), (c, state) => {
      const pick = { model: c.model.value, providerId: 'p-live', agentId: null };
      c.adoptRestoredState(state);
      c.selectForChat(pick.model, pick.providerId, pick.agentId);
    });
    chat.selectForChat(chat.model.value, 'p-live', null);
    expect(saves).toHaveLength(0);
    await restore.run();
    expect(saves).toHaveLength(1);
    expect(saves[0].thread.providerId).toBe('p-live');
    expect(saves[0].thread.title).toBe('Stored title');
  });

  // risk: resource leak — a closed tab left the 30 s deadline timer running.
  it('clears its deadline timer when flushed', async() => {
    vi.useFakeTimers();
    const { restore } = setup(() => new Promise(() => undefined));
    const before = vi.getTimerCount();
    void restore.run();
    expect(vi.getTimerCount()).toBe(before + 1);
    restore.flush();
    expect(vi.getTimerCount()).toBe(before);
  });

  // risk: resource leak — a settled read left the deadline timer running.
  it('clears its deadline timer when the read settles', async() => {
    vi.useFakeTimers();
    const { restore } = setup(async() => null);
    const before = vi.getTimerCount();
    await restore.run();
    expect(vi.getTimerCount()).toBe(before);
    expect(restore.pending).toBe(false);
  });
});
