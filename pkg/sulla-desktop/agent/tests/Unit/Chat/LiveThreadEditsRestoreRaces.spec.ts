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
  const store = { loadAsync: vi.fn(load), save: (state: ThreadState) => { saves.push(state) }, load: () => null, list: () => [], remove: () => undefined };
  const holder = new RestoringThreadPersister(store);
  const chat = new ChatController({ threadId: ID, persister: holder });
  const restore = new ThreadDbRestore({ id: ID, chat, holder, store, adopt: state => chat.adoptRestoredState(state), linkTab: () => undefined });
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
  constructor(private readonly reachable: boolean) {}
  async connect() { return { accountId: 'account-a', workspaceId: 'team-a', deviceId: 'viewer-a', historyOnly: false } }
  async send(frame: Record<string, unknown>) { this.sent.push(frame); return this.reachable || frame.type !== 'chat' }
  listen(listener: (frame: Record<string, unknown>) => void) { this.listener = listener; return () => { this.listener = undefined } }
  async history() { return { status: 404 } }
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

describe('a remote send never overlaps a pending restore', () => {
  // risk: irreversible side effect — the send reached the device before the thread's stored binding was known.
  it('holds the draft visibly, unsent and unbound, while the restore is pending', async() => {
    const { chat, restore } = setup(() => new Promise(() => undefined));
    void restore.run();
    const { viewer, transport, cleared } = await remoteViewer(chat, restore, true);
    try {
      void viewer.sendDraft('hello');
      await Promise.resolve();
      expect(transport.chats()).toEqual([]);
      expect(chat.thread.value.remote).toBeUndefined();
      expect(cleared).toEqual([]);
      expect(viewer.status.value).toBe('Connecting…');
      expect(viewer.canSend()).toBe(false);
    } finally { restore.flush(); viewer.dispose() }
  });

  // risk: data loss — the failed send's rollback cleared the stored binding the restore found.
  it('keeps the stored binding the restore finds, and a later failed send rolls back to it', async() => {
    let resolveRead!: (state: ThreadState) => void;
    const { saves, chat, restore } = setup(() => new Promise(resolve => { resolveRead = resolve }));
    void restore.run();
    const { viewer, transport, cleared } = await remoteViewer(chat, restore, false);
    try {
      const send = viewer.sendDraft('hello');
      resolveRead(storedThread());
      await send;
      // The settled thread is bound to a device thread this session hasn't joined: nothing is sent.
      expect(transport.chats()).toEqual([]);
      expect(cleared).toEqual([]);
      expect(chat.thread.value.remote).toEqual(STORED_REMOTE);
      expect(saves.at(-1)?.thread.remote).toEqual(STORED_REMOTE);

      await vi.waitFor(() => expect(transport.sent.some(frame => frame.type === 'relay_subscribe')).toBe(true));
      const subscribe = transport.sent.find(frame => frame.type === 'relay_subscribe')!;
      transport.emit({ type: 'relay_subscribed', subscriptionId: subscribe.subscriptionId, conversationId: STORED_REMOTE.threadId, deviceId: 'mac' });
      await vi.waitFor(() => expect(viewer.canSend()).toBe(true));
      await viewer.sendDraft('hello');
      expect(transport.chats()).toMatchObject([{ conversationId: STORED_REMOTE.threadId, targetDeviceId: 'mac' }]);
      expect(chat.thread.value.remote).toEqual(STORED_REMOTE);
      expect(saves.at(-1)?.thread.remote).toEqual(STORED_REMOTE);
    } finally { viewer.dispose() }
  });

  // risk: lost message — a send held for the restore never went out once the thread was known to be unbound.
  it('sends once the restore settles and binds the chat to the new device thread', async() => {
    let resolveRead!: (state: ThreadState | null) => void;
    const { saves, chat, restore } = setup(() => new Promise(resolve => { resolveRead = resolve }));
    void restore.run();
    const { viewer, transport } = await remoteViewer(chat, restore, true);
    try {
      const send = viewer.sendDraft('hello');
      resolveRead(null);
      await send;
      const [sent] = transport.chats();
      expect(sent).toMatchObject({ targetDeviceId: 'mac', text: 'hello' });
      expect(chat.thread.value.remote).toMatchObject({ threadId: sent.conversationId, deviceId: 'mac', pending: { id: sent.userMessageId } });
      expect(saves.at(-1)?.thread.remote).toMatchObject({ threadId: sent.conversationId });
    } finally { viewer.dispose() }
  });

  // risk: data loss — after a timed-out read, a failed send saved remote:null and the store merge deleted the stored binding.
  it('keeps the stored binding through a timeout save, a failed send and the store merge', async() => {
    vi.useFakeTimers();
    const { saves, chat, restore } = setup(() => new Promise(() => undefined));
    void restore.run();
    const { viewer, transport } = await remoteViewer(chat, restore, false);
    try {
      const send = viewer.sendDraft('hello');
      await vi.advanceTimersByTimeAsync(ThreadDbRestore.DEADLINE_MS + 1);
      await send;
      expect(transport.chats()).toHaveLength(1);
      expect(chat.thread.value.remote).toBeUndefined();
      const save = saves.at(-1)!;
      expect(save.settingsPatch).toBeDefined();
      expect(save.settingsPatch).not.toHaveProperty('remote');
      expect((await storedAfter(storedThread(), save)).thread.remote).toEqual(STORED_REMOTE);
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
