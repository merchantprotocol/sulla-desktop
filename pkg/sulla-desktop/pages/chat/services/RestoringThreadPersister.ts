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
 * a default title and model), so saving it would overwrite the stored thread
 * state with placeholder values. Saves for a held thread are therefore kept
 * back; the owner releases the hold once the restored state is merged and
 * then saves the merged thread once. Every other thread passes straight
 * through to the wrapped persister.
 */
export class RestoringThreadPersister implements ThreadPersister {
  private readonly held = new Set<ThreadId>();

  constructor(private readonly inner: ThreadPersister) {}

  /** Keep back saves of `id` until release(id). */
  hold(id: ThreadId): void {
    this.held.add(id);
  }

  /** Stop holding `id`; later saves are written normally. */
  release(id: ThreadId): void {
    this.held.delete(id);
  }

  isHeld(id: ThreadId): boolean {
    return this.held.has(id);
  }

  save(state: ThreadState): void | Promise<void> {
    if (this.held.has(state.thread.id)) return;
    return this.inner.save(state);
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
