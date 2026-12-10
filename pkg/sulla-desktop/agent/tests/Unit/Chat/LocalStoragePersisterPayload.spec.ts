// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { beforeEach, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(async() => ({ success: true })), send: vi.fn() } }));

import { LocalStoragePersister } from '@pkg/pages/chat/services/LocalStoragePersister';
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
