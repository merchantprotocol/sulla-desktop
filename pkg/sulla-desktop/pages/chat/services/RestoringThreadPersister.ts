// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ThreadPersister } from '../controller/ChatController';
import type { ThreadState }     from '../models/Thread';
import type { ThreadId }        from '../types/chat';

/**
 * Persister for a tab that is still restoring its own thread.
 *
 * When a tab's browser-cache copy is missing, the chat mounts with the tab's
 * EXISTING thread id while the durable copy loads from the database. Until
 * that read settles, the chat only holds what arrived live (backend sync,
 * a default title and model), so writing it would overwrite the stored thread
 * state with placeholder values. Saves for a held thread are therefore kept
 * back, never dropped: the latest one is buffered, and release(id) hands it
 * to the owner, which merges it with the restored state and saves the result
 * once. Every other thread passes straight through to the wrapped persister.
 */
export class RestoringThreadPersister implements ThreadPersister {
  private readonly held = new Map<ThreadId, ThreadState | null>();

  constructor(private readonly inner: ThreadPersister) {}

  /** Keep back saves of `id` until release(id). */
  hold(id: ThreadId): void {
    if (!this.held.has(id)) this.held.set(id, null);
  }

  /** Stop holding `id` and return the latest save kept back, if any. Later saves are written normally. */
  release(id: ThreadId): ThreadState | null {
    const latest = this.held.get(id) ?? null;
    this.held.delete(id);
    return latest;
  }

  isHeld(id: ThreadId): boolean {
    return this.held.has(id);
  }

  /** The latest save kept back for `id`, without releasing it. */
  heldSave(id: ThreadId): ThreadState | null {
    return this.held.get(id) ?? null;
  }

  save(state: ThreadState): void | Promise<void> {
    if (!this.held.has(state.thread.id)) return this.inner.save(state);
    this.held.set(state.thread.id, state);
  }

  load(id: ThreadId): ThreadState | null | Promise<ThreadState | null> {
    return this.inner.load(id);
  }

  list(): ThreadState[] | Promise<ThreadState[]> {
    return this.inner.list();
  }

  remove(id: ThreadId): void | Promise<void> {
    return this.inner.remove(id);
  }
}
