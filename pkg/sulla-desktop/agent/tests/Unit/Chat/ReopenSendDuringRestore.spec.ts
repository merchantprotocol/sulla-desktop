// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Epic D Round 2 (R5): a message sent while a reopened chat is still restoring lands after the existing timeline and is never lost.
// Real ChatController and RestoringThreadPersister; only the store is in memory.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(() => Promise.resolve()), on: vi.fn(), removeListener: vi.fn() } }));

import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { RestoringThreadPersister } from '@pkg/pages/chat/services/RestoringThreadPersister';
import { ThreadDbRestore } from '@pkg/pages/chat/services/ThreadDbRestore';
import { asMessageId, asThreadId } from '@pkg/pages/chat/types/chat';

import type { ThreadState } from '@pkg/pages/chat/models/Thread';

const ID = asThreadId('t-tab');
const OPUS = { id: 'claude-opus-5-5', name: 'opus-5.5', tier: 'hosted' as const, ctx: '' };

function storedThread(): ThreadState {
  const chat = new ChatController({ threadId: ID });
  chat.renameThread('Stored title');
  chat.selectForChat(OPUS, 'p-stored', 'a-stored');
  const { partialHistory: _partial, settingsPatch: _patch, ...state } = chat.serialize();
  state.thread.messages = [{ id: asMessageId('m0'), kind: 'user', createdAt: 1, text: 'zero' } as any];
  return state;
}

function setup(load: () => Promise<ThreadState | null>, adopt?: (chat: ChatController, state: ThreadState) => void) {
  const saves: ThreadState[] = [];
  const store = {
    loadPageAsync: vi.fn(async() => {
      const state = await load();
      return state ? { state, page: { hasMore: state.partialHistory === true, cursor: null } } : null;
    }),
    save: vi.fn(),
    saveDelta: (delta: any, acknowledge: () => void) => {
      const observed = { ...delta.cacheState, ...delta.state, thread: { ...delta.cacheState.thread, ...delta.state.thread, messages: [...delta.messages] } };
      saves.push(observed);
      acknowledge();
    },
    flushThread: vi.fn(),
    load: vi.fn(() => null),
    list: vi.fn(() => []),
    remove: vi.fn(),
  };
  const holder = new RestoringThreadPersister(store);
  const chat = new ChatController({ threadId: ID, persister: holder });
  const restore = new ThreadDbRestore({
    id: ID, chat, holder, store,
    adopt:   (state, _page) => (adopt ?? ((c, s) => c.adoptRestoredState(s)))(chat, state),
    linkTab: () => undefined,
  });
  const run = restore.run.bind(restore);
  vi.spyOn(restore, 'run').mockImplementation(async() => { await run(); chat.flushPersistence() });
  return { saves, chat, restore };
}

afterEach(() => { vi.useRealTimers() });

const T0 = 1_765_000_000_000;
const user = (id: string, createdAt: number) => ({ id: asMessageId(id), kind: 'user', createdAt, text: id }) as any;
const ids = (messages: readonly { id: unknown }[]) => messages.map(message => String(message.id));

function storedTimeline(): ThreadState {
  const state = storedThread();
  state.thread.messages = [user('u1', T0), { id: asMessageId('s1'), kind: 'sulla', createdAt: T0 + 1000, text: 's1' } as any, user('u2', T0 + 2000)];
  return state;
}

describe('a message sent while the reopened chat is still restoring', () => {
  // Story: Jonathon types into a reopened chat before it finishes loading and his message shows up after the existing chat
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R5)
  // Catches: the restored history replacing the new message, or placing it above older messages
  it('appears after the restored history and is saved', async() => {
    let deliver!: () => void;
    const { chat, restore, saves } = setup(() => new Promise(resolve => { deliver = () => resolve(storedTimeline()) }));
    const running = restore.run();
    chat.appendMessage(user('sent-during-restore', T0 + 60_000));
    deliver();
    await running;

    expect(ids(chat.thread.value.messages)).toEqual(['u1', 's1', 'u2', 'sent-during-restore']);
    expect(ids(saves.at(-1)!.thread.messages)).toContain('sent-during-restore');
  });

  // Story: Jonathon sends a message and closes the tab before the restore finishes; the message is still saved
  // Asked: 2026-12-15 8:56 PM PT · Source: CHAT-REOPEN-ORDER-BRIEF.md (R5, flush race)
  // Catches: flush() discarding a genuinely new post-reopen message along with the stale cached rows
  it('is saved when the tab is flushed before the read returns', () => {
    const { chat, restore, saves } = setup(() => new Promise(() => undefined));
    void restore.run();
    chat.appendMessage(user('sent-before-close', T0 + 60_000));

    restore.flush();

    expect(ids(saves.at(-1)!.thread.messages)).toContain('sent-before-close');
  });
});
