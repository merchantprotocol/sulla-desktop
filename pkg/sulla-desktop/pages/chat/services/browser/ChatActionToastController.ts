// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ref, type InjectionKey, type Ref } from 'vue';

/** Owns short confirmations for explicit human actions in chat. */
export class ChatActionToastController {
  readonly message: Ref<string> = ref('');

  private timeout: ReturnType<typeof setTimeout> | null = null;

  show(message: string, durationMs = 2_600): void {
    this.message.value = message;
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = setTimeout(() => {
      this.message.value = '';
      this.timeout = null;
    }, durationMs);
  }

  dispose(): void {
    if (this.timeout) clearTimeout(this.timeout);
    this.timeout = null;
    this.message.value = '';
  }
}

export const CHAT_ACTION_TOAST_KEY: InjectionKey<ChatActionToastController> = Symbol('chat-action-toast');
