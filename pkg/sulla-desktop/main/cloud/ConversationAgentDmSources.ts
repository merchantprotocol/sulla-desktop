// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import {
  A2A_DM_LEDGER_SERVER_ID,
  AgentDmScopeParser,
  type AgentDmMessagesPage,
  type AgentDmSummary,
  type ConversationA2aMessage,
} from '../../shared/conversationServerA2a';
import type {
  ConversationServersA2aChannelSource,
  ConversationServersA2aMessage,
  ConversationServersA2aMessagePage,
  ConversationServersA2aMessageSource,
} from './ConversationServersA2aListener';
import { AgentDmCloudError } from './AgentDmCloudError';

/** The read half of ConversationAgentDmsCloudClient (contract routes 3 and 4). */
export interface ConversationAgentDmReader {
  listDms(): Promise<AgentDmSummary[]>;
  dmMessages(dmId: string, options?: { after?: number; limit?: number }): Promise<AgentDmMessagesPage>;
}

export interface ConversationAgentDmBaseline {
  primeBaseline(dms: ReadonlyArray<{ dmId: string; latestSeq: number }>): Promise<void>;
  isGone(dmId: string): Promise<boolean>;
}

/** Records DMs Cloud answered 404 for, so they leave catch-up and the watched list for good. */
export interface ConversationAgentDmTombstones {
  markGone(dmId: string): Promise<void>;
  isGone(dmId: string): Promise<boolean>;
}

/**
 * Presents the caller's agent DMs to the v1 listener as one virtual `agent-dm` server whose
 * channels are DMs (the same scope the thread ledger uses). The Cloud list call happens in `list()`
 * so a failed listing reaches the listener's discovery retry instead of being swallowed as an
 * empty per-server channel list.
 */
export class ConversationAgentDmChannelSource implements ConversationServersA2aChannelSource {
  private listed: AgentDmSummary[] = [];

  constructor(
    private readonly reader: Pick<ConversationAgentDmReader, 'listDms'>,
    private readonly baseline: ConversationAgentDmBaseline,
    /** Optional: keeps each DM's two participants for the human-message path (who a human reply answers). */
    private readonly participants?: { remember(dms: readonly AgentDmSummary[]): void },
  ) {}

  async list(): Promise<Array<{ id: string; visibility?: string }>> {
    const dms = await this.reader.listDms();
    await this.baseline.primeBaseline(dms);
    const live: AgentDmSummary[] = [];
    for (const dm of dms) if (!(await this.baseline.isGone(dm.dmId))) live.push(dm);
    this.listed = live;
    this.participants?.remember(live);
    return [{ id: A2A_DM_LEDGER_SERVER_ID, visibility: 'organization' }];
  }

  async channels(serverId: string): Promise<Array<{ id: string; kind: string; private?: boolean }>> {
    if (serverId !== A2A_DM_LEDGER_SERVER_ID) return [];
    // Re-checked here too: a DM tombstoned since the last listing must not come back from this view.
    const live: AgentDmSummary[] = [];
    for (const dm of this.listed) if (!(await this.baseline.isGone(dm.dmId))) live.push(dm);
    this.listed = live;
    return live.map(dm => ({ id: dm.dmId, kind: 'a2a', private: true }));
  }
}

/**
 * Pages one DM (route 4) and addresses its rows to the `agent-dm` scope the listener keys state by.
 * The DM's org/server (scope) rides along so the receiving chat's A2A card can name it.
 */
export class ConversationAgentDmMessageSource implements ConversationServersA2aMessageSource {
  constructor(
    private readonly reader: Pick<ConversationAgentDmReader, 'dmMessages'>,
    private readonly tombstones: ConversationAgentDmTombstones,
    private readonly scopes: AgentDmScopeParser = new AgentDmScopeParser(),
  ) {}

  async listAfter(
    serverId: string,
    dmId: string,
    after: number,
    options: { includeReplies: true; limit: 100 },
  ): Promise<ConversationServersA2aMessagePage> {
    if (serverId !== A2A_DM_LEDGER_SERVER_ID) throw new Error('Agent DM messages are only read for the agent DM scope');
    // A tombstoned DM is never read again.
    if (await this.tombstones.isGone(dmId)) return { messages: [], hasMore: false, latestSeq: after, gone: true };
    let page: AgentDmMessagesPage;
    try {
      page = await this.reader.dmMessages(dmId, { after, limit: options.limit });
    } catch (error) {
      // 404: the DM is gone (an owner left its org/server). Tombstone it so catch-up and the watched
      // list drop it for good, and report an empty, caught-up page instead of a retried error.
      if (this.isGone(error)) {
        await this.tombstones.markGone(dmId);
        return { messages: [], hasMore: false, latestSeq: after, gone: true };
      }
      throw error;
    }
    return {
      // A row that names another DM is never delivered under this DM's thread ledger or cursor.
      messages: page.messages
        .filter(message => message.dmId === undefined || message.dmId === null || message.dmId === dmId)
        .map(message => this.toListenerMessage(message, dmId)),
      hasMore: page.hasMore,
      latestSeq: page.latestSeq,
    };
  }

  private isGone(error: unknown): boolean {
    return error instanceof AgentDmCloudError && error.httpStatus === 404;
  }

  private toListenerMessage(message: ConversationA2aMessage, dmId: string): ConversationServersA2aMessage {
    return {
      ...message,
      serverId: A2A_DM_LEDGER_SERVER_ID,
      channelId: dmId,
      authorAgentId: message.authorAgentId ?? null,
      mentions: message.mentions ?? [],
      editedAt: message.editedAt ?? null,
      threadRootId: message.threadRootId ?? null,
      replyCount: message.replyCount ?? 0,
      reactions: message.reactions ?? [],
      pinnedAt: message.pinnedAt ?? null,
      agentCard: message.agentCard ?? null,
      systemKind: message.systemKind ?? null,
      maxHops: message.maxHops ?? null,
      recipient: message.recipient ?? null,
      scope: this.scopes.fromRecord(message),
    };
  }
}
