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
const OPUS = { id: 'claude-opus-5-5', name: 'opus-5.5', tier: 'hosted' as const, ctx: '' };
const LUNA = { id: 'gpt-6-luna', name: 'GPT-6 Luna', tier: 'hosted' as const, ctx: '' };
// What ChatPage's selector watch does on its own: normalise the placeholder model to Default.
const DEFAULT = { id: '', name: 'Default', tier: 'hosted' as const, ctx: '' };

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

describe('ThreadDbRestore', () => {
  // risk: duplicate replies after restart — the real restore path must replace a persisted partial with the live final.
  it('reconciles the restored partial and resumed live final by producer', async() => {
    const stored = storedThread();
    stored.thread.messages = [{
      id: asMessageId('reply-partial'), kind: 'sulla', createdAt: 1, text: 'partial', replyDisposition: 'interim',
      producer: { producerKind: 'assistant_reply', runId: 'run-1', replyId: 'R', attempt: 1, streamId: 'stream-1', segment: 1 },
    } as any];
    const { saves, chat, restore } = setup(async() => stored);
    chat.appendMessage({
      id: asMessageId('reply-final'), kind: 'sulla', createdAt: 2, text: 'final answer', replyDisposition: 'final',
      producer: { producerKind: 'assistant_reply', runId: 'run-1', replyId: 'R', attempt: 2, streamId: 'stream-2', segment: 1 },
    } as any);

    await restore.run();

    expect(chat.thread.value.messages).toHaveLength(1);
    expect(chat.thread.value.messages[0]).toMatchObject({ id: asMessageId('reply-final'), text: 'final answer', replyDisposition: 'final' });
    expect(saves.at(-1)?.thread.messages).toHaveLength(1);
    expect(saves.at(-1)?.thread.messages[0].id).toBe(asMessageId('reply-final'));
  });

  // risk: data integrity — a model the human picked during the read produced two identical saves.
  it('saves exactly once when the human picked a model during the read', async() => {
    const { saves, chat, restore } = setup(async() => storedThread());
    chat.selectForChatByHuman(chat.model.value, 'p-live', null);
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

  // risk: data integrity — a live writer waiting on settled() ran before the stored copy was merged in.
  it('settles only after the found copy is merged into the open chat', async() => {
    let resolveRead!: (state: ThreadState) => void;
    const { chat, restore } = setup(() => new Promise(resolve => { resolveRead = resolve }));
    const titles: string[] = [];
    const waiter = restore.settled().then(holdsThread => { titles.push(`${ holdsThread }:${ chat.thread.value.title }`) });
    void restore.run();
    await Promise.resolve();
    expect(titles).toEqual([]);
    resolveRead(storedThread());
    await waiter;
    expect(titles).toEqual(['true:Stored title']);
  });

  // risk: liveness + wrong thread — a send waiting on a restore hung, or went out, after the tab moved to a new chat.
  it('settles for live writers when the chat moves to another thread mid-read', async() => {
    const { chat, restore } = setup(() => new Promise(() => undefined));
    void restore.run();
    let settled: boolean | undefined;
    void restore.settled().then(holdsThread => { settled = holdsThread });
    restore.detach();
    chat.newChat();
    await Promise.resolve();
    expect(settled).toBe(false);
    expect(restore.pending).toBe(true);
    restore.flush();
  });
});

describe('settings a person changed during the restore read (explicit, never inferred)', () => {
  /** The tab moves to a new chat during the read; the old thread is saved when the read settles. */
  async function detachedSave(load: () => Promise<ThreadState | null>, during: (chat: ChatController) => void) {
    const { saves, chat, restore } = setup(load);
    chat.appendMessage({ id: asMessageId('live'), kind: 'user', createdAt: 2, text: 'live' } as any);
    during(chat);
    restore.detach();
    chat.newChat();
    await restore.run();
    return saves.filter(save => save.thread.id === ID).at(-1)!;
  }

  // risk: data integrity — the selector's own Default normalisation overwrote the stored model on /new.
  it('keeps the stored model when only the system switched the model during the read (/new)', async() => {
    const saved = await detachedSave(async() => storedThread(), chat => chat.switchModel(DEFAULT));
    expect(saved.model).toEqual(OPUS);
    expect(saved.thread.providerId).toBe('p-stored');
    expect(saved.thread.agentId).toBe('a-stored');
    expect(saved.settingsPatch).toEqual({});
  });

  // risk: data integrity — system normalisation during the read replaced the stored model (found path).
  it('keeps the stored model when only the system switched the model during the read (found)', async() => {
    const { saves, chat, restore } = setup(async() => storedThread());
    chat.switchModel(DEFAULT);
    await restore.run();
    expect(chat.model.value).toEqual(OPUS);
    expect(saves.at(-1)?.model).toEqual(OPUS);
  });

  // risk: data loss — a rename to exactly the placeholder title was mistaken for no change.
  it('keeps a rename to exactly "New chat" made during the read (/new)', async() => {
    const saved = await detachedSave(async() => storedThread(), chat => chat.renameByHuman('New chat'));
    expect(saved.thread.title).toBe('New chat');
    expect(saved.model).toEqual(OPUS);
  });

  // risk: data loss — a rename made during the read was replaced by the stored title (found path).
  it('keeps a rename made during the read when the stored copy is found', async() => {
    const { saves, chat, restore } = setup(async() => storedThread());
    chat.renameByHuman('Renamed live');
    await restore.run();
    expect(chat.thread.value.title).toBe('Renamed live');
    expect(saves).toHaveLength(1);
    expect(saves[0].thread.title).toBe('Renamed live');
    expect(saves[0].model).toEqual(OPUS);
    expect(saves[0].settingsPatch).toBeUndefined();
  });

  // risk: data integrity — an automatic title on the empty placeholder replaced the stored one.
  it('does not treat an automatic title as a human rename', async() => {
    const { saves, chat, restore } = setup(async() => storedThread());
    chat.renameThread('Auto title');
    await restore.run();
    expect(saves.at(-1)?.thread.title).toBe('Stored title');
  });

  // risk: data integrity — the human's model pick during the read must win in every path.
  it('keeps a human model pick in the found, /new-found and /new-missing paths', async() => {
    const pick = (chat: ChatController) => chat.selectForChatByHuman(LUNA, 'codex', null);
    const found = setup(async() => storedThread());
    pick(found.chat);
    await found.restore.run();
    expect(found.chat.model.value).toEqual(LUNA);
    expect(found.saves.at(-1)?.thread).toMatchObject({ providerId: 'codex', agentId: null, title: 'Stored title' });

    const detachedFound = await detachedSave(async() => storedThread(), pick);
    expect(detachedFound.model).toEqual(LUNA);
    expect(detachedFound.thread).toMatchObject({ providerId: 'codex', agentId: null, title: 'Stored title' });

    const detachedMissing = await detachedSave(async() => null, pick);
    expect(detachedMissing.model).toEqual(LUNA);
    expect(detachedMissing.thread.providerId).toBe('codex');
    expect(detachedMissing.settingsPatch).toEqual({ model: LUNA, providerId: 'codex', agentId: null, effort: null });
  });

  // risk: data integrity — a timeout/flush save must carry only the human changes, never placeholders.
  it('marks timeout and flush saves with exactly the human-changed settings', async() => {
    vi.useFakeTimers();
    const timedOut = setup(() => new Promise(() => undefined));
    timedOut.chat.switchModel(DEFAULT);
    timedOut.chat.selectForChatByHuman(LUNA, 'codex', null);
    timedOut.chat.appendMessage({ id: asMessageId('live'), kind: 'user', createdAt: 1, text: 'live' } as any);
    void timedOut.restore.run();
    await vi.advanceTimersByTimeAsync(ThreadDbRestore.DEADLINE_MS + 1);
    expect(timedOut.saves.at(-1)?.settingsPatch).toEqual({ model: LUNA, providerId: 'codex', agentId: null, effort: null });
    expect(timedOut.saves.at(-1)?.partialHistory).toBe(true);
    // Later saves while the stored settings stay unknown keep the mark too.
    timedOut.chat.persistThread();
    expect(timedOut.saves.at(-1)?.settingsPatch).toEqual({ model: LUNA, providerId: 'codex', agentId: null, effort: null });

    const flushed = setup(() => new Promise(() => undefined));
    flushed.chat.switchModel(DEFAULT);
    flushed.chat.appendMessage({ id: asMessageId('live'), kind: 'user', createdAt: 1, text: 'live' } as any);
    void flushed.restore.run();
    flushed.restore.flush();
    expect(flushed.saves.at(-1)?.settingsPatch).toEqual({});
  });
});

describe('everything the live chat deliberately set during the read is kept', () => {
  const REMOTE = { accountId: 'acc', workspaceId: 'ws', threadId: 'remote_1', deviceId: 'd1', name: 'iMac' };

  // risk: data loss — a run-location-only change during the read was never saved (no held save, empty chat).
  it('saves a run-location-only change when the read times out or the tab closes', async() => {
    vi.useFakeTimers();
    const timedOut = setup(() => new Promise(() => undefined));
    timedOut.chat.setRunLocationByHuman('container');
    void timedOut.restore.run();
    await vi.advanceTimersByTimeAsync(ThreadDbRestore.DEADLINE_MS + 1);
    expect(timedOut.saves.at(-1)?.settingsPatch).toEqual({ runLocation: 'container' });

    const flushed = setup(() => new Promise(() => undefined));
    flushed.chat.setRunLocationByHuman('container');
    void flushed.restore.run();
    flushed.restore.flush();
    expect(flushed.saves.at(-1)?.settingsPatch).toEqual({ runLocation: 'container' });
  });

  // risk: data loss — the remote binding RemoteChatSession set during the read vanished when the tab moved to /new.
  it('keeps the live remote binding in the detached found merge', async() => {
    const { saves, chat, restore } = setup(async() => storedThread());
    chat.bindRemote(REMOTE);
    restore.detach();
    chat.newChat();
    await restore.run();
    const saved = saves.filter(save => save.thread.id === ID).at(-1)!;
    expect(saved.thread.remote).toEqual(REMOTE);
    expect(saved.thread.title).toBe('Stored title');
  });

  // risk: data loss — the found merge dropped the live remote binding and live artifacts.
  it('keeps the live remote binding and artifacts when the stored copy is found', async() => {
    const { saves, chat, restore } = setup(async() => storedThread());
    chat.bindRemote(REMOTE);
    const artifact = chat.openArtifact('markdown', { name: 'notes' });
    await restore.run();
    expect(chat.thread.value.remote).toEqual(REMOTE);
    expect(saves.at(-1)?.thread.remote).toEqual(REMOTE);
    expect(saves.at(-1)?.artifacts.map(a => a.id)).toEqual([artifact]);
    expect(saves.at(-1)?.thread.title).toBe('Stored title');
  });
});
