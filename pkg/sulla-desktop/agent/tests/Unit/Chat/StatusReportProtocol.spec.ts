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
import { HeartbeatNode } from '@pkg/agent/nodes/HeartbeatNode';
import { OverheardTurnPolicy } from '@pkg/agent/utils/OverheardTurnPolicy';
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
vi.mock('@pkg/agent/middleware/SubconsciousMiddleware', () => ({
  runSubconsciousMiddleware: vi.fn().mockResolvedValue(undefined),
  runV7MemoryWriter:         vi.fn().mockResolvedValue(undefined),
}));

describe('STATUS_REPORT protocol wiring (T2-8)', () => {
  it('never leaks AGENT_CONTINUE STATUS_REPORT or "Continuing." into user-visible chat prose', () => {
    const node = Object.create(AgentNode.prototype);
    node.overheardPolicy = new OverheardTurnPolicy();

    const voiceState = { metadata: { inputSource: 'voice' } } as any;
    const silentContinue = '<overheard>checking child</overheard><AGENT_CONTINUE><STATUS_REPORT>Waiting for GitHub FE CI on cecd3fb</STATUS_REPORT></AGENT_CONTINUE>';
    const outcome = node.extractAgentOutcome(silentContinue);
    expect(outcome).toMatchObject({
      status:       'continue',
      statusReport: 'Waiting for GitHub FE CI on cecd3fb',
    });
    expect(node.toUserVisibleAgentMessage(silentContinue, outcome, voiceState)).toBe('');

    const textContinue = '<AGENT_CONTINUE><STATUS_REPORT>Waiting for GitHub FE CI on cecd3fb</STATUS_REPORT></AGENT_CONTINUE>';
    const textOutcome = node.extractAgentOutcome(textContinue);
    expect(node.toUserVisibleAgentMessage(textContinue, textOutcome)).toBe('');

    const bareContinue = '<AGENT_CONTINUE></AGENT_CONTINUE>';
    const bareOutcome = node.extractAgentOutcome(bareContinue);
    expect(node.toUserVisibleAgentMessage(bareContinue, bareOutcome)).toBe('');

    const withProse = 'I kicked off the build.\n\n<AGENT_CONTINUE><STATUS_REPORT>Build queued on runner 4</STATUS_REPORT></AGENT_CONTINUE>';
    const proseOutcome = node.extractAgentOutcome(withProse);
    expect(node.toUserVisibleAgentMessage(withProse, proseOutcome)).toBe('I kicked off the build.');

    // HeartbeatNode strips STATUS_REPORT consistently with AgentNode on continue turns (L8).
    const hbNode = Object.create(HeartbeatNode.prototype);
    expect(hbNode.toUserVisibleAgentMessage(silentContinue, outcome)).toBe('');
    expect(hbNode.toUserVisibleAgentMessage(withProse, proseOutcome)).toBe('I kicked off the build.');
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
    // status_report must not flip graphRunning to true (L7).
    expect(ctx.graphRunning.value).toBe(false);
    // Repeated dispatch with the same event id is deduped in MessageDispatcher.
    dispatcher.dispatch(ctx as any, 'sulla-desktop', 'thread-sr', {
      type:      'assistant_message',
      id:        'ev-sr-1',
      timestamp: 1000,
      data:      { role: 'assistant', kind: 'status_report', content: 'Waiting for GitHub FE CI on cecd3fb' },
    } as any);
    expect(ctx.messages).toHaveLength(1);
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

    // Persists statusReport across serialize() -> new ChatController({ hydrateFrom }) (M2).
    const restored = new ChatController({ hydrateFrom: chat.serialize() });
    onTestFinished(() => restored.dispose());
    expect(restored.statusReport.value).toBe('CI green; starting independent review');

    // Explicit clearStatusReport clears the report even while a heartbeat keeps the thread non-idle (M1).
    chat.confirmHeartbeat({
      threadId:        'thread-sr',
      enabled:         true,
      intervalMinutes: 15,
      nextAt:          Date.now() + 900_000,
      paused:          false,
    } as any);
    dispatcher.dispatch(ctx as any, 'sulla-desktop', 'thread-sr', {
      type:      'assistant_message',
      id:        'ev-sr-clear',
      timestamp: 3000,
      data:      { role: 'assistant', kind: 'status_report', content: '', clearStatusReport: true },
    } as any);
    expect(ctx.graphRunning.value).toBe(false);
    adapter.syncMessages();
    expect(chat.statusReport.value).toBeNull();
    expect(chat.messages.value).toHaveLength(0);

    // Starting a new human turn via send() clears any prior statusReport (M1).
    chat.setStatusReport('Stale prior status');
    chat.send('Start a fresh check');
    expect(chat.statusReport.value).toBeNull();

    // Resets statusReport on newChat() and different-thread hydrate().
    chat.setStatusReport('Active work report');
    chat.newChat();
    expect(chat.statusReport.value).toBeNull();

    chat.setStatusReport('Active work report');
    const other = new ChatController();
    onTestFinished(() => other.dispose());
    chat.hydrate(other.serialize());
    expect(chat.statusReport.value).toBeNull();
  });

  it('emits status_report on AGENT_CONTINUE, preserves it on silent overheard AGENT_DONE, and clears it on visible AGENT_DONE / AGENT_BLOCKED (M1, T2-8)', async() => {
    const emitted: { content: string; role: string; kind: string; extras?: Record<string, unknown> }[] = [];
    const runTurn = async(rawReply: string) => {
      emitted.length = 0;
      const node = Object.create(AgentNode.prototype);
      node.overheardPolicy = new OverheardTurnPolicy();
      node.id = 'agent';
      node.name = 'AgentNode';
      node.enrichPrompt = vi.fn().mockResolvedValue('prompt');
      node.injectSubconsciousAssistantContext = vi.fn();
      node.executeAgent = vi.fn().mockResolvedValue(rawReply);
      node.getReplyTurnStartIndex = vi.fn().mockReturnValue(null);
      node.requiresVisibleInteractiveReply = vi.fn().mockReturnValue(false);
      node.hasCurrentTurnAssistantReply = vi.fn().mockReturnValue(false);
      node.hasDeliveredInlineFileReferenceForCurrentTurn = vi.fn().mockReturnValue(false);
      node.hasExplicitAlternateDisposition = vi.fn().mockReturnValue(false);
      node.updateAgentStatusNote = vi.fn().mockResolvedValue(undefined);
      node.wsChatMessage = vi.fn((_state: any, content: string, role: string, kind: string, extras?: Record<string, unknown>) => {
        emitted.push({ content, role, kind, extras });
        return Promise.resolve(true);
      });
      const state: any = {
        messages: [{ role: 'user', content: 'watch CI' }],
        metadata: { threadId: 'thread-m1', wsChannel: 'sulla-desktop', hadToolCalls: false, consecutiveSameNode: 1 },
      };
      await AgentNode.prototype.execute.call(node, state);
      return emitted.filter(e => e.kind === 'status_report');
    };

    // 1. AGENT_CONTINUE emits the status_report.
    const onContinue = await runTurn('<AGENT_CONTINUE><STATUS_REPORT>Watching CI on cecd3fb</STATUS_REPORT></AGENT_CONTINUE>');
    expect(onContinue).toEqual([
      { content: 'Watching CI on cecd3fb', role: 'assistant', kind: 'status_report', extras: undefined },
    ]);

    // 2. Silent <overheard><AGENT_DONE> does NOT emit clear (preserves T2-8 status report!).
    const onOverheardDone = await runTurn('<overheard>child check-in noted</overheard><AGENT_DONE></AGENT_DONE>');
    expect(onOverheardDone).toEqual([]);

    // 3. Visible AGENT_DONE emits explicit clearStatusReport: true.
    const onVisibleDone = await runTurn('All 4 CI checks passed.\n<AGENT_DONE>CI passed</AGENT_DONE>');
    expect(onVisibleDone).toEqual([
      { content: '', role: 'assistant', kind: 'status_report', extras: { clearStatusReport: true } },
    ]);

    // 4. Visible AGENT_BLOCKED emits explicit clearStatusReport: true.
    const onVisibleBlocked = await runTurn('<AGENT_BLOCKED><BLOCKER_REASON>Need token</BLOCKER_REASON><UNBLOCK_REQUIREMENTS>Provide API key</UNBLOCK_REQUIREMENTS></AGENT_BLOCKED>');
    expect(onVisibleBlocked).toEqual([
      { content: '', role: 'assistant', kind: 'status_report', extras: { clearStatusReport: true } },
    ]);
  });
});
