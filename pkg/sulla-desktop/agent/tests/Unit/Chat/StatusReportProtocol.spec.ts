// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import '../../Support/TestHomeEnv';

import { describe, expect, it, onTestFinished, vi } from 'vitest';
import { ref } from 'vue';

import { createMessageDispatcher } from '@pkg/agent/database/models/MessageDispatcher';
import type { ChatMessage } from '@pkg/agent/database/registry/AgentPersonaRegistry';
import { AgentNode } from '@pkg/agent/nodes/AgentNode';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { PersonaAdapter } from '@pkg/pages/chat/services/PersonaAdapter';
import { BackendMessageProjector } from '@pkg/shared/BackendMessageProjector';

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke:         vi.fn((channel: string) => Promise.resolve(channel === 'decisions:list' ? [] : undefined)),
    send:           vi.fn(),
    sendSync:       vi.fn(),
    on:             vi.fn(),
    removeListener: vi.fn(),
  },
}));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

describe('STATUS_REPORT protocol wiring (T2-8)', () => {
  it('never leaks AGENT_CONTINUE STATUS_REPORT or "Continuing." into user-visible chat prose', () => {
    const node = Object.create(AgentNode.prototype);

    const silentContinue = '<overheard>checking child</overheard><AGENT_CONTINUE><STATUS_REPORT>Waiting for GitHub FE CI on cecd3fb</STATUS_REPORT></AGENT_CONTINUE>';
    const outcome = node.extractAgentOutcome(silentContinue);
    expect(outcome).toMatchObject({
      status:       'continue',
      statusReport: 'Waiting for GitHub FE CI on cecd3fb',
    });
    expect(node.toUserVisibleAgentMessage(silentContinue, outcome)).toBe('');

    const bareContinue = '<AGENT_CONTINUE></AGENT_CONTINUE>';
    const bareOutcome = node.extractAgentOutcome(bareContinue);
    expect(node.toUserVisibleAgentMessage(bareContinue, bareOutcome)).toBe('');

    const withProse = 'I kicked off the build.\n\n<AGENT_CONTINUE><STATUS_REPORT>Build queued on runner 4</STATUS_REPORT></AGENT_CONTINUE>';
    const proseOutcome = node.extractAgentOutcome(withProse);
    expect(node.toUserVisibleAgentMessage(withProse, proseOutcome)).toBe('I kicked off the build.');
  });

  it('projects status_report backend messages as null in BackendMessageProjector', () => {
    const projector = new BackendMessageProjector();
    const result = projector.project({
      id:        'sr-1',
      channelId: 'sulla-desktop',
      threadId:  'thread-1',
      role:      'assistant',
      kind:      'status_report',
      content:   'Monitoring CI run #42',
    } as ChatMessage, { graphRunning: false });

    expect(result).toEqual({ handled: true, message: null });
  });

  it('routes status_report events through MessageDispatcher and PersonaAdapter to ChatController.statusReport without creating transcript rows', () => {
    const chat = new ChatController();
    onTestFinished(() => chat.dispose());

    const ctx = {
      messages:             ref<ChatMessage[]>([]).value,
      graphRunning:         ref(false),
      currentActivity:      ref(''),
      toolRunIdToMessageId: new Map(),
      registry:             { setLoading() {} },
    };
    const dispatcher = createMessageDispatcher();
    const adapter = Object.create(PersonaAdapter.prototype);
    Object.assign(adapter, {
      controller:             chat,
      ci:                     { messages: ref(ctx.messages), graphRunning: ctx.graphRunning, threadId: ref('thread-sr') },
      seen:                   new Set(),
      seenRunning:            new Set(),
      optimisticUserMessages: new Map(),
      pendingA2aStatuses:     new Map(),
      firstSeenAt:            new Map(),
      firstCompletedAt:       new Map(),
      lastMappedHash:         new Map(),
      lastRawSignature:       new Map(),
      persistentArtifacts:    new Set(),
      decisionStatus:         new Map(),
      decisionExpiry:         new Map(),
      voiceTranscriptTagger:  { userText: (text: string) => text },
    });

    dispatcher.dispatch(ctx as any, 'sulla-desktop', 'thread-sr', {
      type:      'assistant_message',
      id:        'ev-sr-1',
      timestamp: 1000,
      data:      { role: 'assistant', kind: 'status_report', content: 'Waiting for GitHub FE CI on cecd3fb' },
    } as any);
    adapter.syncMessages();

    expect(chat.statusReport.value).toBe('Waiting for GitHub FE CI on cecd3fb');
    expect(chat.messages.value).toHaveLength(0);

    // Dedupes repeated syncs of the same status_report id.
    chat.setStatusReport('Manually cleared before resync');
    adapter.syncMessages();
    expect(chat.statusReport.value).toBe('Manually cleared before resync');

    // A newer status_report supersedes the previous one.
    dispatcher.dispatch(ctx as any, 'sulla-desktop', 'thread-sr', {
      type:      'assistant_message',
      id:        'ev-sr-2',
      timestamp: 2000,
      data:      { role: 'assistant', kind: 'status_report', content: 'CI green; starting independent review' },
    } as any);
    adapter.syncMessages();
    expect(chat.statusReport.value).toBe('CI green; starting independent review');
    expect(chat.messages.value).toHaveLength(0);

    // Resets statusReport on newChat() and different-thread hydrate().
    chat.newChat();
    expect(chat.statusReport.value).toBeNull();

    chat.setStatusReport('Active work report');
    const other = new ChatController();
    onTestFinished(() => other.dispose());
    chat.hydrate(other.serialize());
    expect(chat.statusReport.value).toBeNull();
  });
});
