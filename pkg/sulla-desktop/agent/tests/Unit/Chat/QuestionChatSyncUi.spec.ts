// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, ref } from 'vue';

import { DecisionAttention } from '@pkg/shared/decisionAttention';
import type { DecisionRecord } from '@pkg/shared/decisions';
import { TabNeedsYouIconResolver } from '@pkg/composables/TabNeedsYouIconResolver';
import { DecisionRoutePresenter } from '@pkg/pages/chat/decisions/DecisionRoutePresenter';
import ForYouPanel from '@pkg/pages/chat/components/sidedock/ForYouPanel.vue';
import MessageRouter from '@pkg/pages/chat/components/transcript/MessageRouter.vue';
import { ChatDecisions, type ChatDecisionStore } from '@pkg/pages/chat/composables/useChatDecisions';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { PersonaAdapter } from '@pkg/pages/chat/services/PersonaAdapter';
import type { ToolApprovalMessage, ToolQuestionMessage } from '@pkg/pages/chat/models/Message';
import { asMessageId } from '@pkg/pages/chat/types/chat';

const ipc = vi.hoisted(() => ({
  records:   [] as DecisionRecord[],
  listeners: new Map<string, Set<(...args: any[]) => void>>(),
  invoke:    vi.fn(),
  emit(channel: string, payload: unknown) {
    for (const listener of [...(this.listeners.get(channel) ?? [])]) listener({}, structuredClone(payload));
  },
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke:         (...args: any[]) => ipc.invoke(...args),
    send:           vi.fn(),
    sendSync:       vi.fn(),
    on:             (channel: string, fn: any) => {
      if (!ipc.listeners.has(channel)) ipc.listeners.set(channel, new Set());
      ipc.listeners.get(channel)!.add(fn);
    },
    removeListener: (channel: string, fn: any) => { ipc.listeners.get(channel)?.delete(fn) },
  },
}));
vi.mock('@pkg/pages/chat/components/transcript/TurnSulla.vue', () => ({ default: {} }));
vi.mock('@pkg/pages/agent/ChatInterface', () => ({ ChatInterface: class {} }));

function makeOpenQuestion(id = 'q-sync-1', overrides: Partial<DecisionRecord> = {}): DecisionRecord {
  return {
    id,
    conversationId: 'thread-sync',
    channel:        'sulla-desktop',
    title:          'Which approach should we ship?',
    kind:           'question',
    status:         'pending',
    attention:      'active',
    createdAt:      100,
    expiresAt:      999_999_999_999,
    questions:      [{
      header:   'Approach',
      question: 'Which approach should we ship?',
      options:  [{ label: 'Option A' }, { label: 'Option B' }],
    }],
    payload:        { answerRoute: 'inbox' },
    ...overrides,
  };
}

const mounted: Array<{ unmount(): void }> = [];

beforeEach(() => {
  ipc.records = [makeOpenQuestion()];
  ipc.listeners.clear();
  ipc.invoke.mockReset();
  ipc.invoke.mockImplementation(async(channel: string, ...args: any[]) => {
    if (channel === 'decisions:conversation') {
      return structuredClone(ipc.records.filter(r => r.conversationId === args[0]));
    }
    if (channel === 'decisions:transcript') {
      return structuredClone(ipc.records.filter(r => (args[1] as string[]).includes(r.id)));
    }
    if (channel === 'decisions:list') {
      return structuredClone(ipc.records);
    }
    if (channel === 'decisions:resolve') {
      const req = args[0];
      const next = ipc.records.map(r => r.id === req.id
        ? { ...r, status: 'answered' as const, attention: 'answered' as const, answerDelivery: 'delivered' as const, answeredBy: { kind: 'human' as const, via: 'card' as const }, answers: req.answers }
        : r);
      ipc.records = next;
      const updated = next.find(r => r.id === req.id)!;
      ipc.emit('decisions:changed', updated);
      return { settled: true };
    }
    if (channel === 'decisions:dismiss') {
      const next = ipc.records.map(r => r.id === args[0] ? { ...r, attention: 'dismissed' as const } : r);
      ipc.records = next;
      const updated = next.find(r => r.id === args[0])!;
      ipc.emit('decisions:changed', updated);
      return { settled: true };
    }
    return [];
  });
});

afterEach(() => {
  mounted.splice(0).forEach(w => w.unmount());
});

async function mountChatAndForYou(record: DecisionRecord) {
  const controller = new ChatController();
  controller.setBackendThreadId(record.conversationId);
  const inlineMsg: ToolQuestionMessage = {
    id:         asMessageId(`card-${ record.id }`),
    kind:       'tool_question',
    createdAt:  record.createdAt,
    questionId: record.id,
    questions:  record.questions ?? [],
    status:     'pending',
  };
  controller.appendMessage(inlineMsg);

  const owner = ref<string | undefined>(record.conversationId);
  const transcriptIds = ref([record.id]);
  let store!: ChatDecisionStore;

  const Host = defineComponent({
    setup() {
      store = ChatDecisions.provide(owner, transcriptIds);
      return () => h('div', [
        h('div', { class: 'inline-surface' }, [h(MessageRouter, { msg: controller.messages.value[0] })]),
        h('div', { class: 'foryou-surface' }, [h(ForYouPanel)]),
      ]);
    },
  });

  const wrapper = mount(Host, {
    global: {
      provide: {
        [ChatControllerKey as symbol]:   controller,
        'chat:activity-context':         { backendThreadId: owner },
        'chat:main-decision-transcript': ref(true),
      },
    },
  });
  mounted.push(wrapper);
  await flushPromises();
  return { wrapper, store, controller };
}

describe('Question card chat-sync UI & bidirectional sync', () => {
  it('labels chat-answered cards distinctly in DecisionAttention and DecisionRoutePresenter', () => {
    // risk: user clarity — chat-answered cards must say Answered in chat without hijacking Duplicate request or card-answered labels.
    const chatAnswered = makeOpenQuestion('q-chat', {
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answeredBy:     { kind: 'human', via: 'chat' },
      settledAt:      500,
      answers:        [{ question: 'Which approach should we ship?', selected: ['Option B'] }],
      payload:        { answerRoute: 'inbox', answeredInChat: true },
    });
    const cardAnswered = makeOpenQuestion('q-card', {
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answeredBy:     { kind: 'human', via: 'card' },
      answers:        [{ question: 'Which approach should we ship?', selected: ['Option A'] }],
    });
    const duplicate = makeOpenQuestion('q-dup', {
      status:       'expired',
      supersededBy: 'q-newer',
    });

    expect(DecisionAttention.label(chatAnswered)).toBe('Answered in chat');
    expect(DecisionAttention.active(chatAnswered)).toBe(false);
    expect(DecisionAttention.humanActionable(chatAnswered)).toBe(false);
    expect(DecisionAttention.label(cardAnswered)).toBe('Answered');
    expect(DecisionAttention.label(duplicate)).toBe('Duplicate request');

    const presenter = new DecisionRoutePresenter({ now: () => 1_000 });
    const routedChat = presenter.present({
      ...chatAnswered,
      route: {
        authority:   'any',
        chain:       [{ threadId: 'thread-sync', channel: 'sulla-desktop', agentId: 'human', kind: 'human' }],
        holderIndex: 0,
        holderSince: 100,
        history:     [{ threadId: 'thread-sync', agentId: 'human', action: 'answered', at: 500 }],
      },
    });
    expect(routedChat.turn).toBe('settled');
    expect(routedChat.statusLabel).toBe('Answered in chat');
    expect(routedChat.answeredByLabel).toBe('Answered in chat');
    expect(routedChat.answerSummary).toBe('Option B');
  });

  it('syncs inline card, For You panel, and tab Needs-you badge immediately when resolved in chat', async() => {
    // risk: stale Needs-you indicator — answering in plain chat must immediately lock the inline card, move For You to Past, and clear openCount.
    const record = ipc.records[0];
    const { wrapper, store } = await mountChatAndForYou(record);
    const iconResolver = new TabNeedsYouIconResolver();

    expect(store.openCount.value).toBe(1);
    expect(iconResolver.resolve('chat', store.openCount.value ? 'you' : 'idle', 'chat.svg')).toEqual({ kind: 'alert' });
    expect(wrapper.findAll('.foryou-surface .fy-request')).toHaveLength(1);

    const settled: DecisionRecord = {
      ...record,
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answeredBy:     { kind: 'human', via: 'chat' },
      settledAt:      500,
      answers:        [{ question: 'Which approach should we ship?', selected: ['Option B'] }],
      payload:        { answerRoute: 'inbox', answeredInChat: true },
    };
    ipc.records = [settled];
    ipc.emit('decisions:changed', settled);
    await flushPromises();

    expect(store.openCount.value).toBe(0);
    expect(iconResolver.resolve('chat', store.openCount.value ? 'you' : 'idle', 'chat.svg')).toEqual({ kind: 'standard', path: 'chat.svg' });
    expect(wrapper.findAll('.foryou-surface .fy-request')).toHaveLength(0);
    expect(wrapper.find('.foryou-surface .fy-past-item').text()).toContain('Answered in chat');
    expect(wrapper.find('.foryou-surface .fy-past-item').text()).toContain('Option B');

    const inline = wrapper.find('.inline-surface');
    expect(inline.find('.qc-state').text()).toContain('Answered in chat');
    expect(inline.find('.qc-submit').exists()).toBe(false);
    // Draft picks must sync so Option B is highlighted inline without needing a page reload.
    expect(inline.findAll('.qc-option.picked').map(el => el.text())).toContain('Option B');

    // Also verify a free-text chat summary renders in the inline summary list and For You Past.
    const freeTextRecord = makeOpenQuestion('q-sync-free');
    ipc.records = [freeTextRecord];
    const freeRun = await mountChatAndForYou(freeTextRecord);
    const settledFree: DecisionRecord = {
      ...freeTextRecord,
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answeredBy:     { kind: 'human', via: 'chat' },
      settledAt:      600,
      answers:        [{ question: 'Which approach should we ship?', selected: ['Use Option B with zero schema migration'] }],
      payload:        { answerRoute: 'inbox', answeredInChat: true },
    };
    ipc.records = [settledFree];
    ipc.emit('decisions:changed', settledFree);
    await flushPromises();
    expect(freeRun.store.openCount.value).toBe(0);
    expect(freeRun.wrapper.find('.inline-surface .qc-state').text()).toContain('Answered in chat');
    expect(freeRun.wrapper.find('.inline-surface .qc-answers').text()).toContain('Use Option B with zero schema migration');
    expect(freeRun.wrapper.find('.foryou-surface .fy-past-item').text()).toContain('Use Option B with zero schema migration');
  });

  it('keeps inline card click and For You card click bidirectionally in sync', async() => {
    // risk: bidirectional surface drift — clicking an answer on either surface must settle both surfaces and clear openCount.
    const first = makeOpenQuestion('q-inline-click');
    ipc.records = [first];
    const inlineRun = await mountChatAndForYou(first);

    await inlineRun.wrapper.findAll('.inline-surface [role="radio"]')[0].trigger('click');
    await inlineRun.wrapper.find('.inline-surface .qc-submit').trigger('click');
    await flushPromises();

    expect(inlineRun.store.openCount.value).toBe(0);
    expect(inlineRun.wrapper.findAll('.foryou-surface .fy-request')).toHaveLength(0);
    expect(inlineRun.wrapper.find('.foryou-surface .fy-past-item').text()).toContain('Option A');

    const second = makeOpenQuestion('q-foryou-click');
    ipc.records = [second];
    const forYouRun = await mountChatAndForYou(second);

    await forYouRun.wrapper.findAll('.foryou-surface [role="radio"]')[1].trigger('click');
    await forYouRun.wrapper.find('.foryou-surface .qc-submit').trigger('click');
    await flushPromises();

    expect(forYouRun.store.openCount.value).toBe(0);
    expect(forYouRun.wrapper.find('.inline-surface .qc-submit').exists()).toBe(false);
    expect(forYouRun.wrapper.findAll('.inline-surface .qc-option.picked').map(el => el.text())).toContain('Option B');
  });

  it('clears pending transcript status in PersonaAdapter when a decision is dismissed', async() => {
    // risk: stale thread activity — dismissing a pending decision must not leave PersonaAdapter messages pending because record.status stayed pending.
    const controller = new ChatController();
    const qMsg: ToolQuestionMessage = {
      id: asMessageId('m-q'), kind: 'tool_question', createdAt: 100, questionId: 'q-dismiss',
      questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }], status: 'pending',
    };
    const aMsg: ToolApprovalMessage = {
      id: asMessageId('m-a'), kind: 'tool_approval', createdAt: 101, approvalId: 'a-dismiss',
      toolName: 'exec', command: 'ls', reason: 'test', decision: 'pending',
    };
    controller.appendMessage(qMsg);
    controller.appendMessage(aMsg);

    const ci = {
      messages: ref([]), messagesRevision: ref(0), hasMessages: ref(false), graphRunning: ref(false), showContinueButton: ref(false),
      threadId: ref('thread-sync'), loading: ref(false),
      totalTokensUsed: ref(0), totalPromptTokens: ref(0), totalCompletionTokens: ref(0),
      totalInputCost: ref(0), totalOutputCost: ref(0), totalCost: ref(0),
      responseCount: ref(0), averageResponseTime: ref(0), tokensPerSecond: ref(0),
      onSpeakDispatch: () => () => undefined,
      onHumanSendReceipt: () => () => undefined,
      stop: vi.fn(), continueRun: vi.fn(), cancelHumanSends: vi.fn(), dispose: vi.fn(),
    };
    const adapter = new PersonaAdapter(controller, {}, ci as any);
    await flushPromises();

    ipc.emit('decisions:changed', makeOpenQuestion('q-dismiss', { status: 'pending', attention: 'dismissed' }));
    ipc.emit('decisions:changed', {
      id: 'a-dismiss', conversationId: 'thread-sync', channel: 'sulla-desktop', title: 'Allow exec?',
      kind: 'approval', status: 'pending', attention: 'dismissed', createdAt: 101, expiresAt: 999_999_999_999,
    } satisfies DecisionRecord);
    await flushPromises();

    expect((controller.messages.value.find(m => m.id === qMsg.id) as ToolQuestionMessage).status).toBe('timed_out');
    expect((controller.messages.value.find(m => m.id === aMsg.id) as ToolApprovalMessage).decision).toBe('timed_out');
    adapter.dispose();
  });
});
