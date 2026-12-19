// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom
// The chat cache evicts the least-recently-SAVED threads, so a long-lived tab that is used every
// day keeps its cached thread instead of being the first one dropped.

import { afterEach, beforeEach, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(async() => ({ success: true })), send: vi.fn() } }));

import { LocalStoragePersister } from '@pkg/pages/chat/services/LocalStoragePersister';
import type { ThreadState } from '@pkg/pages/chat/models/Thread';
import { asMessageId, asThreadId } from '@pkg/pages/chat/types/chat';

const state = (id: string, textSize = 8): ThreadState => ({
  thread: { id: asThreadId(id), title: id, createdAt: 1, updatedAt: 1, messages: [{ id: asMessageId(`${ id }-m`), kind: 'user', createdAt: 1, text: 'x'.repeat(textSize) }] },
} as unknown as ThreadState);
const index = () => JSON.parse(localStorage.getItem('chat:index') ?? '[]') as string[];
const startupGc = () => {
  (LocalStoragePersister as unknown as { _gcRan: boolean })._gcRan = false;
  return new LocalStoragePersister();
};

beforeEach(() => { localStorage.clear(); });
afterEach(() => vi.useRealTimers());

// risk: data integrity — eviction order decides which open tab loses its cache (and, before the fix, its thread id).
it('moves a thread to the front of the index every time it is saved', () => {
  const persister = startupGc();
  persister.save(state('t_old_tab'));
  persister.save(state('t_newer'));
  persister.save(state('t_old_tab'));
  expect(index()).toEqual(['t_old_tab', 't_newer']);
});

// risk: data integrity — the startup GC must drop the least-recently-used thread, not the oldest-created one.
it('startup GC keeps the long-lived tab that was saved most recently', async() => {
  vi.useFakeTimers();
  const persister = startupGc();
  const big = 1_200_000;
  persister.save(state('t_old_tab', big));
  persister.save(state('t_b', big));
  persister.save(state('t_c', big));
  persister.save(state('t_old_tab', big));
  await vi.advanceTimersByTimeAsync(20);
  startupGc();
  expect(localStorage.getItem('chat:thread:t_old_tab')).not.toBeNull();
  expect(localStorage.getItem('chat:thread:t_b')).toBeNull();
  expect(index()).toEqual(['t_old_tab', 't_c']);
});
