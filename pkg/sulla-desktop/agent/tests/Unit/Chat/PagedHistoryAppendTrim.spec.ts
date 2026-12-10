// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
import { beforeEach, expect, it, vi } from 'vitest';

const invoke = vi.hoisted(() => vi.fn());
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke, on: vi.fn(), removeListener: vi.fn() } }));

import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { asMessageId, asThreadId } from '@pkg/pages/chat/types/chat';

import type { ThreadState } from '@pkg/pages/chat/models/Thread';

const row = (n: number) => ({ id: asMessageId(`m-${ n }`), kind: 'user', createdAt: n, text: `message ${ n }` }) as any;
const state = (messages: any[]): ThreadState => ({
  thread: { id: asThreadId('paged-append-trim'), title: 'Paged history', messages },
  queue: [], staged: [], artifacts: [], model: { id: '', name: 'Default', tier: 'hosted', ctx: '' },
} as any);

beforeEach(() => invoke.mockReset());

// Story: Jonathon can keep appending to a partially loaded chat and still page back to message 1 without gaps or duplicates.
// Asked: 2026-12-10 · Source: W1/W2 wake-load brief, independent review MF5
// Catches: renderer window trimming rows newer than the database cursor, which loadOlder can never fetch again.
it('keeps every row across first-page trim, live appends, and loading all older pages', async() => {
  const controller = new ChatController({
    threadId: asThreadId('paged-append-trim'),
    persister: { save: vi.fn(), load: () => null, list: () => [], remove: vi.fn() },
  });
  controller.adoptRestoredState(state(Array.from({ length: 100 }, (_, i) => row(i + 21))), { hasMore: true, cursor: 'before-21' });

  for (let n = 121; n <= 140; n++) controller.appendMessage(row(n));
  invoke.mockImplementation(async(channel: string, request: any) => {
    expect(channel).toBe('chat-messages:load-before');
    expect(request.threadId).toBe('paged-append-trim');
    if (request.cursor === 'before-21') return { success: true, data: Array.from({ length: 20 }, (_, i) => row(i + 1)), hasMore: false, cursor: null };
    throw new Error(`unexpected cursor ${ request.cursor }`);
  });

  while (controller.hasMoreOlder) await controller.loadOlder(100);

  const ids = controller.messages.value.map(message => String(message.id));
  expect(ids).toHaveLength(140);
  expect(new Set(ids).size).toBe(140);
  expect(ids).toEqual(Array.from({ length: 140 }, (_, i) => `m-${ i + 1 }`));
  controller.dispose();
});
