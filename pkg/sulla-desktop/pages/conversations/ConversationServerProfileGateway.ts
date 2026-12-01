// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServerProfileUpdateInput, ConversationServerProfileUpdateResult } from '../../shared/conversationServerProfileContract';

/** The renderer port for reading profile support and saving a server profile. */
export interface ConversationServerProfileIpc {
  support(): Promise<boolean>;
  update(input: ConversationServerProfileUpdateInput): Promise<ConversationServerProfileUpdateResult>;
}

type ElectronIpcRenderer = typeof import('@pkg/utils/ipcRenderer').ipcRenderer;

/** Electron implementation over conversation-servers:profile-support and conversation-servers:update-profile. */
export class DesktopConversationServerProfileIpc implements ConversationServerProfileIpc {
  constructor(private readonly ipc: ElectronIpcRenderer) {}

  async support(): Promise<boolean> {
    const result = await this.ipc.invoke('conversation-servers:profile-support');
    return result?.supported === true;
  }

  update(input: ConversationServerProfileUpdateInput): Promise<ConversationServerProfileUpdateResult> {
    return this.ipc.invoke('conversation-servers:update-profile', input);
  }
}
