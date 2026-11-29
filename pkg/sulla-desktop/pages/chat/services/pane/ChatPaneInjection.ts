// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { InjectionKey, ShallowRef } from 'vue';

import type { ChatPaneShowEvent } from '@pkg/shared/chatPane';

import type { ChatPaneController, ChatPaneShowOutcome } from './ChatPaneController';

/** What ChatArtifactPane provides to the chat column (transcript chips call `show` with origin 'user'). */
export interface ChatPaneHandle {
  show(event: ChatPaneShowEvent): Promise<ChatPaneShowOutcome>;
  controller: ShallowRef<ChatPaneController | null>;
}

export const CHAT_PANE_CONTROLLER_KEY: InjectionKey<ChatPaneHandle> = Symbol('chat-pane');
