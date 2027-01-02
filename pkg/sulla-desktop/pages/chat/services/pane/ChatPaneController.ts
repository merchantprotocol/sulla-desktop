// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatPaneItem, ChatPaneShowEvent } from '@pkg/shared/chatPane';

import { ChatPaneItemIdentity } from './ChatPaneItemIdentity';
import { ChatPaneStateStore, type ChatPanePersistedState } from './ChatPaneStateStore';

/** Everything the pane shell renders. `fullWidth` is per session, not persisted. */
export interface ChatPaneViewState extends ChatPanePersistedState {
  threadId:  string;
  fullWidth: boolean;
  /** Bumps whenever the active item is (re)shown so bodies can reset scroll/zoom. */
  showCount: number;
}

export type ChatPaneShowOutcome =
  | 'shown'          // the item is now in an open pane
  | 'unchanged'      // the same item was already showing; nothing duplicated
  | 'recorded'       // passive agent show after a user close: remembered, still closed
  | 'duplicate'      // this requestId was already applied
  | 'other-thread'   // the event belongs to another chat
  | 'invalid';       // malformed item

type Listener = (state: ChatPaneViewState) => void;

/** Applies show events and user actions for one chat's pane. */
export class ChatPaneController {
  static readonly REMEMBERED_REQUESTS = 256;

  private state: ChatPaneViewState;
  private readonly seenRequests = new Set<string>();
  private readonly listeners = new Set<Listener>();

  constructor(
    readonly threadId: string,
    private readonly store: ChatPaneStateStore,
    private readonly identity: ChatPaneItemIdentity = new ChatPaneItemIdentity(),
    private readonly now: () => Date = () => new Date(),
  ) {
    this.state = { ...store.load(threadId), threadId, fullWidth: false, showCount: 0 };
  }

  snapshot(): ChatPaneViewState {
    return { ...this.state };
  }

  subscribe(listener: Listener): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener) };
  }

  apply(event: ChatPaneShowEvent): ChatPaneShowOutcome {
    // A chat without a backend thread id yet owns no pane events (an empty id must never match an empty id).
    if (!event || !this.threadId || event.threadId !== this.threadId) return 'other-thread';
    if (typeof event.requestId !== 'string' || !event.requestId) return 'invalid';
    if (this.seenRequests.has(event.requestId)) return 'duplicate';
    const item = this.identity.sanitize(event.item);
    if (!item) return 'invalid';
    this.rememberRequest(event.requestId);
    const shownAt = this.shownAt(event.shownAt);

    if (event.origin === 'user') return this.showForUser(item, shownAt);
    return this.showForAgent(item, shownAt, Boolean(event.reopenIfClosed));
  }

  /** Reopen the pane on its current item (e.g. a restore control). */
  open(): void {
    if (!this.state.item) return;
    this.update({ open: true, userClosed: false });
  }

  close(): void {
    this.update({ open: false, userClosed: true, fullWidth: false });
  }

  toggleFullWidth(): void {
    if (!this.state.open) return;
    this.update({ fullWidth: !this.state.fullWidth });
  }

  setRatio(ratio: number): void {
    const next = ChatPaneStateStore.clampRatio(ratio);
    if (next === this.state.ratio) return;
    this.update({ ratio: next });
  }

  nudgeRatio(delta: number): void {
    this.setRatio(this.state.ratio + delta);
  }

  private showForUser(item: ChatPaneItem, shownAt: string): ChatPaneShowOutcome {
    const alreadyShowing = this.state.open && this.identity.same(this.state.item, item);
    if (alreadyShowing) {
      this.update({ item, userClosed: false });
      return 'unchanged';
    }
    this.update({ item, open: true, userClosed: false, shownAt, showCount: this.state.showCount + 1 });
    return 'shown';
  }

  private showForAgent(item: ChatPaneItem, shownAt: string, reopenIfClosed = false): ChatPaneShowOutcome {
    const sameItem = this.identity.same(this.state.item, item);
    if (this.state.userClosed && !reopenIfClosed) {
      // Passive updates respect a user close; explicit shows can reopen the pane.
      this.update(sameItem ? { item } : { item, shownAt });
      return 'recorded';
    }
    if (sameItem && this.state.open) {
      this.update({ item, ...(reopenIfClosed ? { userClosed: false } : {}) });
      return 'unchanged';
    }
    this.update({ item, open: true, ...(reopenIfClosed ? { userClosed: false } : {}), shownAt, showCount: this.state.showCount + 1 });
    return 'shown';
  }

  private update(patch: Partial<ChatPaneViewState>): void {
    this.state = { ...this.state, ...patch };
    const { ratio, item, open, userClosed, shownAt } = this.state;
    if (this.threadId) this.store.save(this.threadId, { ratio, item, open, userClosed, shownAt });
    for (const listener of [...this.listeners]) listener(this.snapshot());
  }

  private rememberRequest(requestId: string): void {
    this.seenRequests.add(requestId);
    if (this.seenRequests.size <= ChatPaneController.REMEMBERED_REQUESTS) return;
    const oldest = this.seenRequests.values().next().value;
    if (oldest !== undefined) this.seenRequests.delete(oldest);
  }

  private shownAt(value: unknown): string {
    if (typeof value === 'string' && !Number.isNaN(Date.parse(value))) return new Date(value).toISOString();
    return this.now().toISOString();
  }
}
