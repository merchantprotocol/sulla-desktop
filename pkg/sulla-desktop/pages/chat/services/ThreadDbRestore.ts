// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { MessageEqualityComparator } from '@pkg/shared/MessageEqualityComparator';
import { MessageLogicalIdentity } from '@pkg/shared/MessageLogicalIdentity';

import { CanonicalThreadReconciler } from '../models/CanonicalThreadReconciler';
import type { InjectionKey } from 'vue';
import type { ChatController, ThreadHistoryPage, ThreadSaveDelta } from '../controller/ChatController';
import type { Message } from '../models/Message';
import type { ThreadState } from '../models/Thread';
import type { MessageId, ThreadId } from '../types/chat';
import type { ReleasedThreadSave, RestoringThreadPersister } from './RestoringThreadPersister';

export type RestoringChat = Pick<ChatController,
  'thread' | 'serializeCacheTail' | 'persistThread' | 'flushPersistence' | 'adoptMissingThread' | 'removalsBeforeMerge'> &
  Partial<Pick<ChatController, 'discardUnreconciledDirtyMessages' | 'hasPendingDirtyChanges' | 'pendingDirtyMessageIds'>>;

export interface ThreadDbRestoreOptions {
  id: ThreadId;
  chat: RestoringChat;
  holder: RestoringThreadPersister;
  store: {
    loadPageAsync(id: ThreadId, opts?: { preferDatabase?: boolean }): Promise<{ state: ThreadState | null; page: ThreadHistoryPage } | null>;
    saveDelta(delta: ThreadSaveDelta, acknowledge: () => void): void;
  };
  adopt: (state: ThreadState, page: ThreadHistoryPage) => void;
  linkTab: (id: ThreadId) => void;
  onMissing?: () => void;
  deadlineMs?: number;
  attempts?: number;
}

export interface PendingThreadRestore {
  readonly id: ThreadId;
  readonly pending: boolean;
  settled(): Promise<boolean>;
}

export const PENDING_THREAD_RESTORE: InjectionKey<PendingThreadRestore | null> = Symbol('chat:pending-thread-restore');

type Outcome = { kind: 'found'; state: ThreadState; page: ThreadHistoryPage } | { kind: 'missing' } | { kind: 'unavailable' };
const UNAVAILABLE: Outcome = { kind: 'unavailable' };

/** Restores a tab from one newest DB page while held writes remain message-id deltas. */
export class ThreadDbRestore implements PendingThreadRestore {
  static readonly DEADLINE_MS = 30_000;
  static readonly ATTEMPTS = 5;

  private isSettled = false;
  private deadline: ReturnType<typeof setTimeout> | undefined;
  private readonly whenSettled: Promise<boolean>;
  private release!: (holdsThread: boolean) => void;
  private detached: { live: ThreadState; removed: ReadonlySet<MessageId>; dirtyIds: readonly string[] } | null = null;
  private readonly initialMessageIds: ReadonlySet<string>;
  private readonly identity = new MessageLogicalIdentity();
  private readonly comparator = new MessageEqualityComparator();
  private readonly reconciler = new CanonicalThreadReconciler(this.identity, undefined, this.comparator);

  constructor(private readonly opts: ThreadDbRestoreOptions) {
    this.initialMessageIds = new Set(opts.chat.thread.value.messages.map(message => String(message.id)));
    opts.holder.hold(opts.id);
    this.whenSettled = new Promise(resolve => { this.release = resolve; });
  }

  get id(): ThreadId { return this.opts.id; }
  get pending(): boolean { return !this.isSettled; }
  settled(): Promise<boolean> { return this.whenSettled; }

  async run(): Promise<void> {
    const deadline = new Promise<Outcome>(resolve => {
      this.deadline = setTimeout(() => resolve(UNAVAILABLE), this.opts.deadlineMs ?? ThreadDbRestore.DEADLINE_MS);
    });
    const outcome = await Promise.race([this.read(), deadline]);
    try { this.finish(outcome); } finally { this.release(this.opts.chat.thread.value.id === this.opts.id); }
  }

  /** Call before switching threads; the snapshot is bounded to the local cache tail. */
  detach(): void {
    const { chat } = this.opts;
    if (this.isSettled || this.detached || chat.thread.value.id !== this.opts.id) return;
    this.detached = {
      live: chat.serializeCacheTail(),
      removed: chat.removalsBeforeMerge(),
      dirtyIds: chat.pendingDirtyMessageIds?.().map(String) ?? [],
    };
    this.release(false);
  }

  /**
   * Release held writes on mid-restore close or unload. Discards ONLY unreconciled
   * pre-restore/cached entries while preserving genuinely new post-mount mutations
   * (e.g. RemoteUnsentMessages.hold() or post-mount human sends/setting edits).
   */
  flush(): void {
    if (this.isSettled) return;
    this.settle();
    this.release(false);
    const held = this.opts.holder.releaseDelta(this.opts.id);
    if (this.detached) {
      this.saveDetached(UNAVAILABLE, held);
      return;
    }
    if (this.opts.chat.thread.value.id === this.opts.id) {
      if (this.initialMessageIds.size > 0) {
        this.opts.chat.discardUnreconciledDirtyMessages?.(this.initialMessageIds);
      }
      const hasDirty = this.opts.chat.hasPendingDirtyChanges?.() ?? false;
      const hasSettingsPatch = Object.keys(this.opts.chat.serializeCacheTail().settingsPatch ?? {}).length > 0;
      const hasPostMountHeld = this.hasPostMountHeldChanges(held);
      if (hasDirty || hasSettingsPatch || hasPostMountHeld) {
        this.opts.chat.persistThread();
        this.opts.chat.flushPersistence();
      } else {
        held?.acknowledge();
      }
      return;
    }
    if (held) {
      const filtered = this.filterPostMountHeld(held);
      if (filtered) this.saveHeld(filtered);
      else held.acknowledge();
    }
  }

  private async read(): Promise<Outcome> {
    const attempts = this.opts.attempts ?? ThreadDbRestore.ATTEMPTS;
    for (let attempt = 0; attempt < attempts && !this.isSettled; attempt++) {
      try {
        const page = await this.opts.store.loadPageAsync(this.opts.id, { preferDatabase: true });
        return page?.state ? { kind: 'found', state: page.state, page: page.page } : { kind: 'missing' };
      } catch (error) {
        console.error(`[ThreadDbRestore] history page read failed (attempt ${ attempt + 1 })`);
        if (attempt + 1 < attempts) await new Promise(resolve => setTimeout(resolve, 2_000 * (attempt + 1)));
      }
    }
    return UNAVAILABLE;
  }

  private finish(outcome: Outcome): void {
    if (this.isSettled) return;
    this.settle();
    const held = this.opts.holder.releaseDelta(this.opts.id);
    if (this.detached) return this.saveDetached(outcome, held);
    const { chat } = this.opts;
    if (chat.thread.value.id !== this.opts.id) return;
    try {
      if (outcome.kind === 'found') {
        const reconciliation = this.reconciler.reconcileMessages({
          canonical: outcome.state.thread.messages,
          live: chat.thread.value.messages,
          removedBeforeMerge: new Set([...chat.removalsBeforeMerge()].map(String)),
          page: outcome.page,
          isRemote: Boolean(outcome.state.thread.remote ?? chat.thread.value.remote),
          existingDirtyIds: this.collectExistingDirtyIds(held, chat.pendingDirtyMessageIds?.()),
        });
        this.opts.adopt(outcome.state, outcome.page);
        if (reconciliation.idsToDiscardFromDirty.length > 0) {
          chat.discardUnreconciledDirtyMessages?.(new Set(reconciliation.idsToDiscardFromDirty.map(String)));
        }
        if (held && reconciliation.dirtyToUpsert.length === 0 && !(chat.hasPendingDirtyChanges?.() ?? false)) {
          held.acknowledge();
        }
      } else if (outcome.kind === 'missing') {
        const reportMissing = !held && !this.hasContent(chat.serializeCacheTail());
        chat.adoptMissingThread();
        if (reportMissing) this.opts.onMissing?.();
      }
    } finally {
      // Any remaining unacknowledged dirty rows will be sent by persistThread below.
    }
    this.opts.linkTab(this.opts.id);
    if (outcome.kind === 'found' || held || this.hasContent(chat.serializeCacheTail())) chat.persistThread();
  }

  private settle(): void {
    this.isSettled = true;
    clearTimeout(this.deadline);
  }

  private saveHeld(held: ReleasedThreadSave): void {
    this.opts.store.saveDelta(held.delta, held.acknowledge);
  }

  private saveDetached(outcome: Outcome, held: ReleasedThreadSave | null): void {
    const { live, removed, dirtyIds } = this.detached ?? {
      live: this.opts.chat.serializeCacheTail(),
      removed: this.opts.chat.removalsBeforeMerge(),
      dirtyIds: this.opts.chat.pendingDirtyMessageIds?.().map(String) ?? [],
    };
    if (!held && !this.hasContent(live)) return;

    let merged: ThreadState = live;
    let messages: Message[];
    if (outcome.kind === 'found') {
      const existingDirtyIds = this.collectExistingDirtyIds(held, dirtyIds);
      const reconciled = this.reconciler.reconcileState(outcome.state, live, {
        removedBeforeMerge: new Set([...removed].map(String)),
        page: outcome.page,
        isRemote: Boolean(outcome.state.thread.remote ?? live.thread.remote),
        existingDirtyIds,
      });
      merged = reconciled.state;
      // Map held + debounced dirty messages through merged.thread.messages (reconciled timestamps/ids);
      // never send raw un-reconciled held rows.
      const dirtyIdSet = new Set(dirtyIds);
      const pendingMessages: Message[] = [
        ...(held?.delta.messages ?? []),
        ...live.thread.messages.filter(message => dirtyIdSet.has(String(message.id))),
      ];
      messages = this.reconcileHeldMessages(
        pendingMessages,
        merged.thread.messages,
        outcome.state.thread.messages,
      );
    } else {
      const rawMessages = held?.delta.messages ?? live.thread.messages;
      messages = this.initialMessageIds.size > 0 && outcome.kind === 'unavailable'
        ? rawMessages.filter(message => !this.initialMessageIds.has(String(message.id)))
        : [...rawMessages];
    }

    const removedMessageIds = new Set<string>([
      ...(held?.delta.removedMessageIds ?? []),
      ...[...removed].map(String),
    ]);
    // The saved state is partial only when the stored history was not fully read. A merged
    // complete page (or a thread the DB never had) is the whole thread (RestoredThreadMerger),
    // even though the live controller was mounted partial under its existing id.
    const partial = outcome.kind === 'unavailable' || (outcome.kind === 'found' && outcome.page.hasMore);
    // The cache copy holds only the live tail, without the stored rows, so it keeps the live mark.
    const cachePartial = partial || live.partialHistory === true;
    const state: ThreadState = {
      ...merged,
      ...(partial ? { partialHistory: true } : {}),
      thread: { ...merged.thread, messages: [] },
    };
    const cacheState: ThreadState = {
      ...live,
      ...(cachePartial ? { partialHistory: true } : {}),
      thread: { ...live.thread, messages: live.thread.messages.slice(-60) },
    };
    this.opts.store.saveDelta({ state, cacheState, messages, removedMessageIds: [...removedMessageIds] }, () => held?.acknowledge());
  }

  private reconcileHeldMessages(
    heldMessages: readonly Message[] | undefined,
    mergedMessages: readonly Message[],
    canonicalMessages: readonly Message[],
  ): Message[] {
    if (!heldMessages?.length) return [];

    const mergedById = new Map<string, Message>();
    for (const message of mergedMessages) mergedById.set(String(message.id), message);
    const mergedByLogical = this.identity.latestByKey(mergedMessages);

    const canonicalById = new Map<string, Message>();
    for (const message of canonicalMessages) canonicalById.set(String(message.id), message);
    const canonicalByLogical = this.identity.latestByKey(canonicalMessages);

    const out: Message[] = [];
    const seenIds = new Set<string>();
    for (const heldMessage of heldMessages) {
      const resolved = this.lookupMessage(heldMessage, mergedById, mergedByLogical);
      if (!resolved) continue;
      const resolvedId = String(resolved.id);
      if (seenIds.has(resolvedId)) continue;

      const durable = this.lookupMessage(resolved, canonicalById, canonicalByLogical);
      if (durable && this.comparator.sameMessage(resolved, durable)) continue;

      seenIds.add(resolvedId);
      out.push(resolved);
    }
    return out;
  }

  private lookupMessage(
    message: Message,
    byId: ReadonlyMap<string, Message>,
    byLogical: ReadonlyMap<string, Message>,
  ): Message | undefined {
    const logical = this.identity.resolve(message);
    if (logical) {
      const matched = byLogical.get(logical.key);
      if (matched) return matched;
      const legacy = byId.get(String(message.id));
      if (legacy && !this.identity.resolve(legacy)) return legacy;
      return undefined;
    }
    return byId.get(String(message.id));
  }

  private hasPostMountHeldChanges(held: ReleasedThreadSave | null): boolean {
    if (!held) return false;
    if (held.delta.removedMessageIds.length > 0) return true;
    if (Object.keys(held.delta.state.settingsPatch ?? {}).length > 0) return true;
    return held.delta.messages.some(message => !this.initialMessageIds.has(String(message.id)));
  }

  private filterPostMountHeld(held: ReleasedThreadSave): ReleasedThreadSave | null {
    const messages = this.initialMessageIds.size > 0
      ? held.delta.messages.filter(message => !this.initialMessageIds.has(String(message.id)))
      : [...held.delta.messages];
    const hasSettingsPatch = Object.keys(held.delta.state.settingsPatch ?? {}).length > 0;
    if (messages.length === 0 && held.delta.removedMessageIds.length === 0 && !hasSettingsPatch) {
      return null;
    }
    return {
      delta: { ...held.delta, messages },
      acknowledge: held.acknowledge,
    };
  }

  private collectExistingDirtyIds(
    held: ReleasedThreadSave | null,
    pendingDirtyIds?: readonly (MessageId | string)[],
  ): string[] | undefined {
    const ids = new Set<string>();
    for (const message of held?.delta.messages ?? []) ids.add(String(message.id));
    for (const id of pendingDirtyIds ?? []) ids.add(String(id));
    return ids.size > 0 ? [...ids] : undefined;
  }

  private hasContent(state: ThreadState): boolean {
    return state.thread.messages.length > 0 || state.queue.length > 0 || state.staged.length > 0 || state.artifacts.length > 0
      || Object.keys(state.settingsPatch ?? {}).length > 0;
  }
}
