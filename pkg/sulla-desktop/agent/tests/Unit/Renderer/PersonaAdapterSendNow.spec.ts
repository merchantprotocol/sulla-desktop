// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

const ipcRenderer = vi.hoisted(() => ({
  invoke: vi.fn(async() => ({ connected: true, loading: false })),
  send: vi.fn(),
  on: vi.fn(),
  removeListener: vi.fn(),
}));

vi.mock('electron', () => ({
  app: { getPath: () => '/tmp', getVersion: () => '0.0.0-test', isPackaged: false },
  ipcRenderer,
  default: { ipcRenderer },
  safeStorage: {},
}));

import { AgentPersonaService } from '@pkg/agent/database/models/AgentPersonaModel';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { PersonaAdapter } from '@pkg/pages/chat/services/PersonaAdapter';
import { OptimisticSendFeedback } from '@pkg/pages/chat/services/OptimisticSendFeedback';

function createAdapterHarness() {
  const controller = new ChatController();
  controller.selectForChat({
    id: 'gemini-4-neon', name: 'Gemini 4 Neon', tier: 'hosted', ctx: '128k',
  }, 'antigravity');
  controller.setRunLocationByHuman('container');
  const adapter = Object.create(PersonaAdapter.prototype) as any;
  adapter.controller = controller;
  adapter.supportOptions = {
    supportSessionId: 'support-1',
    supportToolNames: ['support.logs.tail'],
    supportSendBlocked: false,
  };
  adapter.optimisticSendFeedback = new OptimisticSendFeedback(controller);
  adapter.paintGate = { wait: vi.fn(async() => 'painted') };
  adapter.voiceAgentRouting = { resolve: () => undefined };
  adapter.voiceTranscriptTagger = { agentText: (t: string) => t };
  adapter.optimisticUserMessages = new Map();
  adapter.loadPersistentArtifacts = vi.fn(async() => undefined);
  adapter.ci = {
    query: ref(''),
    messages: ref([]),
    graphRunning: ref(true),
    threadId: ref('thread-1'),
    send: vi.fn(async() => 'queued'),
    injectMessage: vi.fn(async() => 'injected'),
  };
  return { adapter, controller };
}

describe('PersonaAdapter and AgentPersonaService Send now edge cases', () => {
  it('removes the optimistic user bubble and clears pendingSendHop when inject() fails', async() => {
    // risk: a transport failure on Send now leaves a ghost user bubble in the transcript while the row shows Retry
    const { adapter, controller } = createAdapterHarness();
    adapter.ci.injectMessage = vi.fn(async() => { throw new Error('Message could not be delivered.') });

    await expect(adapter.inject('steer that fails', [], {
      sendId: 'hs-fail-inject', route: 'steer', path: 'injected', enqueuedAtMs: 100,
    })).rejects.toThrow('Message could not be delivered.');

    expect(controller.thread.value.messages.some(m => m.id === 'user_hs-fail-inject')).toBe(false);
    expect(adapter.optimisticUserMessages.size).toBe(0);
    expect(adapter.pendingSendHop).toBeUndefined();
    controller.dispose();
  });

  it('passes model, provider, runLocation, and support metadata through PersonaAdapter.inject()', async() => {
    // risk: if injectMessage falls back to an idle send, losing model/provider/runLocation/support metadata sends with defaults
    const { adapter, controller } = createAdapterHarness();

    await adapter.inject('preserve my routing', [], {
      sendId: 'hs-meta', route: 'steer', path: 'injected', enqueuedAtMs: 100,
    });

    expect(adapter.ci.injectMessage).toHaveBeenCalledWith(
      'preserve my routing',
      undefined,
      expect.objectContaining({
        runLocation: 'container',
        providerId: 'antigravity',
        modelId: 'gemini-4-neon',
        modelSelection: 'explicit',
        supportSessionId: 'support-1',
        allowedToolNames: ['support.logs.tail'],
      }),
      expect.objectContaining({ sendId: 'hs-meta', route: 'steer', path: 'injected' }),
    );
    controller.dispose();
  });

  it('steers live when explicit Send now hits a stale idle controller while persona.graphRunning is true', async() => {
    // risk: stale ChatController.runState=idle makes explicit ▶ call send() -> 'queued' and bounce back to Waiting instead of steering live
    const { adapter, controller } = createAdapterHarness();
    const markQueuedSpy = vi.spyOn(controller, 'markHumanSendQueued');

    await adapter.send('steer stale idle', [], undefined, undefined, undefined, undefined, undefined, {
      sendId: 'hs-stale-idle', route: 'idle', path: 'sent_fresh', enqueuedAtMs: 200, explicitSendNow: true,
    });

    expect(adapter.ci.send).toHaveBeenCalledTimes(1);
    expect(adapter.ci.injectMessage).toHaveBeenCalledWith(
      'steer stale idle',
      undefined,
      expect.objectContaining({ providerId: 'antigravity', modelId: 'gemini-4-neon' }),
      expect.objectContaining({ sendId: 'hs-stale-idle', route: 'steer', path: 'injected' }),
    );
    expect(markQueuedSpy).not.toHaveBeenCalled();
    expect(controller.thread.value.messages.some(m => m.id === 'user_hs-stale-idle')).toBe(true);
    controller.dispose();
  });

  it('still re-queues non-explicit sends when ci.send returns queued', async() => {
    // risk: regular composer sends while running must stay in the visible queue, not auto-steer
    const { adapter, controller } = createAdapterHarness();
    const markQueuedSpy = vi.spyOn(controller, 'markHumanSendQueued');

    await adapter.send('normal queued send', [], undefined, undefined, undefined, undefined, undefined, {
      sendId: 'hs-normal-queued', route: 'idle', path: 'sent_fresh', enqueuedAtMs: 210,
    });

    expect(adapter.ci.injectMessage).not.toHaveBeenCalled();
    expect(markQueuedSpy).toHaveBeenCalledWith('hs-normal-queued');
    expect(controller.thread.value.messages.some(m => m.id === 'user_hs-normal-queued')).toBe(false);
    controller.dispose();
  });

  it('removes the optimistic user bubble in AgentPersonaService.injectMessage() when WS delivery fails', async() => {
    // risk: failed WS delivery leaves user_<sendId> in persona.messages and optimisticHumanSendIds, blocking retry and syncing a ghost bubble
    const persona = Object.create(AgentPersonaService.prototype) as any;
    persona.state = { agentId: 'sulla-desktop', threadId: 'thread-1' };
    persona.messages = [];
    persona.messagesRevision = ref(0);
    persona.optimisticHumanSendIds = new Set<string>();
    persona.sendRetryDelays = [];
    persona.wsService = { send: vi.fn(async() => false) };

    const delivered = await persona.injectMessage('retryable steer', {}, {
      sendId: 'hs-ws-fail', route: 'steer', path: 'injected', enqueuedAtMs: 300,
    });

    expect(delivered).toBe(false);
    expect(persona.messages.some((m: any) => m.id === 'user_hs-ws-fail')).toBe(false);
    expect(persona.optimisticHumanSendIds.has('hs-ws-fail')).toBe(false);
    expect(persona.messages.some((m: any) => m.role === 'system')).toBe(true);
  });
});
