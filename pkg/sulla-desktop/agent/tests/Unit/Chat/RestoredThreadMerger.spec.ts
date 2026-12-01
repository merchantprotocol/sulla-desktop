// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// The merge a restored chat uses: stored first, live wins by id, live-only after, removed ids never return.
import { describe, expect, it, vi } from 'vitest';

vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: vi.fn(() => Promise.resolve()), on: vi.fn(), removeListener: vi.fn() } }));

import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { RestoredThreadMerger } from '@pkg/pages/chat/models/RestoredThreadMerger';
import { asMessageId, asThreadId } from '@pkg/pages/chat/types/chat';

const message = (id: string, text = id) => ({ id: asMessageId(id), kind: 'user', createdAt: 1, text }) as any;
const ids = (items: readonly { id: string }[]) => items.map(item => String(item.id));

describe('RestoredThreadMerger', () => {
  // risk: data loss — live edits, live-only items and stored items must all survive the merge.
  it('keeps stored order, lets the live copy win by id and appends live-only items', () => {
    const merged = new RestoredThreadMerger().list([message('a'), message('b', 'stored b')], [message('b', 'live b'), message('c')]);
    expect(ids(merged)).toEqual(['a', 'b', 'c']);
    expect(merged[1].text).toBe('live b');
  });

  // risk: data integrity — an id removed live must not come back from an older stored copy.
  it('drops a stored item removed live', () => {
    expect(ids(new RestoredThreadMerger(new Set(['b'])).list([message('a'), message('b')], [message('a')]))).toEqual(['a']);
  });
});

describe('a chat opened under an existing thread id', () => {
  // risk: data loss — a save before the stored copy is merged must not count as the complete thread.
  it('saves partial snapshots until the stored history is merged', () => {
    const chat = new ChatController({ threadId: asThreadId('t-existing') });
    expect(chat.serialize().partialHistory).toBe(true);
    chat.mergeCanonicalHistory([]);
    expect(chat.serialize().partialHistory).toBeUndefined();
  });

  // risk: data integrity — regenerate during the read removed replies the stored copy still holds.
  it('does not bring back replies a regenerate removed before the merge', () => {
    const chat = new ChatController({ threadId: asThreadId('t-existing') });
    chat.appendMessage(message('u1'));
    chat.appendMessage({ id: asMessageId('r1'), kind: 'sulla', createdAt: 1, text: 'old reply' } as any);
    chat.regenerate(asMessageId('r1'));
    chat.mergeCanonicalHistory([message('u1'), { id: asMessageId('r1'), kind: 'sulla', createdAt: 1, text: 'old reply' } as any]);
    expect(ids(chat.messages.value)).toEqual(['u1']);
  });
});
