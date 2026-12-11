// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ChatPaneItemIdentity } from './pane/ChatPaneItemIdentity';

import type { ChatPaneController, ChatPaneViewState } from './pane/ChatPaneController';
import type { ChatPaneHandle } from './pane/ChatPaneInjection';
import type { ChatPaneIconName } from './pane/ChatPaneBodyMeta';
import type { ChatPaneItem, ChatPaneShowEvent } from '@pkg/shared/chatPane';

export interface ChatPaneChipTarget {
  item:     ChatPaneItem;
  /** Thread recorded on the chip (the root chat that owns the pane). */
  threadId: string;
}

const PDF = /\.pdf$/i;
const IMAGE = /\.(png|jpe?g|gif|webp|svg|bmp|avif)$/i;
const MEDIA = /\.(mp3|wav|ogg|m4a|flac|aac|mp4|webm|mov|m4v)$/i;

/**
 * What a "Showing in pane" chip does with the pane (CHAT_PANE_CONTROLLER_KEY):
 * a click asks it to show the chip's item again as the human's request (so a
 * pane they closed reopens), and the chip is pressed while the open pane
 * shows its item. Without a pane handle a click does nothing.
 */
export class ChatPaneChipActivation {
  constructor(
    private readonly pane: ChatPaneHandle | null | undefined,
    private readonly identity = new ChatPaneItemIdentity(),
    private readonly createRequestId: () => string = () => globalThis.crypto.randomUUID(),
    private readonly now: () => number = Date.now,
  ) {}

  /** Sends the show request; returns it, or null when no pane is available. */
  activate(chip: ChatPaneChipTarget, currentThreadId: string | undefined): ChatPaneShowEvent | null {
    if (!this.pane) return null;
    const threadId = currentThreadId?.trim() || chip.threadId;
    if (!threadId) return null;
    const event: ChatPaneShowEvent = {
      requestId: this.createRequestId(),
      threadId,
      item:      chip.item,
      origin:    'user',
      shownAt:   new Date(this.now()).toISOString(),
    };
    void this.pane.show(event).catch(() => undefined);
    return event;
  }

  /** True when the pane is open on this item. */
  isPressed(state: Pick<ChatPaneViewState, 'open' | 'item'> | null | undefined, item: ChatPaneItem): boolean {
    return !!state?.open && this.identity.same(state.item, item);
  }

  /** Reports the pressed state now and on every pane change; returns the unsubscribe. */
  track(controller: ChatPaneController, item: ChatPaneItem, onPressed: (pressed: boolean) => void): () => void {
    onPressed(this.isPressed(controller.snapshot(), item));
    return controller.subscribe(state => onPressed(this.isPressed(state, item)));
  }

  /** The pane header's glyph for this item, so chip and pane match. */
  icon(item: ChatPaneItem): ChatPaneIconName {
    if (item.kind === 'url') return 'browser';
    if (item.kind === 'artifact') return 'document';
    const name = item.kind === 'file' ? (item.name || item.path) : '';
    if (PDF.test(name)) return 'pdf';
    if (IMAGE.test(name)) return 'image';
    if (MEDIA.test(name)) return 'media';
    return 'document';
  }
}
