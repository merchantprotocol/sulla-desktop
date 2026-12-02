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

  const REMOTE = { accountId: 'acc', workspaceId: 'ws', threadId: 'remote_1', deviceId: 'd1', name: 'iMac' };
  const state = (over: Record<string, unknown> = {}, thread: Record<string, unknown> = {}) => ({
    thread: { id: 't', title: 'Stored', messages: [], ...thread }, model: { id: 'opus' }, queue: [], staged: [], artifacts: [], ...over,
  }) as any;

  // risk: data loss — a remote binding the live chat set during the read was dropped by the merge.
  it('keeps a remote binding the live chat set, and drops one it cleared', () => {
    const bound = new RestoredThreadMerger().state(state(), state({ settingsPatch: { remote: REMOTE } }, { title: 'New chat' }));
    expect(bound.thread.remote).toEqual(REMOTE);
    expect(bound.thread.title).toBe('Stored');
    expect(bound).not.toHaveProperty('settingsPatch');
    const cleared = new RestoredThreadMerger().state(state({}, { remote: REMOTE }), state({ settingsPatch: { remote: null } }));
    expect(cleared.thread).not.toHaveProperty('remote');
  });

  // risk: data loss — queued sends, staged attachments and artifacts made during the read were dropped or resurrected.
  it('merges queue, staged and artifacts by id and keeps live removals removed', () => {
    const stored = state({ queue: [message('q-old'), message('q-sent')], staged: [message('s-old')], artifacts: [message('a-old')] });
    const live = state({
      queue: [message('q-new')], staged: [message('s-new')], artifacts: [message('a-old', 'edited'), message('a-new')],
      settingsPatch: { removed: { queue: ['q-sent'] } },
    });
    const merged = new RestoredThreadMerger().state(stored, live);
    expect(ids(merged.queue)).toEqual(['q-old', 'q-new']);
    expect(ids(merged.staged)).toEqual(['s-old', 's-new']);
    expect(ids(merged.artifacts)).toEqual(['a-old', 'a-new']);
    expect((merged.artifacts[0] as any).text).toBe('edited');
  });
});
