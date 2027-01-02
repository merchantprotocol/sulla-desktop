// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { ChatPaneItem } from '@pkg/shared/chatPane';

import { ChatPaneItemIdentity } from './ChatPaneItemIdentity';

/** The subset of Web Storage the store needs; inject a fake in tests. */
export interface ChatPaneStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** What one chat remembers about its pane across restarts. */
export interface ChatPanePersistedState {
  /** Chat column share of the split, in percent. */
  ratio:      number;
  item:       ChatPaneItem | null;
  open:       boolean;
  /** Passive agent updates respect a user close; explicit shows with reopenIfClosed clear it. */
  userClosed: boolean;
  /** ISO time the active item was last shown. */
  shownAt:    string | null;
}

export const CHAT_PANE_DEFAULT_RATIO = 30;
export const CHAT_PANE_MIN_RATIO = 22;
export const CHAT_PANE_MAX_RATIO = 60;

/** Per-chat pane state keyed by backend thread id. Two chats never share an entry. */
export class ChatPaneStateStore {
  static readonly KEY_PREFIX = 'sulla.chat.pane.v1:';

  constructor(
    private readonly storage: ChatPaneStorage | null,
    private readonly identity: ChatPaneItemIdentity = new ChatPaneItemIdentity(),
  ) {}

  static clampRatio(value: number): number {
    if (!Number.isFinite(value)) return CHAT_PANE_DEFAULT_RATIO;
    return Math.min(CHAT_PANE_MAX_RATIO, Math.max(CHAT_PANE_MIN_RATIO, value));
  }

  static defaults(): ChatPanePersistedState {
    return { ratio: CHAT_PANE_DEFAULT_RATIO, item: null, open: false, userClosed: false, shownAt: null };
  }

  load(threadId: string): ChatPanePersistedState {
    const fallback = ChatPaneStateStore.defaults();
    const raw = this.read(threadId);
    if (!raw) return fallback;
    let parsed: unknown;
    try { parsed = JSON.parse(raw) } catch { return fallback }
    if (!parsed || typeof parsed !== 'object') return fallback;
    const value = parsed as Record<string, unknown>;
    const item = this.identity.sanitize(value.item);
    return {
      ratio:      typeof value.ratio === 'number' ? ChatPaneStateStore.clampRatio(value.ratio) : fallback.ratio,
      item,
      open:       item !== null && value.open === true,
      userClosed: value.userClosed === true,
      shownAt:    typeof value.shownAt === 'string' && !Number.isNaN(Date.parse(value.shownAt)) ? value.shownAt : null,
    };
  }

  save(threadId: string, state: ChatPanePersistedState): void {
    if (!this.storage || !threadId) return;
    const record: ChatPanePersistedState = { ...state, ratio: ChatPaneStateStore.clampRatio(state.ratio) };
    try { this.storage.setItem(this.key(threadId), JSON.stringify(record)) } catch { /* quota or disabled storage: keep in-memory state */ }
  }

  forget(threadId: string): void {
    if (!this.storage || !threadId) return;
    try { this.storage.removeItem(this.key(threadId)) } catch { /* ignore */ }
  }

  private read(threadId: string): string | null {
    if (!this.storage || !threadId) return null;
    try { return this.storage.getItem(this.key(threadId)) } catch { return null }
  }

  private key(threadId: string): string {
    return `${ ChatPaneStateStore.KEY_PREFIX }${ threadId }`;
  }
}
