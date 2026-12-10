// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { RestoredThreadMerger } from '../models/RestoredThreadMerger';

import type { InjectionKey }             from 'vue';

import type { ChatController }           from '../controller/ChatController';
import type { ThreadState }              from '../models/Thread';
import type { MessageId, ThreadId }      from '../types/chat';
import type { RestoringThreadPersister } from './RestoringThreadPersister';

/** What the restore needs from the open chat. */
export type RestoringChat = Pick<ChatController, 'thread' | 'serialize' | 'persistThread' | 'adoptMissingThread' | 'removalsBeforeMerge'>;

export interface ThreadDbRestoreOptions {
  /** The tab's own thread id; the chat is already open under it, empty. */
  id:      ThreadId;
  chat:    RestoringChat;
  /** Keeps the chat's saves of `id` back until the read settles. */
  holder:  RestoringThreadPersister;
  /** Reads the durable copy (throws when the database is unavailable) and writes through the normal save path. */
  store:   { loadAsync(id: ThreadId): Promise<ThreadState | null>; save(state: ThreadState): void };
  /** Merge a found copy into the open chat (settings a person changed meanwhile win). */
  adopt:   (state: ThreadState) => void;
  /** Point the tab at `id` once the restore settles. */
  linkTab: (id: ThreadId) => void;
  deadlineMs?: number;
  attempts?:   number;
}

/** What a live writer needs to wait for a pending restore of its thread before writing over it. */
export interface PendingThreadRestore {
  readonly id:      ThreadId;
  readonly pending: boolean;
  /** Resolves when the restore ends: true when the open chat now holds the settled thread, false when it closed or moved on. */
  settled(): Promise<boolean>;
}

/** ChatPage provides its restore (or null) so the composer's remote session can wait for it. */
export const PENDING_THREAD_RESTORE: InjectionKey<PendingThreadRestore | null> = Symbol('chat:pending-thread-restore');

type Outcome = { kind: 'found'; state: ThreadState } | { kind: 'missing' } | { kind: 'unavailable' };

const UNAVAILABLE: Outcome = { kind: 'unavailable' };

/**
 * Restores a tab's thread from the database under the tab's own id.
 *
 * The chat opens empty under that id and its saves are held. When the read
 * settles, the stored copy and everything made live meanwhile are merged by
 * producer identity (or legacy id) and saved once. A read that never settles
 * ends as "database unavailable" after a deadline: the id stays, and the live
 * state is saved once as a partial snapshot (append-only in the store, so it
 * can't erase stored history) that carries what the chat deliberately set
 * (`settingsPatch`), so the store keeps its stored state and merges only that
 * in (see LiveThreadStateMerge).
 * A new chat started during the read, a closed tab, or an app quit each save
 * the old thread's live state under its own id instead of losing it.
 */
export class ThreadDbRestore implements PendingThreadRestore {
  static readonly DEADLINE_MS = 30_000;
  static readonly ATTEMPTS = 5;

  private isSettled = false;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private readonly whenSettled: Promise<boolean>;
  private release!: (holdsThread: boolean) => void;
  /** The old thread's live state, captured when the tab moved to a new chat during the read. */
  private detached: { live: ThreadState; removed: ReadonlySet<MessageId> } | null = null;

  constructor(private readonly opts: ThreadDbRestoreOptions) {
    opts.holder.hold(opts.id);
    this.whenSettled = new Promise(resolve => { this.release = resolve });
  }

  get id(): ThreadId {
    return this.opts.id;
  }

  /** True until the read settles, times out, or the restore is flushed. */
  get pending(): boolean {
    return !this.isSettled;
  }

  /**
   * Resolves when the restore ends for the open chat: true once the found / missing / unavailable
   * outcome is merged in (the chat holds the settled thread); false when the tab or app closed
   * first (flush) or the chat moved to another thread (detach), so a waiting writer must not act.
   * Never rejects.
   */
  settled(): Promise<boolean> {
    return this.whenSettled;
  }

  /** Read the stored copy and finish the restore. */
  async run(): Promise<void> {
    const deadline = new Promise<Outcome>(resolve => {
      this.deadline = setTimeout(() => resolve(UNAVAILABLE), this.opts.deadlineMs ?? ThreadDbRestore.DEADLINE_MS);
    });
    const outcome = await Promise.race([this.read(), deadline]);
    try { this.finish(outcome) } finally { this.release(this.opts.chat.thread.value.id === this.opts.id) }
  }

  /** Call BEFORE the chat switches to a new thread: the old thread is saved under its own id when the read settles. */
  detach(): void {
    const { chat } = this.opts;
    if (this.isSettled || this.detached || chat.thread.value.id !== this.opts.id) return;
    this.detached = { live: chat.serialize(), removed: chat.removalsBeforeMerge() };
    // The open chat leaves this thread: nothing live waits on its stored copy any more.
    this.release(false);
  }

  /**
   * The tab is closing or the app is quitting while the read is pending.
   * Save the live state once through the normal save path, marked partial
   * so the store only appends it, and end the restore.
   */
  flush(): void {
    if (this.isSettled) return;
    this.settle();
    this.release(false);
    const held = this.opts.holder.release(this.opts.id);
    const live = this.detached?.live ?? (this.opts.chat.thread.value.id === this.opts.id ? this.opts.chat.serialize() : held);
    if (live && (held || this.hasContent(live))) this.opts.store.save({ ...live, partialHistory: true });
  }

  private async read(): Promise<Outcome> {
    const attempts = this.opts.attempts ?? ThreadDbRestore.ATTEMPTS;
    // Restored tabs mount at app start, often before Postgres is reachable: retry a failure instead of treating it as "not found".
    for (let attempt = 0; attempt < attempts && !this.isSettled; attempt++) {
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
    if (this.isSettled) return;
    this.settle();
    if (this.detached) return this.saveDetached(outcome, this.opts.holder.release(this.opts.id));
    const { chat } = this.opts;
    if (chat.thread.value.id !== this.opts.id) {
      this.opts.holder.release(this.opts.id);
      return;
    }
    // Merge while saves are still held, so the merge can't write on its own; one save follows.
    let held: ThreadState | null;
    try {
      if (outcome.kind === 'found') {
        // The chat's adoption path uses RestoredThreadMerger, so a restored
        // partial and a resumed final reconcile by producer identity here.
        this.opts.adopt(outcome.state);
      } else if (outcome.kind === 'missing') {
        // Nothing stored under the id: what the chat holds is the whole thread.
        chat.adoptMissingThread();
      }
      // Unavailable: the chat stays partial with unknown settings, so its saves only append
      // messages and the human-changed settings, and the next open completes it.
    } finally {
      // The latest held save is never dropped: the open chat holds a superset of it, so this one save carries it.
      held = this.opts.holder.release(this.opts.id);
    }
    this.opts.linkTab(this.opts.id);
    if (outcome.kind === 'found' || held || this.hasContent(chat.serialize())) chat.persistThread();
  }

  private settle(): void {
    this.isSettled = true;
    clearTimeout(this.deadline);
  }

  private saveDetached(outcome: Outcome, held: ThreadState | null): void {
    const { live, removed } = this.detached!;
    if (!held && !this.hasContent(live)) return;
    if (outcome.kind === 'found') return this.opts.store.save(new RestoredThreadMerger(removed).state(outcome.state, live));
    // Nothing stored: the live state is the whole thread, settings included.
    const { partialHistory: _partial, settingsPatch: _patch, ...complete } = live;
    this.opts.store.save(outcome.kind === 'missing' ? complete : { ...live, partialHistory: true });
  }

  /** Anything the chat made live: items, or a setting it deliberately set (a recorded edit is always saved). */
  private hasContent(state: ThreadState): boolean {
    return state.thread.messages.length > 0 || state.queue.length > 0 || state.staged.length > 0 || state.artifacts.length > 0
      || Object.keys(state.settingsPatch ?? {}).length > 0;
  }
}
