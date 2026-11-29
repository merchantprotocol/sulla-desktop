// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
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
} from '../../../shared/conversationChannelContract';
import { ConversationChannelThreadPaneModel } from '../ConversationChannelThreadPaneModel';
import ConversationChannelThreadPane from './ConversationChannelThreadPane.vue';

const makeMessage = (id: string, seq: number, threadRootId?: string): ConversationChannelMessage => ({
  id,
  seq,
  authorUserId: 'user-a',
  authorAgentId: null,
  kind: 'text',
  body: 'Message ' + id,
  createdAt: '2026-11-28T12:00:00.000Z',
  ...(threadRootId ? { threadRootId } : {}),
});

const supported = <T>(value: T): ConversationChannelInteractionResult<T> => ({ supported: true, value });

class ThreadPaneInteractionsFixture implements ConversationChannelInteractions {
  threadRequests: ConversationChannelThreadRequest[] = [];
  replyRequests: ConversationChannelReplyRequest[] = [];
  pages: Array<ConversationChannelInteractionResult<ConversationChannelThreadPage>> = [];

  async listThread(input: ConversationChannelThreadRequest): Promise<ConversationChannelInteractionResult<ConversationChannelThreadPage>> {
    this.threadRequests.push(input);
    return this.pages.shift() ?? { supported: false, capability: 'conversationChannelThreads' };
  }

  async postReply(input: ConversationChannelReplyRequest): Promise<ConversationChannelInteractionResult<ConversationChannelPostReplyResult>> {
    this.replyRequests.push(input);
    return supported({ message: makeMessage('reply-4', 4, 'root-a') });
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

const threadPage = (replies: ConversationChannelMessage[], hasMore: boolean, nextBefore: number | null): ConversationChannelThreadPage => ({
  root: makeMessage('root-a', 1),
  replies,
  hasMore,
  nextBefore,
  latestSeq: replies.at(-1)?.seq ?? 1,
});

describe('ConversationChannelThreadPane', () => {
  it('mounts Cloud thread messages, loads older replies, and submits a reply through its injected model', async () => {
    // risk: data accuracy/side effects; the rendered thread follows the canonical API page and sends one reply to its root
    const interactions = new ThreadPaneInteractionsFixture();
    interactions.pages = [
      supported(threadPage([makeMessage('reply-3', 3, 'root-a')], true, 3)),
      supported(threadPage([makeMessage('reply-2', 2, 'root-a')], false, null)),
    ];
    const model = new ConversationChannelThreadPaneModel(interactions);
    const wrapper = mount(ConversationChannelThreadPane, {
      props: {
        model,
        serverId: 'server-a',
        channelId: 'channel-a',
        rootId: 'root-a',
        canReply: true,
        online: true,
        capabilities: {
          conversationChannelThreads: true,
          conversationChannelReactions: true,
          conversationChannelPins: true,
        },
      },
    });

    await flushPromises();
    expect(wrapper.findAll('.cc-message')).toHaveLength(2);
    const olderButton = wrapper.findAll('button').find((button) => button.text().includes('Load older replies'));
    expect(olderButton).toBeDefined();
    await olderButton!.trigger('click');
    await flushPromises();
    expect(model.state.replies.map((reply) => reply.id)).toEqual(['reply-2', 'reply-3']);
    expect(interactions.threadRequests[1].cursor).toEqual({ before: 3, limit: 50 });

    await wrapper.get('textarea').setValue('new reply');
    await wrapper.get('form').trigger('submit');
    await flushPromises();
    expect(interactions.replyRequests).toEqual([{
      serverId: 'server-a',
      channelId: 'channel-a',
      rootId: 'root-a',
      body: 'new reply',
    }]);
    expect(model.state.replies.map((reply) => reply.id)).toEqual(['reply-2', 'reply-3', 'reply-4']);
  });
});
