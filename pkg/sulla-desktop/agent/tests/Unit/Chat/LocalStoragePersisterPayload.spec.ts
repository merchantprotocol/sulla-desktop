// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(async() => ({ success: true })), send: vi.fn() } }));

import { ChatStatusOutboxLossNotice, LocalStoragePersister } from '@pkg/pages/chat/services/LocalStoragePersister';
import type { ThreadState } from '@pkg/pages/chat/models/Thread';
import { asMessageId, asThreadId } from '@pkg/pages/chat/types/chat';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

beforeEach(() => { localStorage.clear(); vi.mocked(ipcRenderer.invoke).mockClear(); });

// risk: data loss — a failed or unconfirmed log write must survive localStorage and database reload as the full inline result.
it('keeps an unconfirmed large result inline in both saved copies and after reload', async() => {
  const threadId = asThreadId('thread-unconfirmed-payload');
  const result = `FULL_INLINE_RESULT:${ 'x'.repeat(180_000) }:END`;
  const state = {
    thread: {
      id: threadId,
      messages: [{ id: asMessageId('123_tool_unconfirmed-call'), kind: 'tool', createdAt: 1, tool: 'Exec', status: 'ok', output: result }],
    },
  } as unknown as ThreadState;

  const persister = new LocalStoragePersister();
  persister.save(state);
  persister.flushThread(threadId);
  await Promise.resolve();

  const cached = persister.load(threadId)!;
  const browserTool = cached.thread.messages[0] as any;
  const dbSave = vi.mocked(ipcRenderer.invoke).mock.calls.find(([channel]) => channel === 'chat-messages:save')?.[2] as any;
  const databaseTool = dbSave.messages[0] as any;
  for (const tool of [browserTool, databaseTool]) {
    expect(tool.output).toBe(result);
    expect(tool).not.toHaveProperty('toolPayloadRef');
  }
});

function deltaState(id: string, messages: any[] = []): ThreadState {
  return { thread: { id: asThreadId(id), title: id, messages }, queue: [], staged: [], artifacts: [], model: { id: '', name: 'Default', tier: 'hosted', ctx: '' } } as any;
}

// Story: Jonathon’s failed chat save is retried, and only the matching saved version is acknowledged.
// Asked: 2026-12-10 · Source: W1/W2 wake-load brief
// Catches: dropping an edit after a transient IPC failure or an older reply acknowledging a newer edit.
it('retries a failed save and acknowledges only matching versions', async() => {
  vi.useFakeTimers();
  const first = Promise.withResolvers<any>();
  vi.mocked(ipcRenderer.invoke).mockImplementationOnce(() => first.promise).mockResolvedValue({ success: true });
  const id = asThreadId('retry-versioned');
  const persister = new LocalStoragePersister();
  const ack1 = vi.fn(); const ack2 = vi.fn();
  const one = { id: asMessageId('m'), kind: 'user', createdAt: 1, text: 'one' } as any;
  const two = { ...one, text: 'two' };
  persister.saveDelta({ state: deltaState(id), cacheState: deltaState(id, [one]), messages: [one], removedMessageIds: [] }, ack1);
  await vi.advanceTimersByTimeAsync(20);
  persister.saveDelta({ state: deltaState(id), cacheState: deltaState(id, [two]), messages: [two], removedMessageIds: [] }, ack2);
  first.reject(new Error('synthetic outage'));
  await Promise.resolve(); await vi.advanceTimersByTimeAsync(499);
  expect(ack1).not.toHaveBeenCalled();
  await vi.advanceTimersByTimeAsync(21);
  expect(ack1).toHaveBeenCalledOnce();
  expect(ack2).toHaveBeenCalledOnce();
  const saves = vi.mocked(ipcRenderer.invoke).mock.calls.filter(([channel]) => channel === 'chat-messages:save');
  expect((saves.at(-1)?.[2] as any).messages).toMatchObject([{ id: 'm', text: 'two' }]);
  vi.useRealTimers();
});

// Story: Jonathon can remove and immediately re-add a message without an older removal acknowledgement deleting it.
// Asked: 2026-12-10 · Source: W1/W2 wake-load brief
// Catches: an in-flight removal clearing the newer re-added row from the durable outbox.
it('keeps a re-added message when an older removal save is acknowledged', async() => {
  vi.useFakeTimers();
  const removal = Promise.withResolvers<any>();
  vi.mocked(ipcRenderer.invoke).mockImplementationOnce(() => removal.promise).mockResolvedValue({ success: true });
  const id = asThreadId('remove-readd-race');
  const persister = new LocalStoragePersister();
  persister.saveDelta({ state: deltaState(id), cacheState: deltaState(id), messages: [], removedMessageIds: ['m'] }, vi.fn());
  await vi.advanceTimersByTimeAsync(20);
  const readded = { id: asMessageId('m'), kind: 'user', createdAt: 2, text: 'back' } as any;
  persister.saveDelta({ state: deltaState(id), cacheState: deltaState(id, [readded]), messages: [readded], removedMessageIds: [] }, vi.fn());
  removal.resolve({ success: true });
  await Promise.resolve(); await vi.advanceTimersByTimeAsync(20);
  const saves = vi.mocked(ipcRenderer.invoke).mock.calls.filter(([channel]) => channel === 'chat-messages:save');
  expect((saves.at(-1)?.[2] as any).messages).toMatchObject([{ id: 'm', text: 'back' }]);
  expect(persister.readOutbox(id).removedMessageIds).toEqual([]);
  expect(persister.readOutbox(id).messageIds).toEqual([]);
  vi.useRealTimers();
});

// Story: Jonathon’s removal outbox survives a disposed renderer and is resent by a new controller/persister.
// Asked: 2026-12-10 · Source: W1/W2 wake-load brief
// Catches: losing a removal when the renderer closes after the synchronous outbox write but before IPC acknowledgement.
it('replays a removal from the same localStorage after persister replacement', async() => {
  vi.useFakeTimers();
  vi.mocked(ipcRenderer.invoke).mockImplementation(() => new Promise(() => undefined));
  const id = asThreadId('restart-removal-outbox');
  const oldPersister = new LocalStoragePersister();
  oldPersister.saveDelta({ state: deltaState(id), cacheState: deltaState(id), messages: [], removedMessageIds: ['gone'] }, vi.fn());
  expect(oldPersister.readOutbox(id).removedMessageIds).toEqual(['gone']);

  const replacement = new LocalStoragePersister();
  const restored = replacement.readOutbox(id);
  vi.mocked(ipcRenderer.invoke).mockResolvedValue({ success: true });
  replacement.saveDelta({ state: deltaState(id), cacheState: deltaState(id), messages: restored.messages, removedMessageIds: restored.removedMessageIds }, vi.fn());
  await vi.advanceTimersByTimeAsync(20);
  const replay = vi.mocked(ipcRenderer.invoke).mock.calls.filter(([channel]) => channel === 'chat-messages:save').at(-1)?.[2] as any;
  expect(replay.removedMessageIds).toEqual(['gone']);
  vi.useRealTimers();
});

// Story: Jonathon’s oldest unsaved edits stay recoverable when the offline outbox fills, with one visible warning per chat.
// Asked: 2026-12-10 · Source: wake-load epic W2/F3 brief
// Catches: evicting the oldest unacknowledged payload, silently accepting the newest, or spamming status notices.
it('keeps oldest outbox payloads, refuses newest payloads, and announces status once', () => {
  const target = new EventTarget();
  const statuses = vi.fn();
  target.addEventListener('chat:status', statuses);
  const notice = new ChatStatusOutboxLossNotice(target);
  const id = asThreadId('overflow-oldest');
  const persister = new LocalStoragePersister(undefined, notice);
  const messages = ['oldest', 'middle', 'newest'].map((name, index) => ({ id: asMessageId(name), kind: 'user', createdAt: index, text: `${ name }:${ 'x'.repeat(400_000) }` } as any));
  for (const message of messages) persister.saveDelta({ state: deltaState(id), cacheState: { ...deltaState(id), settingsPatch: {} } as any, messages: [message], removedMessageIds: [] }, vi.fn());
  const restored = persister.readOutbox(id);
  expect(restored.messages.map(message => message.id)).toContain('oldest');
  expect(restored.messages.map(message => message.id)).not.toContain('newest');
  expect(statuses).toHaveBeenCalledOnce();
});

// Story: Jonathon can delete a chat without a queued retry recreating its durable header.
// Asked: 2026-12-10 · Source: wake-load epic W2/F3 brief
// Catches: debounce/retry saves running after delete or delete racing ahead of an already-dispatched save.
it('cancels debounced saves and sequences delete after an in-flight save', async() => {
  vi.useFakeTimers();
  const id = asThreadId('remove-sequenced');
  const pending = Promise.withResolvers<any>();
  vi.mocked(ipcRenderer.invoke).mockImplementation(((channel: string) => channel === 'chat-messages:save' ? pending.promise : Promise.resolve({ success: true })) as any);
  const persister = new LocalStoragePersister();
  const message = { id: asMessageId('m1'), kind: 'user', createdAt: 1, text: 'draft' } as any;
  persister.saveDelta({ state: deltaState(id), cacheState: deltaState(id, [message]), messages: [message], removedMessageIds: [] }, vi.fn());
  await vi.advanceTimersByTimeAsync(20);
  persister.remove(id);
  expect(vi.mocked(ipcRenderer.invoke).mock.calls.some(([channel]) => channel === 'chat-messages:delete')).toBe(false);
  pending.resolve({ success: true });
  await vi.runAllTimersAsync();
  expect(vi.mocked(ipcRenderer.invoke).mock.calls.filter(([channel]) => channel === 'chat-messages:delete')).toHaveLength(1);
  expect(vi.mocked(ipcRenderer.invoke).mock.calls.filter(([channel]) => channel === 'chat-messages:save')).toHaveLength(1);
  expect(localStorage.getItem(`chat:thread:${ id }`)).toBeNull();
  vi.useRealTimers();
});

// Story: Jonathon can delete a chat during the save debounce without it being recreated.
// Asked: 2026-12-10 · Source: wake-load epic W2/F3 brief
// Catches: a cancelled debounce firing a save after the database delete.
it('cancels a debounced save before deleting', async() => {
  vi.useFakeTimers();
  const id = asThreadId('remove-debounce');
  const persister = new LocalStoragePersister();
  const message = { id: asMessageId('m1'), kind: 'user', createdAt: 1, text: 'draft' } as any;
  persister.saveDelta({ state: deltaState(id), cacheState: deltaState(id, [message]), messages: [message], removedMessageIds: [] }, vi.fn());
  persister.remove(id);
  await vi.runAllTimersAsync();
  expect(vi.mocked(ipcRenderer.invoke).mock.calls.filter(([channel]) => channel === 'chat-messages:save')).toHaveLength(0);
  expect(vi.mocked(ipcRenderer.invoke).mock.calls.filter(([channel]) => channel === 'chat-messages:delete')).toHaveLength(1);
  vi.useRealTimers();
});

it('refuses 150+ overflow payloads without O(M^2) stringification or re-reading the written cache', () => {
  const target = new EventTarget();
  const statuses = vi.fn();
  target.addEventListener('chat:status', statuses);
  const notice = new ChatStatusOutboxLossNotice(target);
  const id = asThreadId('overflow-many');
  const persister = new LocalStoragePersister(undefined, notice);

  const count = 300;
  const messages = Array.from({ length: count }, (_, index) => ({
    id: asMessageId(`m_${ index }`),
    kind: 'user',
    createdAt: index + 1,
    text: `${ index }:${ 'y'.repeat(10_000) }`,
  } as any));

  const getItemSpy = vi.spyOn(Storage.prototype, 'getItem');
  const startedAt = performance.now();
  try {
    persister.saveDelta({
      state: deltaState(id),
      cacheState: deltaState(id, messages.slice(-60)),
      messages,
      removedMessageIds: [],
    }, vi.fn());
    const elapsedMs = performance.now() - startedAt;
    // saveDelta must not re-read chat:thread:<id> after writeCappedCache succeeded.
    const threadCacheReads = getItemSpy.mock.calls.filter(([key]) => key === `chat:thread:${ id }`);
    expect(threadCacheReads).toHaveLength(0);

    const restored = persister.readOutbox(id);
    expect(restored.messages.map(m => m.id)).toContain('m_0');
    expect(restored.messages.map(m => m.id)).not.toContain(`m_${ count - 61 }`);
    expect(statuses).toHaveBeenCalledOnce();
    expect(elapsedMs).toBeLessThan(250);
  } finally {
    getItemSpy.mockRestore();
  }
});

// Story: Quitting mid-memory-wait and relaunching never resurrects the live-only hold notice from localStorage
// Asked: 2026-12-23 · Source: Product Owner W7 / #4012 ruling
// Catches: a waiting memory notice entering the renderer cache even though database persistence filters it
it('does not restore a memory-wait notice from localStorage after a quit mid-wait', () => {
  const id = asThreadId('memory-wait-mid-quit');
  const noticeId = 'memory-wait:sulla-desktop:memory-wait-mid-quit:00000000-0000-4000-8000-000000000007';
  const ordinary = { id: asMessageId('answer'), kind: 'sulla', createdAt: 1, text: 'Kept' } as any;
  const waiting = {
    id: asMessageId(noticeId),
    kind: 'notice',
    createdAt: 2,
    text: 'Waiting for memory: memory low',
    memoryWait: true,
    memoryWaitNoticeId: noticeId,
  } as any;
  const persister = new LocalStoragePersister();

  persister.save(deltaState(id, [ordinary, waiting]));

  const restored = new LocalStoragePersister().load(id)!;
  expect(restored.thread.messages).toMatchObject([{ id: 'answer', text: 'Kept' }]);
  expect(JSON.stringify(restored)).not.toContain('memory-wait:');
});
