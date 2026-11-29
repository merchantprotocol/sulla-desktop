// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it } from 'vitest';
import type {
  ConversationChannelCapabilities,
  ConversationChannelInteractionResult,
  ConversationChannelInteractions,
  ConversationChannelMessage,
  ConversationChannelPinRequest,
  ConversationChannelPinResult,
  ConversationChannelReactionRequest,
  ConversationChannelReactionResult,
  ConversationChannelReplyRequest,
  ConversationChannelPostReplyResult,
  ConversationChannelThreadPage,
  ConversationChannelThreadRequest,
} from '../../shared/conversationChannelContract';
import { ConversationChannelThreadPaneModel } from './ConversationChannelThreadPaneModel';

const makeMessage = (id: string, seq: number, threadRootId?: string): ConversationChannelMessage => ({
  id,
  seq,
  authorUserId: 'user-a',
  authorAgentId: null,
  kind: 'text',
  body: id,
  createdAt: '2026-11-28T12:00:00.000Z',
  ...(threadRootId ? { threadRootId } : {}),
});

const supported = <T>(value: T): ConversationChannelInteractionResult<T> => ({ supported: true, value });

class ThreadInteractionsFixture implements ConversationChannelInteractions {
  threadRequests: ConversationChannelThreadRequest[] = [];
  replyRequests: ConversationChannelReplyRequest[] = [];
  pages: Array<ConversationChannelInteractionResult<ConversationChannelThreadPage>> = [];
  nextReply: ConversationChannelInteractionResult<ConversationChannelPostReplyResult> = supported({ message: makeMessage('reply-4', 4, 'root-a') });
  threadHandler?: (input: ConversationChannelThreadRequest) => Promise<ConversationChannelInteractionResult<ConversationChannelThreadPage>>;
  replyError?: Error;

  async listThread(input: ConversationChannelThreadRequest): Promise<ConversationChannelInteractionResult<ConversationChannelThreadPage>> {
    this.threadRequests.push(input);
    if (this.threadHandler) return this.threadHandler(input);
    return this.pages.shift() ?? { supported: false, capability: 'conversationChannelThreads' };
  }

  async postReply(input: ConversationChannelReplyRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPostReplyResult>> {
    this.replyRequests.push(input);
    if (this.replyError) throw this.replyError;
    return this.nextReply;
  }

  async addReaction(_input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>> {
    return { supported: false, capability: 'conversationChannelReactions' };
  }

  async removeReaction(_input: ConversationChannelReactionRequest): Promise<ConversationChannelInteractionResult<ConversationChannelReactionResult>> {
    return { supported: false, capability: 'conversationChannelReactions' };
  }

  async pin(_input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>> {
    return { supported: false, capability: 'conversationChannelPins' };
  }

  async unpin(_input: ConversationChannelPinRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPinResult>> {
    return { supported: false, capability: 'conversationChannelPins' };
  }

  async capabilities(_orgId: string): Promise<ConversationChannelCapabilities> {
    return {
      conversationChannelThreads: true,
      conversationChannelReactions: true,
      conversationChannelPins: true,
    };
  }
}

const request = (serverId = 'server-a', rootId = 'root-a'): ConversationChannelThreadRequest => ({
  serverId,
  channelId: 'channel-a',
  rootId,
});

const page = (
  root: ConversationChannelMessage,
  replies: ConversationChannelMessage[],
  hasMore: boolean,
  nextBefore: number | null,
): ConversationChannelThreadPage => ({
  root,
  replies,
  hasMore,
  nextBefore,
  latestSeq: replies.at(-1)?.seq ?? root.seq,
});

describe('ConversationChannelThreadPaneModel', () => {
  it('loads the root, requests older replies with the cursor, and merges pages in sequence order', async () => {
    // risk: data accuracy; pagination must not drop or duplicate thread replies
    const interactions = new ThreadInteractionsFixture();
    interactions.pages = [
      supported(page(makeMessage('root-a', 1), [makeMessage('reply-3', 3, 'root-a')], true, 3)),
      supported(page(makeMessage('root-a', 1), [makeMessage('reply-2', 2, 'root-a')], false, null)),
    ];
    const model = new ConversationChannelThreadPaneModel(interactions);

    await model.load(request());
    await model.loadOlder();

    expect(model.state.root?.id).toBe('root-a');
    expect(model.state.replies.map((reply) => reply.id)).toEqual(['reply-2', 'reply-3']);
    expect(interactions.threadRequests[0]).toEqual({ ...request(), cursor: { limit: 50 } });
    expect(interactions.threadRequests[1]).toEqual({ ...request(), cursor: { before: 3, limit: 50 } });
    expect(model.state.hasMore).toBe(false);
  });

  it('posts a reply once, appends the canonical result, and preserves current replies on a rejected send', async () => {
    // risk: irreversible side effect; failed replies must not disappear or be optimistically duplicated
    const interactions = new ThreadInteractionsFixture();
    interactions.pages = [supported(page(makeMessage('root-a', 1), [makeMessage('reply-3', 3, 'root-a')], false, null))];
    const model = new ConversationChannelThreadPaneModel(interactions);
    await model.load(request());

    expect(await model.reply('  new reply  ')).toBe(true);
    expect(interactions.replyRequests).toEqual([{
      serverId: 'server-a',
      channelId: 'channel-a',
      rootId: 'root-a',
      body: 'new reply',
    }]);
    expect(model.state.replies.map((reply) => reply.id)).toEqual(['reply-3', 'reply-4']);

    interactions.replyError = new Error('network unavailable');
    expect(await model.reply('retry me')).toBe(false);
    expect(model.state.replies.map((reply) => reply.id)).toEqual(['reply-3', 'reply-4']);
    expect(model.state.replyError).toBe('Could not send this reply.');
  });

  it('ignores a late thread response after an org-scope reload with identical server and channel ids', async () => {
    // risk: tenant isolation; an orgId-triggered reload must invalidate the prior request even when thread ids match
    const interactions = new ThreadInteractionsFixture();
    let resolveFirst!: (result: ConversationChannelInteractionResult<ConversationChannelThreadPage>) => void;
    const firstPage = new Promise<ConversationChannelInteractionResult<ConversationChannelThreadPage>>((resolve) => { resolveFirst = resolve; });
    interactions.threadHandler = async () => interactions.threadRequests.length === 1
      ? firstPage
      : supported(page({ ...makeMessage('root-a', 1), body: 'Org B root' }, [], false, null));
    const model = new ConversationChannelThreadPaneModel(interactions);
    const firstLoad = model.load(request('server-a', 'root-a'));
    await model.load(request('server-a', 'root-a'));
    resolveFirst(supported(page({ ...makeMessage('root-a', 1), body: 'Org A private root' }, [makeMessage('private-reply', 2, 'root-a')], false, null)));
    await firstLoad;

    expect(model.state.root?.id).toBe('root-a');
    expect(model.state.root?.body).toBe('Org B root');
    expect(model.state.replies).toEqual([]);
    expect(await model.reply('x'.repeat(4001))).toBe(false);
    expect(interactions.replyRequests).toHaveLength(0);
  });
});
