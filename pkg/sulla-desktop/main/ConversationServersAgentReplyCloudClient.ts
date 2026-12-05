// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import type { ConversationA2aPostResult, ConversationChannelMessage } from './ConversationServersCloudTypes';

export interface ConversationServersAgentTextReplyRequest {
  serverId: string;
  channelId: string;
  threadRootId: string;
  body: string;
  senderAgentId: string;
  clientMessageId: string;
}

export interface ConversationServersAgentReplyCloudPort {
  get(path: string): Promise<Record<string, unknown>>;
  post(path: string, body: unknown, clientMessageId: string): Promise<ConversationA2aPostResult>;
}

/** Cloud routes used only by an agent replying to a delivered human thread. */
export class ConversationServersAgentReplyCloudClient {
  constructor(private readonly cloud: ConversationServersAgentReplyCloudPort) {}

  async threadRoot(serverId: string, channelId: string, threadRootId: string): Promise<ConversationChannelMessage | null> {
    const path = `/conversation-servers/${encodeURIComponent(serverId)}/channels/${encodeURIComponent(channelId)}/messages/${encodeURIComponent(threadRootId)}/thread?limit=1`;
    const root = (await this.cloud.get(path)).root;
    if (root === null || root === undefined) return null;
    if (typeof root !== 'object' || Array.isArray(root) || typeof (root as Record<string, unknown>).id !== 'string' || typeof (root as Record<string, unknown>).seq !== 'number') {
      throw new Error('Cloud returned an invalid conversation thread root');
    }
    return root as ConversationChannelMessage;
  }

  postAgentText(request: ConversationServersAgentTextReplyRequest): Promise<ConversationA2aPostResult> {
    const path = `/conversation-servers/${encodeURIComponent(request.serverId)}/channels/${encodeURIComponent(request.channelId)}/messages/${encodeURIComponent(request.threadRootId)}/thread`;
    return this.cloud.post(path, {
      kind: 'text',
      body: request.body,
      agentId: request.senderAgentId,
      clientMessageId: request.clientMessageId,
    }, request.clientMessageId);
  }
}
