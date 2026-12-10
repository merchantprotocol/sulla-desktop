// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// Races between a pending database restore and live changes, through the real ChatController,
// ThreadDbRestore, RemoteChatSession and the store's StoredThreadSettings merge. Only the
// relay transport and the database are fixtures.
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(() => Promise.resolve()), on: vi.fn(), removeListener: vi.fn() } }));

import { StoredThreadSettings } from '@pkg/agent/database/models/StoredThreadSettings';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { RemoteChatSession, type RemoteChatTransport } from '@pkg/pages/chat/services/RemoteChatSession';
import { RestoringThreadPersister } from '@pkg/pages/chat/services/RestoringThreadPersister';
import { ThreadDbRestore } from '@pkg/pages/chat/services/ThreadDbRestore';
import { asArtifactId, asAttachmentId, asThreadId } from '@pkg/pages/chat/types/chat';

import type { ChatThreadState } from '@pkg/agent/database/models/ConversationThreadStore';
import type { Artifact } from '@pkg/pages/chat/models/Artifact';
import type { Attachment } from '@pkg/pages/chat/models/Attachment';
import type { Message, UserMessage } from '@pkg/pages/chat/models/Message';
import type { ThreadState } from '@pkg/pages/chat/models/Thread';

const ID = asThreadId('t-race');
const STORED_REMOTE = { accountId: 'account-a', workspaceId: 'team-a', threadId: 'remote_stored', deviceId: 'mac', name: 'Mac' };
const ARTIFACT = { id: asArtifactId('art-1'), kind: 'markdown', name: 'notes', status: 'idle', createdAt: 1, updatedAt: 1, persistent: true, threadId: ID } as unknown as Artifact;
const ATTACHMENT = { id: asAttachmentId('att-1'), name: 'a.txt', size: 1, kind: 'file' } as unknown as Attachment;

function storedThread(extra: Partial<ThreadState> = {}, remote = true): ThreadState {
  const chat = new ChatController({ threadId: ID });
  chat.renameThread('Stored title');
  const { partialHistory: _partial, settingsPatch: _patch, ...state } = chat.serialize();
  return { ...state, ...extra, thread: { ...state.thread, ...(remote ? { remote: STORED_REMOTE } : {}) } };
}

function setup(load: () => Promise<ThreadState | null>) {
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
  const restore = new ThreadDbRestore({ id: ID, chat, holder, store, adopt: (state, _page) => chat.adoptRestoredState(state), linkTab: () => undefined });
  const run = restore.run.bind(restore);
  vi.spyOn(restore, 'run').mockImplementation(async() => { await run(); chat.flushPersistence() });
  return { saves, chat, restore };
}

/** What the store keeps for a save, given what it already holds (the real store-side merge). */
async function storedAfter(stored: ThreadState, save: ThreadState): Promise<ChatThreadState> {
  const db = { query: async() => ({ rows: [{ thread_state: stored }] }) };
  return new StoredThreadSettings(db).resolve('header-1', save as unknown as ChatThreadState);
}

/** A relay whose chat sends reach the device only when `reachable`. */
class Relay implements RemoteChatTransport {
  readonly sent: Record<string, unknown>[] = [];
  private listener?: (frame: Record<string, unknown>) => void;
  constructor(public reachable: boolean) {}
  async connect() { return { accountId: 'account-a', workspaceId: 'team-a', deviceId: 'viewer-a', historyOnly: false } }
  async send(frame: Record<string, unknown>) { this.sent.push(frame); return this.reachable || frame.type !== 'chat' }
  listen(listener: (frame: Record<string, unknown>) => void) { this.listener = listener; return () => { this.listener = undefined } }
  historyReply: Awaited<ReturnType<RemoteChatTransport['history']>> = { status: 404 };
  async history() { return this.historyReply }
  emit(frame: Record<string, unknown>) { this.listener?.(frame) }
  chats() { return this.sent.filter(frame => frame.type === 'chat') }
}

/** A remote session (wired to `restore` the way ChatPage provides it) with the Mac picked and ready to send. */
async function remoteViewer(chat: ChatController, restore: ThreadDbRestore, reachable: boolean) {
  const transport = new Relay(reachable);
  const cleared: string[] = [];
  const viewer = new RemoteChatSession(chat, transport, text => { cleared.push(text) }, () => true, restore);
  viewer.mount();
  await viewer.refresh();
  const model = { modelId: 'm', providerId: 'p' };
  const mac = { id: 'mac', name: 'Mac', models: [model] };
  const requestId = transport.sent[0].requestId;
  transport.emit({ type: 'relay_inventory_device', requestId, device: mac });
  transport.emit({ type: 'relay_inventory_complete', requestId });
  viewer.select(mac);
  viewer.model.value = model;
  return { viewer, transport, cleared };
}

afterEach(() => { vi.useRealTimers() });

/** The user messages in `state`, as the transcript holds them. */
function userMessages(messages: readonly Message[]): UserMessage[] {
  return messages.filter((message): message is UserMessage => message.kind === 'user');
}

describe('a remote send never overlaps a pending restore', () => {
  // risk: irreversible side effect + lost message — the send went out before the binding was known; the text lived only in the composer.
  it('adds the message to the thread at once, unsent, and sends nothing while the restore is pending', async() => {
    const { chat, restore } = setup(() => new Promise(() => undefined));
    void restore.run();
    const { viewer, transport, cleared } = await remoteViewer(chat, restore, true);
    try {
      void viewer.sendDraft('hello');
      await Promise.resolve();
      expect(transport.chats()).toEqual([]);
      expect(chat.thread.value.remote).toBeUndefined();
      expect(userMessages(chat.messages.value)).toMatchObject([{ text: 'hello', delivery: 'unsent' }]);
      expect(cleared).toEqual(['hello']);
      expect(viewer.status.value).toBe('Connecting…');
      expect(viewer.canSend()).toBe(false);
    } finally { restore.flush(); viewer.dispose() }
  });

  // risk: lost message — the tab closed or the app quit before the restore settled and the held text vanished.
  it.each([
    ['the tab closes', (viewer: RemoteChatSession, restore: ThreadDbRestore) => { viewer.dispose(); restore.flush() }],
    ['the app quits', (_viewer: RemoteChatSession, restore: ThreadDbRestore) => { restore.flush() }],
  ])('keeps the held message, unsent and sendable once, when %s before the restore settles', async(_case, close) => {
    const first = setup(() => new Promise(() => undefined));
    void first.restore.run();
    const before = await remoteViewer(first.chat, first.restore, true);
    void before.viewer.sendDraft('hello');
    await Promise.resolve();
    close(before.viewer, first.restore);
    await Promise.resolve();
    before.viewer.dispose();
    expect(before.transport.chats()).toEqual([]);
    const saved = first.saves.at(-1)!;
    expect(userMessages(saved.thread.messages)).toMatchObject([{ text: 'hello', delivery: 'unsent' }]);

    // Reopen: the restore finds what was saved; the message is there and is sent once, by its own id.
    const { chat, restore } = setup(async() => ({ ...saved, partialHistory: undefined }));
    await restore.run();
    const [held] = userMessages(chat.messages.value);
    expect(held).toMatchObject({ text: 'hello', delivery: 'unsent' });
    const { viewer, transport } = await remoteViewer(chat, restore, true);
    try {
      await viewer.resend(held.id);
      await viewer.resend(held.id);
      expect(transport.chats()).toMatchObject([{ text: 'hello', userMessageId: held.id }]);
    } finally { viewer.dispose() }
  });

  // risk: data loss — the failed send's rollback cleared the stored binding the restore found.
  it('keeps the stored binding the restore finds, and a later failed send rolls back to it', async() => {
    let resolveRead!: (state: ThreadState) => void;
    const { saves, chat, restore } = setup(() => new Promise(resolve => { resolveRead = resolve }));
    void restore.run();
    const { viewer, transport } = await remoteViewer(chat, restore, false);
    try {
      const send = viewer.sendDraft('hello');
      resolveRead(storedThread());
      await send;
      // The settled thread is bound to a device thread this session hasn't joined: nothing is sent.
      expect(transport.chats()).toEqual([]);
      expect(chat.thread.value.remote).toEqual(STORED_REMOTE);
      expect(saves.at(-1)?.thread.remote).toEqual(STORED_REMOTE);
      const [held] = userMessages(chat.messages.value);
      expect(held).toMatchObject({ text: 'hello', delivery: 'unsent' });

      // The device has never seen the message; its history even reports the id as gone.
      transport.historyReply = { status: 200, page: { messages: [], removedMessageIds: [held.id], nextCursor: 'c1', hasMore: false } };
      await vi.waitFor(() => expect(transport.sent.some(frame => frame.type === 'relay_subscribe')).toBe(true));
      const subscribe = transport.sent.find(frame => frame.type === 'relay_subscribe')!;
      transport.emit({ type: 'relay_subscribed', subscriptionId: subscribe.subscriptionId, conversationId: STORED_REMOTE.threadId, deviceId: 'mac' });
      await vi.waitFor(() => expect(viewer.status.value).toBe('Connected'));
      // risk: lost message — the history catch-up replaced the transcript and dropped the local-only message.
      expect(userMessages(chat.messages.value)).toMatchObject([{ id: held.id, delivery: 'unsent' }]);
      expect(viewer.canSend()).toBe(true);
      await viewer.resend(held.id);
      expect(transport.chats()).toMatchObject([{ conversationId: STORED_REMOTE.threadId, targetDeviceId: 'mac', userMessageId: held.id }]);
      expect(chat.thread.value.remote).toMatchObject(STORED_REMOTE);
      expect(chat.thread.value.remote?.pending).toBeUndefined();
      expect(saves.at(-1)?.thread.remote).toMatchObject(STORED_REMOTE);
      expect(userMessages(chat.messages.value)).toMatchObject([{ id: held.id, delivery: 'failed' }]);
    } finally { viewer.dispose() }
  });

  // risk: duplicate side effect — the held message must reach the device exactly once and then read as sent.
  it('sends the held message once the restore settles and marks it sent on the device ack', async() => {
    let resolveRead!: (state: ThreadState | null) => void;
    const { saves, chat, restore } = setup(() => new Promise(resolve => { resolveRead = resolve }));
    void restore.run();
    const { viewer, transport } = await remoteViewer(chat, restore, true);
    try {
      const send = viewer.sendDraft('hello');
      resolveRead(null);
      await send;
      const [held] = userMessages(chat.messages.value);
      const [sent] = transport.chats();
      expect(sent).toMatchObject({ targetDeviceId: 'mac', text: 'hello', userMessageId: held.id });
      expect(chat.thread.value.remote).toMatchObject({ threadId: sent.conversationId, deviceId: 'mac', pending: { id: held.id } });
      transport.emit({ type: 'ack', conversationId: sent.conversationId, userMessageId: held.id, deviceId: 'mac' });
      await vi.waitFor(() => expect(chat.thread.value.remote?.pending).toBeUndefined());
      chat.flushPersistence();
      const after = userMessages(chat.messages.value);
      expect(after).toHaveLength(1);
      expect(after[0].id).toBe(held.id);
      expect(after[0].delivery).toBeUndefined();
      expect(userMessages(saves.at(-1)!.thread.messages)[0].delivery).toBeUndefined();
      await viewer.resend(held.id);
      expect(transport.chats()).toHaveLength(1);
    } finally { viewer.dispose() }
  });

  // risk: data loss + lost message — after a timed-out read a failed send saved remote:null, and the text was gone.
  it('after a timeout, a failed send keeps the stored binding and leaves the message failed and retryable', async() => {
    vi.useFakeTimers();
    const { saves, chat, restore } = setup(() => new Promise(() => undefined));
    void restore.run();
    const { viewer, transport } = await remoteViewer(chat, restore, false);
    try {
      const send = viewer.sendDraft('hello');
      await vi.advanceTimersByTimeAsync(ThreadDbRestore.DEADLINE_MS + 1);
      await send;
      chat.flushPersistence();
      expect(transport.chats()).toHaveLength(1);
      expect(chat.thread.value.remote).toBeUndefined();
      const save = saves.at(-1)!;
      expect(save.settingsPatch).toBeDefined();
      expect(save.settingsPatch).not.toHaveProperty('remote');
      expect((await storedAfter(storedThread(), save)).thread.remote).toEqual(STORED_REMOTE);
      const [failed] = userMessages(chat.messages.value);
      expect(failed).toMatchObject({ text: 'hello', delivery: 'failed' });
      expect(userMessages(save.thread.messages)).toMatchObject([{ id: failed.id, delivery: 'failed' }]);

      transport.reachable = true;
      await viewer.resend(failed.id);
      expect(transport.chats().map(frame => frame.userMessageId)).toEqual([failed.id, failed.id]);
      expect(chat.thread.value.remote?.pending?.id).toBe(failed.id);
    } finally { viewer.dispose() }
  });

  // risk: data integrity — a deliberate unbind during the read must still clear the stored binding.
  it('still clears the stored binding on a deliberate unbind', async() => {
    const { saves, chat, restore } = setup(async() => storedThread());
    chat.bindRemote(undefined);
    await restore.run();
    expect(chat.thread.value.remote).toBeUndefined();
    expect(saves.at(-1)?.thread.remote).toBeUndefined();
  });
});

describe('items removed before any save stay removed', () => {
  // risk: data integrity — an artifact synced and closed before the first snapshot came back from the stored copy.
  it('keeps a synced-then-removed artifact and an unstaged attachment removed after timeout save + store merge', async() => {
    vi.useFakeTimers();
    const stored = storedThread({ artifacts: [ARTIFACT], staged: [ATTACHMENT] }, false);
    const { saves, chat, restore } = setup(() => new Promise(() => undefined));
    void restore.run();
    chat.syncArtifact(ARTIFACT);
    chat.removeSyncedArtifact(ARTIFACT.id);
    chat.stageAttachment(ATTACHMENT);
    chat.unstageAttachment(ATTACHMENT.id);
    await vi.advanceTimersByTimeAsync(ThreadDbRestore.DEADLINE_MS + 1);
    const save = saves.at(-1)!;
    expect(save.settingsPatch?.removed).toEqual({ artifacts: [ARTIFACT.id], staged: [ATTACHMENT.id] });
    const kept = await storedAfter(stored, save);
    expect(kept.artifacts ?? []).toEqual([]);
    expect(kept.staged ?? []).toEqual([]);
  });

  // risk: data integrity — the found merge resurrected an artifact removed before any save.
  it('keeps a synced-then-removed artifact removed when the stored copy is found', async() => {
    const { chat, restore } = setup(async() => storedThread({ artifacts: [ARTIFACT] }, false));
    chat.syncArtifact(ARTIFACT);
    chat.removeSyncedArtifact(ARTIFACT.id);
    await restore.run();
    expect(chat.artifacts.value.list).toEqual([]);
  });
});
