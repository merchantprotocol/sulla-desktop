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

/** A relay whose chat sends never reach the device. */
class UnreachableDevice implements RemoteChatTransport {
  readonly sent: Record<string, unknown>[] = [];
  private listener?: (frame: Record<string, unknown>) => void;
  async connect() { return { accountId: 'account-a', workspaceId: 'team-a', deviceId: 'viewer-a', historyOnly: false } }
  async send(frame: Record<string, unknown>) { this.sent.push(frame); return frame.type !== 'chat' }
  listen(listener: (frame: Record<string, unknown>) => void) { this.listener = listener; return () => { this.listener = undefined } }
  async history() { return { status: 404 } }
  emit(frame: Record<string, unknown>) { this.listener?.(frame) }
}

/** A person sends to a device while the restore is pending, and the send fails. */
async function failedRemoteSend(chat: ChatController): Promise<() => void> {
  const transport = new UnreachableDevice();
  const viewer = new RemoteChatSession(chat, transport, () => undefined, () => true);
  viewer.mount();
  await viewer.refresh();
  const model = { modelId: 'm', providerId: 'p' };
  const mac = { id: 'mac', name: 'Mac', models: [model] };
  const requestId = transport.sent[0].requestId;
  transport.emit({ type: 'relay_inventory_device', requestId, device: mac });
  transport.emit({ type: 'relay_inventory_complete', requestId });
  viewer.select(mac);
  viewer.model.value = model;
  await viewer.sendDraft('hello');
  expect(transport.sent.some(frame => frame.type === 'chat')).toBe(true);
  expect(chat.thread.value.remote).toBeUndefined();
  return () => viewer.dispose();
}

afterEach(() => { vi.useRealTimers() });

describe('a failed remote send during the restore read is not a deliberate unbind', () => {
  // risk: data loss — the rollback recorded remote:null and the found merge deleted the stored device binding.
  it('keeps the stored binding when the stored copy is found', async() => {
    const { saves, chat, restore } = setup(async() => storedThread());
    const dispose = await failedRemoteSend(chat);
    try {
      await restore.run();
      expect(chat.thread.value.remote).toEqual(STORED_REMOTE);
      expect(saves.at(-1)?.thread.remote).toEqual(STORED_REMOTE);
    } finally { dispose() }
  });

  // risk: data loss — the timeout save carried remote:null and the store merge deleted the stored binding.
  it('keeps the stored binding through a timeout save and the store merge', async() => {
    vi.useFakeTimers();
    const { saves, chat, restore } = setup(() => new Promise(() => undefined));
    void restore.run();
    const dispose = await failedRemoteSend(chat);
    try {
      await vi.advanceTimersByTimeAsync(ThreadDbRestore.DEADLINE_MS + 1);
      const save = saves.at(-1)!;
      expect(save.settingsPatch).toBeDefined();
      expect(save.settingsPatch).not.toHaveProperty('remote');
      expect((await storedAfter(storedThread(), save)).thread.remote).toEqual(STORED_REMOTE);
    } finally { dispose() }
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
