// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// TabCaller.ts — Who is driving a browser tool call.
//
// A scheduled graph is identified by its TabOwner; any other agent by the
// thread it runs in (the same scope browser/tab already uses to derive tab
// ids). TabRegistry uses this identity to remember each caller's own tab, so
// a tool called without an assetId acts on that tab instead of whatever the
// human is looking at.

import type { TabOwner } from './TabRegistry';

export class TabCaller {
  readonly owner?: TabOwner;

  constructor(readonly threadId: string, owner?: TabOwner) {
    if (owner) this.owner = { ...owner };
  }

  /** Build the caller from a tool's graph state, plus its graph owner binding when it has one. */
  static fromToolState(state: { metadata?: Record<string, unknown> } | null | undefined, owner?: TabOwner): TabCaller {
    const metadata = state?.metadata ?? {};
    const thread = metadata.threadId ?? metadata.conversationId;
    const threadId = (typeof thread === 'string' || typeof thread === 'number') && String(thread).trim()
      ? String(thread).trim()
      : 'default';
    return new TabCaller(threadId, owner);
  }

  /**
   * A sessionless caller (no thread, no graph owner). Every such caller
   * shares one key, so it has no tab of its own to remember.
   */
  get anonymous(): boolean {
    return !this.owner && this.threadId === 'default';
  }

  /** Stable identity: the graph owner when bound, otherwise the thread. */
  get key(): string {
    return this.owner ? `${ this.owner.kind }:${ this.owner.sessionId }` : `thread:${ this.threadId }`;
  }
}
