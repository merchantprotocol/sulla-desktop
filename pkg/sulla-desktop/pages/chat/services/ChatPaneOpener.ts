// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ChatPaneItemKey } from '@pkg/shared/chatPaneReference';

import type { ChatPaneItem, ChatPaneShowEvent } from '@pkg/shared/chatPane';
import type { InjectionKey, Ref } from 'vue';

/**
 * What a transcript chip needs from the chat pane. ChatPage provides it; when
 * it isn't provided a chip click does nothing.
 */
export interface ChatPaneOpener {
  show(event: ChatPaneShowEvent): void;
  /** ChatPaneItemKey of the item the pane shows now, when the pane exposes it. */
  activeItemKey?: Readonly<Ref<string | null | undefined>>;
}

export const CHAT_PANE_OPENER_KEY: InjectionKey<ChatPaneOpener> = Symbol('chat-pane-opener');

export interface ChatPaneChipTarget {
  item:     ChatPaneItem;
  /** Thread recorded on the chip (the root chat that owns the pane). */
  threadId: string;
}

/**
 * A chip click: ask the pane to show the chip's item again. The request is
 * the human's ('user'), so it reopens a pane they had closed.
 */
export class ChatPaneChipActivation {
  constructor(
    private readonly opener: ChatPaneOpener | null | undefined,
    private readonly keys = new ChatPaneItemKey(),
    private readonly createRequestId: () => string = () => globalThis.crypto.randomUUID(),
    private readonly now: () => number = Date.now,
  ) {}

  /** Sends the show request; returns it, or null when no pane is available. */
  activate(chip: ChatPaneChipTarget, currentThreadId: string | undefined): ChatPaneShowEvent | null {
    if (!this.opener) return null;
    const threadId = currentThreadId?.trim() || chip.threadId;
    if (!threadId) return null;
    const event: ChatPaneShowEvent = {
      requestId: this.createRequestId(),
      threadId,
      item:      chip.item,
      origin:    'user',
      shownAt:   new Date(this.now()).toISOString(),
    };
    this.opener.show(event);
    return event;
  }

  /** True when the pane currently shows this chip's item. */
  isActive(item: ChatPaneItem): boolean {
    const active = this.opener?.activeItemKey?.value;
    return !!active && active === this.keys.of(item);
  }
}
