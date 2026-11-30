/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */

import { ref, type Ref } from 'vue';

/** Window event the left rail's File Explorer button fires (AgentRouter → the visible chat). */
export const TOGGLE_CHAT_FILES_EVENT = 'sulla:toggle-chat-files';
/** Window event a chat fires so the left rail can show its File Explorer button as pressed. */
export const CHAT_FILES_STATE_EVENT = 'sulla:chat-files-state-changed';

/**
 * Open/closed state of one chat tab's "Files in this chat" drawer.
 *
 * Every chat tab owns one instance. Only the visible tab answers the rail's
 * toggle, and each change (or the tab becoming visible again) announces the
 * state so the rail's button reflects the chat in front of the user.
 */
export class ChatFilesDrawerState {
  readonly open: Ref<boolean> = ref(false);

  constructor(
    private readonly events: Pick<Window, 'dispatchEvent'>,
    private readonly isVisible: () => boolean,
  ) {}

  /** The rail button: flips this chat's drawer, but only when this chat is the one on screen. */
  toggleFromRail(): void {
    if (!this.isVisible()) return;
    this.set(!this.open.value);
  }

  close(): void {
    this.set(false);
  }

  set(open: boolean): void {
    this.open.value = open;
    this.announce();
  }

  /** Tell the rail this chat's current state (called when the tab becomes visible again). */
  announce(): void {
    this.events.dispatchEvent(new CustomEvent(CHAT_FILES_STATE_EVENT, { detail: { open: this.open.value } }));
  }
}

/**
 * The left rail's side of the Files drawer: the File Explorer button asks the
 * visible chat to toggle its drawer, and the button's pressed state follows
 * whatever that chat reports back.
 */
export class ChatFilesRailBridge {
  readonly open: Ref<boolean> = ref(false);
  private readonly onStateChanged = (event: Event): void => {
    const open = (event as CustomEvent<{ open?: boolean }>).detail?.open;
    if (typeof open === 'boolean') this.open.value = open;
  };

  constructor(private readonly events: Pick<Window, 'dispatchEvent' | 'addEventListener' | 'removeEventListener'>) {}

  requestToggle(): void {
    this.events.dispatchEvent(new CustomEvent(TOGGLE_CHAT_FILES_EVENT));
  }

  start(): void {
    this.events.addEventListener(CHAT_FILES_STATE_EVENT, this.onStateChanged);
  }

  stop(): void {
    this.events.removeEventListener(CHAT_FILES_STATE_EVENT, this.onStateChanged);
  }
}
