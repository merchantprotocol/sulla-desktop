// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationChannelMessage } from './ConversationServersCloudTypes';

/** Fetches and validates the root row returned with a paged Cloud thread response. */
export class ConversationServerThreadRootCloudClient {
  constructor(private readonly request: (path: string) => Promise<Record<string, unknown>>) {}

  async get(serverId: string, channelId: string, threadRootId: string): Promise<ConversationChannelMessage | null> {
    const path = `/conversation-servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(threadRootId)}/thread?limit=1`;
    const root = (await this.request(path)).root;
    if (root === null || root === undefined) return null;
    if (typeof root !== 'object' || Array.isArray(root) || typeof (root as Record<string, unknown>).id !== 'string' || typeof (root as Record<string, unknown>).seq !== 'number') {
      throw new Error('Cloud returned an invalid conversation thread root');
    }
    return root as ConversationChannelMessage;
  }
}
