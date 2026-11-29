// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationServersCloudClient } from '../ConversationServersCloudClient';
import type {
  ConversationServersA2aMessage,
  ConversationServersA2aMessagePage,
  ConversationServersA2aMessageSource,
} from './ConversationServersA2aListener';

/** Adapts the brokered Cloud client to the listener without rewriting Cloud DTO fields. */
export class ConversationServersA2aCloudMessageSource implements ConversationServersA2aMessageSource {
  constructor(private readonly cloud: Pick<ConversationServersCloudClient, 'messages'>) {}

  async listAfter(
    serverId: string,
    channelId: string,
    after: number,
    options: { includeReplies: true; limit: 100 },
  ): Promise<ConversationServersA2aMessagePage> {
    const page = await this.cloud.messages(serverId, channelId, undefined, after, {
      includeReplies: options.includeReplies,
      limit: options.limit,
    });
    if (typeof page.hasMore !== 'boolean' || !Number.isSafeInteger(page.latestSeq)) {
      throw new Error('Cloud returned an invalid conversation message page');
    }
    return {
      messages: page.messages as ConversationServersA2aMessage[],
      hasMore: page.hasMore,
      latestSeq: page.latestSeq!,
    };
  }
}
