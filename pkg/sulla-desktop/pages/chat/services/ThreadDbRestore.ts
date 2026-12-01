// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RestoredThreadMerger } from '../models/RestoredThreadMerger';

import type { ChatController }           from '../controller/ChatController';
import type { ThreadState }              from '../models/Thread';
import type { MessageId, ThreadId }      from '../types/chat';
import type { RestoringThreadPersister } from './RestoringThreadPersister';

/** What the restore needs from the open chat. */
export type RestoringChat = Pick<ChatController, 'thread' | 'serialize' | 'persistThread' | 'mergeCanonicalHistory' | 'removalsBeforeMerge'>;

export interface ThreadDbRestoreOptions {
  /** The tab's own thread id; the chat is already open under it, empty. */
  id:      ThreadId;
  chat:    RestoringChat;
  /** Keeps the chat's saves of `id` back until the read settles. */
  holder:  RestoringThreadPersister;
  /** Reads the durable copy (throws when the database is unavailable) and writes through the normal save path. */
  store:   { loadAsync(id: ThreadId): Promise<ThreadState | null>; save(state: ThreadState): void };
  /** Merge a found copy into the open chat (the page keeps a model the human picked meanwhile). */
  adopt:   (state: ThreadState) => void;
  /** Point the tab at `id` once the restore settles. */
  linkTab: (id: ThreadId) => void;
  deadlineMs?: number;
  attempts?:   number;
}

type Outcome = { kind: 'found'; state: ThreadState } | { kind: 'missing' } | { kind: 'unavailable' };

const UNAVAILABLE: Outcome = { kind: 'unavailable' };

/**
 * Restores a tab's thread from the database under the tab's own id.
 *
 * The chat opens empty under that id and its saves are held. When the read
 * settles, the stored copy and everything made live meanwhile are merged and
 * saved once. A read that never settles ends as "database unavailable" after
 * a deadline: the id stays, and the live state is saved once as a partial
 * snapshot (append-only in the store, so it can't erase stored history).
 * A new chat started during the read, a closed tab, or an app quit each save
 * the old thread's live state under its own id instead of losing it.
 */
export class ThreadDbRestore {
  static readonly DEADLINE_MS = 30_000;
  static readonly ATTEMPTS = 5;

  private settled = false;
  /** The old thread's live state, captured when the tab moved to a new chat during the read. */
  private detached: { live: ThreadState; removed: ReadonlySet<MessageId> } | null = null;

  constructor(private readonly opts: ThreadDbRestoreOptions) {
    opts.holder.hold(opts.id);
  }

  get id(): ThreadId {
    return this.opts.id;
  }

  /** True until the read settles, times out, or the restore is flushed. */
  get pending(): boolean {
    return !this.settled;
  }

  /** Read the stored copy and finish the restore. */
  async run(): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<Outcome>(resolve => {
      timer = setTimeout(() => resolve(UNAVAILABLE), this.opts.deadlineMs ?? ThreadDbRestore.DEADLINE_MS);
    });
    try {
      this.finish(await Promise.race([this.read(), deadline]));
    } finally {
      clearTimeout(timer);
    }
  }

  /** Call BEFORE the chat switches to a new thread: the old thread is saved under its own id when the read settles. */
  detach(): void {
    const { chat } = this.opts;
    if (this.settled || this.detached || chat.thread.value.id !== this.opts.id) return;
    this.detached = { live: chat.serialize(), removed: chat.removalsBeforeMerge() };
  }

  /**
   * The tab is closing or the app is quitting while the read is pending.
   * Save the live state once through the normal save path, marked partial
   * so the store only appends it, and end the restore.
   */
  flush(): void {
    if (this.settled) return;
    this.settled = true;
    const held = this.opts.holder.release(this.opts.id);
    const live = this.detached?.live ?? (this.opts.chat.thread.value.id === this.opts.id ? this.opts.chat.serialize() : held);
    if (live && (held || this.hasContent(live))) this.opts.store.save({ ...live, partialHistory: true });
  }

  private async read(): Promise<Outcome> {
    const attempts = this.opts.attempts ?? ThreadDbRestore.ATTEMPTS;
    // Restored tabs mount at app start, often before Postgres is reachable: retry a failure instead of treating it as "not found".
    for (let attempt = 0; attempt < attempts && !this.settled; attempt++) {
      try {
        const state = await this.opts.store.loadAsync(this.opts.id);
        return state ? { kind: 'found', state } : { kind: 'missing' };
      } catch (e) {
        console.error(`[ThreadDbRestore] history DB read failed (attempt ${ attempt + 1 }):`, e);
        if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 2_000 * (attempt + 1)));
      }
    }
    return UNAVAILABLE;
  }

  private finish(outcome: Outcome): void {
    if (this.settled) return;
    this.settled = true;
    // The latest held save is never dropped: the open chat holds a superset of it, so the
    // merged save below carries it; a detached thread saves it merged under its own id.
    const held = this.opts.holder.release(this.opts.id);
    if (this.detached) return this.saveDetached(outcome, held);
    const { chat } = this.opts;
    if (chat.thread.value.id !== this.opts.id) return;
    if (outcome.kind === 'found') this.opts.adopt(outcome.state);
    // Nothing stored under the id: what the chat holds is the whole thread.
    else if (outcome.kind === 'missing') chat.mergeCanonicalHistory([]);
    // Unavailable: the chat stays partial, so its saves only append and the next open completes it.
    this.opts.linkTab(this.opts.id);
    if (outcome.kind === 'found' || held || chat.thread.value.messages.length > 0) chat.persistThread();
  }

  private saveDetached(outcome: Outcome, held: ThreadState | null): void {
    const { live, removed } = this.detached!;
    if (!held && !this.hasContent(live)) return;
    if (outcome.kind === 'found') return this.opts.store.save(new RestoredThreadMerger(removed).state(outcome.state, live));
    const { partialHistory: _partial, ...complete } = live;
    this.opts.store.save(outcome.kind === 'missing' ? complete : { ...live, partialHistory: true });
  }

  private hasContent(state: ThreadState): boolean {
    return state.thread.messages.length > 0 || state.queue.length > 0 || state.staged.length > 0;
  }
}
