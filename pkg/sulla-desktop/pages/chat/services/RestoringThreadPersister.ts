// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ThreadPersister, ThreadSaveDelta } from '../controller/ChatController';
import type { ThreadState } from '../models/Thread';
import type { Message } from '../models/Message';
import type { ThreadId } from '../types/chat';

interface HeldThreadSave {
  state: ThreadState;
  cacheState: ThreadState;
  messages: Map<string, Message>;
  removedMessageIds: Set<string>;
  acknowledgements: Array<() => void>;
}

export interface ReleasedThreadSave {
  delta: ThreadSaveDelta;
  acknowledge(): void;
}

/** Holds and unions renderer deltas until a page restore has established the metadata base. */
export class RestoringThreadPersister implements ThreadPersister {
  private readonly held = new Map<ThreadId, HeldThreadSave | null>();

  constructor(private readonly inner: ThreadPersister) {}

  hold(id: ThreadId): void {
    if (!this.held.has(id)) this.held.set(id, null);
  }

  /** Release a unioned message-id delta without acknowledging it before the DB write succeeds. */
  releaseDelta(id: ThreadId): ReleasedThreadSave | null {
    const held = this.held.get(id);
    this.held.delete(id);
    if (!held) return null;
    const delta: ThreadSaveDelta = {
      state: held.state,
      cacheState: held.cacheState,
      messages: [...held.messages.values()],
      removedMessageIds: [...held.removedMessageIds],
    };
    return { delta, acknowledge: () => { for (const acknowledge of held.acknowledgements) acknowledge(); } };
  }

  /** Legacy state view retained for existing restore callers. */
  release(id: ThreadId): ThreadState | null {
    const released = this.releaseDelta(id);
    return released ? {
      ...released.delta.state,
      thread: { ...released.delta.state.thread, messages: [...released.delta.messages] },
    } : null;
  }

  isHeld(id: ThreadId): boolean { return this.held.has(id); }

  heldSave(id: ThreadId): ThreadState | null {
    const held = this.held.get(id);
    return held ? { ...held.state, thread: { ...held.state.thread, messages: [...held.messages.values()] } } : null;
  }

  save(state: ThreadState): void | Promise<void> {
    return this.saveDelta({
      state: { ...state, thread: { ...state.thread, messages: [] } },
      cacheState: state,
      messages: state.thread.messages,
      removedMessageIds: [],
    }, () => {});
  }

  saveDelta(delta: ThreadSaveDelta, acknowledge: () => void): void | Promise<void> {
    const id = delta.state.thread.id;
    if (!this.held.has(id)) {
      if (this.inner.saveDelta) return this.inner.saveDelta(delta, acknowledge);
      const saved = this.inner.save(delta.cacheState);
      return Promise.resolve(saved).then(acknowledge);
    }
    const held = this.held.get(id) ?? {
      state: delta.state,
      cacheState: delta.cacheState,
      messages: new Map<string, Message>(),
      removedMessageIds: new Set<string>(),
      acknowledgements: [],
    };
    held.state = delta.state;
    held.cacheState = delta.cacheState;
    for (const message of delta.messages) {
      held.messages.set(String(message.id), message);
      held.removedMessageIds.delete(String(message.id));
    }
    for (const messageId of delta.removedMessageIds) {
      held.messages.delete(String(messageId));
      held.removedMessageIds.add(String(messageId));
    }
    held.acknowledgements.push(acknowledge);
    this.held.set(id, held);
  }

  refreshCache(state: ThreadState): void {
    const id = state.thread?.id;
    if (!id || this.held.has(id)) return;
    this.inner.refreshCache?.(state);
  }

  acknowledgeOutboxMessages(id: ThreadId, messageIds: readonly string[]): void {
    this.inner.acknowledgeOutboxMessages?.(id, messageIds);
  }

  load(id: ThreadId): ThreadState | null | Promise<ThreadState | null> { return this.inner.load(id); }
  list(): ThreadState[] | Promise<ThreadState[]> { return this.inner.list(); }
  remove(id: ThreadId): void | Promise<void> { return this.inner.remove(id); }
  flushThread(id: ThreadId): void | Promise<void> { return this.inner.flushThread?.(id); }
}
