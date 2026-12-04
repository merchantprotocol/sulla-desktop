// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { createMessageDispatcher, type DispatchContext } from '../../../database/models/MessageDispatcher';
import type { ChatMessage as BackendChatMessage } from '../../../database/registry/AgentPersonaRegistry';
import type { WebSocketMessage } from '../../../services/WebSocketClientService';

class DecisionFollowUpTranscriptHarness {
  private readonly dispatcher = createMessageDispatcher();
  readonly context: DispatchContext;

  constructor(readonly messages: BackendChatMessage[] = []) {
    this.context = {
      messages,
      graphRunning: ref(false),
      waitingForUser: ref(false),
      stopReason: ref<string | null>(null),
      currentActivity: ref(''),
      registry: { setLoading: vi.fn() } as any,
      toolRunIdToMessageId: new Map(),
      speakListeners: [],
      setThreadId: () => {},
      getThreadId: () => 'asking-thread',
      handleTokenInfo: () => {},
      removeAsset: () => {},
    } as DispatchContext;
  }

  dispatch(message: WebSocketMessage): void {
    this.dispatcher.dispatch(this.context, 'sulla-desktop', 'asking-thread', message);
  }
}

describe('decision follow-up transcript delivery', () => {
  it('adds a backend-originated answer once and suppresses a replay after transcript restore', () => {
    // risk: user communication — dropping the backend-only user event hides the human decision from the asking transcript.
    const event = {
      type: 'user_message',
      id: 'decision-follow-up:decision-1',
      timestamp: 1_796_187_000_000,
      data: {
        role: 'user',
        threadId: 'asking-thread',
        content: '[Decision answered by your human]\n\nChoose a color\n\nColor?\nOptions:\n1. Blue\nAnswer: Blue',
        metadata: { source: 'decision_follow_up', inputSource: 'system' },
      },
    } as WebSocketMessage;

    const live = new DecisionFollowUpTranscriptHarness();
    live.dispatch(event);
    expect(live.messages).toHaveLength(1);
    expect(live.messages[0]).toMatchObject({
      channelId: 'sulla-desktop', threadId: 'asking-thread', role: 'user',
      content: expect.stringContaining('Options:\n1. Blue'), createdAt: 1_796_187_000_000,
    });

    const restored = JSON.parse(JSON.stringify(live.messages)) as BackendChatMessage[];
    new DecisionFollowUpTranscriptHarness(restored).dispatch(event);
    expect(restored).toHaveLength(1);
  });

  it('keeps renderer-owned typed messages on the optimistic path', () => {
    // risk: duplicate user input — ordinary keyboard echoes must not create a second bubble.
    const optimistic: BackendChatMessage = {
      id: 'user_typed-send', channelId: 'sulla-desktop', threadId: 'asking-thread', role: 'user', content: 'typed input',
    };
    const harness = new DecisionFollowUpTranscriptHarness([optimistic]);
    harness.dispatch({
      type: 'user_message', id: 'typed-user-message-event', timestamp: 1,
      data: { role: 'user', threadId: 'asking-thread', content: 'typed input', metadata: { source: 'keyboard' } },
    } as WebSocketMessage);
    expect(harness.messages).toEqual([optimistic]);
  });
});
