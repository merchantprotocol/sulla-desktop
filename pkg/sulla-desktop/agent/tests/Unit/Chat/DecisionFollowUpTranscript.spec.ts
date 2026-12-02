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
      getThreadId: () => 'original-thread',
      handleTokenInfo: () => {},
      removeAsset: () => {},
    } as DispatchContext;
  }

  dispatch(message: WebSocketMessage): void {
    this.dispatcher.dispatch(this.context, 'sulla-desktop', 'original-thread', message);
  }
}

describe('decision follow-up transcript delivery', () => {
  it('adds the backend-originated answer as one user message and suppresses replay after transcript restoration', () => {
    // risk: user communication — dropping this backend-only user_message hides the decision and leaves no answer in the persisted chat transcript.
    const event = {
      type: 'user_message',
      id: 'decision-follow-up-event',
      timestamp: 1_796_187_000_000,
      data: {
        role: 'user',
        threadId: 'original-thread',
        content: 'Decision answer: pick blue (decision decision-1)',
        metadata: { source: 'decision_follow_up', inputSource: 'system' },
      },
    } as WebSocketMessage;

    const live = new DecisionFollowUpTranscriptHarness();
    live.dispatch(event);

    expect(live.messages).toHaveLength(1);
    expect(live.messages[0]).toMatchObject({
      channelId: 'sulla-desktop',
      threadId: 'original-thread',
      role: 'user',
      content: 'Decision answer: pick blue (decision decision-1)',
      createdAt: 1_796_187_000_000,
    });

    const restored = JSON.parse(JSON.stringify(live.messages)) as BackendChatMessage[];
    new DecisionFollowUpTranscriptHarness(restored).dispatch(event);
    expect(restored).toHaveLength(1);
  });

  it('keeps renderer-owned typed messages suppressed so optimistic sends stay single', () => {
    // risk: duplicate user input — ordinary keyboard messages already have an optimistic bubble and must not be appended again on echo.
    const optimistic: BackendChatMessage = {
      id: 'user_typed-send', channelId: 'sulla-desktop', threadId: 'original-thread', role: 'user', content: 'typed input',
    };
    const harness = new DecisionFollowUpTranscriptHarness([optimistic]);

    harness.dispatch({
      type: 'user_message',
      id: 'typed-user-message-event',
      timestamp: 1_796_187_000_001,
      data: { role: 'user', threadId: 'original-thread', content: 'typed input', metadata: { source: 'keyboard' } },
    });

    expect(harness.messages).toEqual([optimistic]);
  });
});
