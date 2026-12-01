// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServerProfileSupportStatus, ConversationServerProfileUpdateInput, ConversationServerProfileUpdateResult } from '../../shared/conversationServerProfileContract';

/** The renderer port for reading profile support and saving a server profile. */
export interface ConversationServerProfileIpc {
  /** 'unreachable' means the probe failed, which is not the same as Cloud lacking profiles. */
  support(): Promise<ConversationServerProfileSupportStatus>;
  update(input: ConversationServerProfileUpdateInput): Promise<ConversationServerProfileUpdateResult>;
}

type ElectronIpcRenderer = typeof import('@pkg/utils/ipcRenderer').ipcRenderer;

/** Electron implementation over conversation-servers:profile-support and conversation-servers:update-profile. */
export class DesktopConversationServerProfileIpc implements ConversationServerProfileIpc {
  constructor(private readonly ipc: ElectronIpcRenderer) {}

  async support(): Promise<ConversationServerProfileSupportStatus> {
    const result = await this.ipc.invoke('conversation-servers:profile-support');
    if (result?.status === 'supported' || result?.status === 'unsupported' || result?.status === 'unreachable') return result.status;
    return result?.supported === true ? 'supported' : 'unsupported';
  }

  update(input: ConversationServerProfileUpdateInput): Promise<ConversationServerProfileUpdateResult> {
    return this.ipc.invoke('conversation-servers:update-profile', input);
  }
}
