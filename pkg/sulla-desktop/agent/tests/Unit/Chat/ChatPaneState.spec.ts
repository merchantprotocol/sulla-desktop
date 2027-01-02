// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it } from 'vitest';

import { CHAT_PANE_SHOW_CHANNEL, type ChatPaneItem, type ChatPaneShowEvent } from '@pkg/shared/chatPane';
import { ChatPaneController } from '@pkg/pages/chat/services/pane/ChatPaneController';
import { ChatPaneShowListener } from '@pkg/pages/chat/services/pane/ChatPaneShowListener';
import { ChatPaneStateStore, type ChatPaneStorage } from '@pkg/pages/chat/services/pane/ChatPaneStateStore';

class MemoryStorage implements ChatPaneStorage {
  readonly values = new Map<string, string>();
  getItem(key: string): string | null { return this.values.get(key) ?? null }
  setItem(key: string, value: string): void { this.values.set(key, value) }
  removeItem(key: string): void { this.values.delete(key) }
}

class FakeIpc {
  readonly listeners = new Map<string, Set<(event: unknown, ...args: any[]) => void>>();
  on(channel: string, listener: (event: unknown, ...args: any[]) => void): void {
    if (!this.listeners.has(channel)) this.listeners.set(channel, new Set());
    this.listeners.get(channel)!.add(listener);
  }
  removeListener(channel: string, listener: (event: unknown, ...args: any[]) => void): void { this.listeners.get(channel)?.delete(listener) }
  emit(channel: string, payload: unknown): void { for (const listener of this.listeners.get(channel) ?? []) listener({}, payload) }
}

const playbook: ChatPaneItem = { kind: 'file', fileId: 'file-playbook', path: 'Projects/demo/Playbook.html', name: 'Playbook.html' };
const review: ChatPaneItem = { kind: 'file', fileId: 'file-review', path: 'Projects/demo/Review.pdf', name: 'Review.pdf' };
const page: ChatPaneItem = { kind: 'url', url: 'https://example.com/pull/47', title: 'PR 47' };

let sequence = 0;
function show(threadId: string, item: ChatPaneItem, origin: 'agent' | 'user', requestId = `req-${ ++sequence }`): ChatPaneShowEvent {
  return { requestId, threadId, item, origin, shownAt: '2026-11-29T18:40:00.000Z' };
}

describe('chat pane per-chat state', () => {
  it('keeps two chats’ ratio and active item independent across a restart', () => {
    // risk: data accuracy — one chat's split or item leaking into another, or being lost on restart
    const storage = new MemoryStorage();
    const first = new ChatPaneController('thread-a', new ChatPaneStateStore(storage));
    const second = new ChatPaneController('thread-b', new ChatPaneStateStore(storage));

    first.apply(show('thread-a', playbook, 'agent'));
    first.setRatio(41);
    second.apply(show('thread-b', page, 'agent'));
    second.setRatio(25);

    // Simulated restart: brand-new store and controllers over the same storage.
    const restartedStore = new ChatPaneStateStore(storage);
    const a = new ChatPaneController('thread-a', restartedStore).snapshot();
    const b = new ChatPaneController('thread-b', restartedStore).snapshot();
    expect(a).toMatchObject({ ratio: 41, item: playbook, open: true });
    expect(b).toMatchObject({ ratio: 25, item: page, open: true });

    const fresh = new ChatPaneController('thread-c', restartedStore).snapshot();
    expect(fresh).toMatchObject({ ratio: 30, item: null, open: false });
  });

  it('clamps the chat share to 22–60% for drags, keyboard nudges and corrupted storage', () => {
    // risk: data accuracy — a split that hides the chat or the pane entirely
    const storage = new MemoryStorage();
    const controller = new ChatPaneController('thread-a', new ChatPaneStateStore(storage));
    controller.setRatio(5);
    expect(controller.snapshot().ratio).toBe(22);
    controller.setRatio(95);
    expect(controller.snapshot().ratio).toBe(60);
    controller.setRatio(40);
    controller.nudgeRatio(2);
    expect(controller.snapshot().ratio).toBe(42);
    controller.setRatio(59);
    controller.nudgeRatio(2);
    expect(controller.snapshot().ratio).toBe(60);

    storage.setItem(`${ ChatPaneStateStore.KEY_PREFIX }thread-x`, JSON.stringify({ ratio: 3, item: playbook, open: true }));
    expect(new ChatPaneController('thread-x', new ChatPaneStateStore(storage)).snapshot().ratio).toBe(22);
  });

  it('never reopens a pane the user closed for an agent show, but records the item', () => {
    // risk: focus/permission policy — agents reopening a pane the user dismissed
    const storage = new MemoryStorage();
    const controller = new ChatPaneController('thread-a', new ChatPaneStateStore(storage));
    expect(controller.apply(show('thread-a', playbook, 'agent'))).toBe('shown');
    controller.close();

    expect(controller.apply(show('thread-a', review, 'agent'))).toBe('recorded');
    expect(controller.snapshot()).toMatchObject({ open: false, userClosed: true, item: review });

    // It stays closed after a restart too.
    const restarted = new ChatPaneController('thread-a', new ChatPaneStateStore(storage));
    expect(restarted.apply(show('thread-a', page, 'agent'))).toBe('recorded');
    expect(restarted.snapshot()).toMatchObject({ open: false, item: page });
  });

  // Story: Jonathon can explicitly open a file or focused artifact after closing the drawer, including after a persisted-state reload
  // Asked: 2027-01-01 · Source: Epic F frozen brief and acceptance criteria
  // Catches: explicit reopen failing to clear userClosed/open the drawer for a new item or the same item after closing/reloading
  it('honors explicit reopen after close for different and same items, including persisted userClosed state', () => {
    const storage = new MemoryStorage();
    const controller = new ChatPaneController('thread-a', new ChatPaneStateStore(storage));
    controller.apply(show('thread-a', playbook, 'agent'));
    controller.close();
    expect(controller.apply({ ...show('thread-a', review, 'agent'), reopenIfClosed: true })).toBe('shown');
    expect(controller.snapshot()).toMatchObject({ open: true, userClosed: false, item: review });

    controller.close();
    const previousCount = controller.snapshot().showCount;
    expect(controller.apply({ ...show('thread-a', review, 'agent'), reopenIfClosed: true })).toBe('shown');
    expect(controller.snapshot()).toMatchObject({ open: true, userClosed: false, item: review, showCount: previousCount + 1 });

    controller.close();
    const reloaded = new ChatPaneController('thread-a', new ChatPaneStateStore(storage));
    expect(reloaded.snapshot()).toMatchObject({ open: false, userClosed: true });
    expect(reloaded.apply({ ...show('thread-a', playbook, 'agent'), reopenIfClosed: true })).toBe('shown');
    expect(reloaded.snapshot()).toMatchObject({ open: true, userClosed: false, item: playbook });
  });

  // Story: Jonathon can rely on passive drawer updates staying closed after dismissing the drawer
  // Asked: 2027-01-01 · Source: Epic F frozen brief and acceptance criteria
  // Catches: a passive agent show implicitly overriding the user's close
  it('keeps a user-closed drawer closed for a passive show without explicit reopen', () => {
    const controller = new ChatPaneController('thread-a', new ChatPaneStateStore(new MemoryStorage()));
    controller.apply(show('thread-a', playbook, 'agent'));
    controller.close();
    expect(controller.apply(show('thread-a', review, 'agent'))).toBe('recorded');
    expect(controller.snapshot()).toMatchObject({ open: false, userClosed: true, item: review });
  });

  it('reopens on a user-origin show (chip click) after the user closed it', () => {
    // risk: business rule — a chip click must bring the item back
    const controller = new ChatPaneController('thread-a', new ChatPaneStateStore(new MemoryStorage()));
    controller.apply(show('thread-a', playbook, 'agent'));
    controller.close();
    expect(controller.apply(show('thread-a', playbook, 'user'))).toBe('shown');
    expect(controller.snapshot()).toMatchObject({ open: true, userClosed: false, item: playbook });

    // After the user reopened it, agent shows replace the item again.
    expect(controller.apply(show('thread-a', review, 'agent'))).toBe('shown');
    expect(controller.snapshot().item).toEqual(review);
  });

  it('ignores a repeated requestId and a re-show of the item already showing', () => {
    // risk: duplicate items from double triggers
    const controller = new ChatPaneController('thread-a', new ChatPaneStateStore(new MemoryStorage()));
    const first = show('thread-a', playbook, 'agent', 'req-same');
    expect(controller.apply(first)).toBe('shown');
    const countAfterFirst = controller.snapshot().showCount;

    expect(controller.apply({ ...first, item: review })).toBe('duplicate');
    expect(controller.snapshot().item).toEqual(playbook);

    expect(controller.apply(show('thread-a', { ...playbook, name: 'Playbook.html' }, 'agent'))).toBe('unchanged');
    expect(controller.apply(show('thread-a', { kind: 'url', url: 'https://user:secret@example.com/pull/47' }, 'agent'))).toBe('shown');
    expect(controller.apply(show('thread-a', { kind: 'url', url: 'https://example.com/pull/47' }, 'user'))).toBe('unchanged');
    expect(controller.snapshot().showCount).toBe(countAfterFirst + 1);
  });

  it('listener applies only its own thread’s events and stops cleanly', () => {
    // risk: tenant isolation between chats — a hidden worker stealing another chat's pane
    const ipc = new FakeIpc();
    const mine = new ChatPaneController('thread-a', new ChatPaneStateStore(new MemoryStorage()));
    const forwarded: string[] = [];
    const listener = new ChatPaneShowListener(ipc, mine, (outcome, event) => forwarded.push(`${ event.threadId }:${ outcome }`));
    listener.start();

    ipc.emit(CHAT_PANE_SHOW_CHANNEL, show('thread-b', review, 'agent'));
    expect(mine.snapshot()).toMatchObject({ item: null, open: false });
    expect(forwarded).toEqual([]);

    ipc.emit(CHAT_PANE_SHOW_CHANNEL, show('thread-a', playbook, 'agent'));
    expect(mine.snapshot()).toMatchObject({ item: playbook, open: true });
    expect(forwarded).toEqual(['thread-a:shown']);

    listener.stop();
    ipc.emit(CHAT_PANE_SHOW_CHANNEL, show('thread-a', review, 'user'));
    expect(mine.snapshot().item).toEqual(playbook);
  });

  it('shows A again after A → B → A with distinct requestIds', () => {
    // risk: data accuracy — the pane stuck on B because A was "already shown" earlier
    const controller = new ChatPaneController('thread-a', new ChatPaneStateStore(new MemoryStorage()));
    expect(controller.apply(show('thread-a', playbook, 'agent', 'req-a1'))).toBe('shown');
    expect(controller.apply(show('thread-a', review, 'agent', 'req-b'))).toBe('shown');
    expect(controller.apply(show('thread-a', playbook, 'agent', 'req-a2'))).toBe('shown');
    expect(controller.snapshot()).toMatchObject({ item: playbook, open: true, showCount: 3 });
    // A user chip click for B afterwards also brings B back.
    expect(controller.apply(show('thread-a', review, 'user', 'req-b2'))).toBe('shown');
    expect(controller.snapshot().item).toEqual(review);
  });

  it('a chat with no backend thread id yet accepts no pane events and persists nothing', () => {
    // risk: tenant isolation — every not-yet-created chat sharing one '' pane state
    const storage = new MemoryStorage();
    const ipc = new FakeIpc();
    const pending = new ChatPaneController('', new ChatPaneStateStore(storage));
    const forwarded: string[] = [];
    const listener = new ChatPaneShowListener(ipc, pending, outcome => forwarded.push(outcome));
    listener.start();

    ipc.emit(CHAT_PANE_SHOW_CHANNEL, show('', playbook, 'agent'));
    expect(pending.apply(show('', review, 'user'))).toBe('other-thread');
    pending.setRatio(45);
    expect(pending.snapshot()).toMatchObject({ item: null, open: false });
    expect(forwarded).toEqual([]);
    expect(storage.values.size).toBe(0);
    listener.stop();
  });
});
