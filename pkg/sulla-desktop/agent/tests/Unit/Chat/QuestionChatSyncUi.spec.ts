// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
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
  records:           [] as DecisionRecord[],
  transcriptRecords: [] as DecisionRecord[],
  listeners:         new Map<string, Set<(...args: any[]) => void>>(),
  invoke:            vi.fn(),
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
    payload:        { answerRoute: 'inbox', askedVia: 'ask_user_question' },
    ...overrides,
  };
}

const mounted: Array<{ unmount(): void }> = [];

beforeEach(() => {
  ipc.records = [makeOpenQuestion()];
  ipc.transcriptRecords = [];
  ipc.listeners.clear();
  ipc.invoke.mockReset();
  ipc.invoke.mockImplementation(async(channel: string, ...args: any[]) => {
    if (channel === 'decisions:conversation') {
      return structuredClone(ipc.records.filter(r => r.conversationId === args[0]));
    }
    if (channel === 'decisions:transcript') {
      const wanted = args[1] as string[];
      const combined = [...ipc.records, ...ipc.transcriptRecords];
      return structuredClone(combined.filter(r => wanted.includes(r.id)));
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

async function mountChatAndForYou(record: DecisionRecord, extraTranscriptIds: string[] = []) {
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
  const transcriptIds = ref([record.id, ...extraTranscriptIds]);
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
  it('treats chat-answered cards as settled and non-actionable across DecisionAttention and DecisionRoutePresenter', () => {
    // risk: stale attention state — chat-answered cards must flip to settled/non-actionable and expose the answer summary.
    const chatAnswered = makeOpenQuestion('q-chat', {
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answeredBy:     { kind: 'human', via: 'chat' },
      settledAt:      500,
      answers:        [{ question: 'Which approach should we ship?', selected: ['Option B'] }],
      payload:        { answerRoute: 'inbox', askedVia: 'ask_user_question', answeredInChat: true },
    });
    const cardAnswered = makeOpenQuestion('q-card', {
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answeredBy:     { kind: 'human', via: 'card' },
      answers:        [{ question: 'Which approach should we ship?', selected: ['Option A'] }],
    });

    expect(DecisionAttention.isAnsweredInChat(chatAnswered)).toBe(true);
    expect(DecisionAttention.isAnsweredInChat(cardAnswered)).toBe(false);
    expect(DecisionAttention.active(chatAnswered)).toBe(false);
    expect(DecisionAttention.humanActionable(chatAnswered)).toBe(false);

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
    expect(routedChat.answerSummary).toBe('Option B');
  });

  it('syncs inline card picked option, For You active->past transition, and tab Needs-you badge when resolved in chat', async() => {
    // risk: stale Needs-you indicator — answering in plain chat must immediately lock the inline card, sync picks, move For You to Past, and clear openCount.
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
      payload:        { answerRoute: 'inbox', askedVia: 'ask_user_question', answeredInChat: true },
    };
    ipc.records = [settled];
    ipc.emit('decisions:changed', settled);
    await flushPromises();

    expect(store.openCount.value).toBe(0);
    expect(iconResolver.resolve('chat', store.openCount.value ? 'you' : 'idle', 'chat.svg')).toEqual({ kind: 'standard', path: 'chat.svg' });
    expect(wrapper.findAll('.foryou-surface .fy-request')).toHaveLength(0);
    expect(wrapper.findAll('.foryou-surface .fy-past-item')).toHaveLength(1);
    expect(wrapper.find('.foryou-surface .fy-past-item').text()).toContain('Option B');

    const inline = wrapper.find('.inline-surface');
    expect(inline.find('.qc-submit').exists()).toBe(false);
    expect(inline.findAll('.qc-option.picked').map(el => el.text())).toContain('Option B');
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

  it('updates history-only transcript records in place on decisions:changed without promoting them into decisions or openCount', async() => {
    // risk: inflated openCount — a decisions:changed event for a history-only record must not promote it into decisions.
    const rootQuestion = makeOpenQuestion('q-root-closed', {
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answers:        [{ question: 'Which approach should we ship?', selected: ['Option A'] }],
    });
    const historyOnly = makeOpenQuestion('q-history-only', {
      conversationId:         'child-thread-only',
      relatedConversationIds: ['thread-sync'],
      status:                 'pending',
      attention:              'active',
    });
    ipc.records = [rootQuestion];
    ipc.transcriptRecords = [historyOnly];

    const { store } = await mountChatAndForYou(rootQuestion, [historyOnly.id]);
    expect(store.decisions.value.map(r => r.id)).toEqual([rootQuestion.id]);
    expect(store.openCount.value).toBe(0);
    expect(store.inlineRecord(historyOnly.id, 'question')?.status).toBe('pending');

    // Create a draft for the history-only record and emit a decisions:changed event for it.
    const draft = store.draft(historyOnly);
    const updatedHistoryOnly: DecisionRecord = {
      ...historyOnly,
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answeredBy:     { kind: 'human', via: 'chat' },
      answers:        [{ question: 'Which approach should we ship?', selected: ['Option B'] }],
      payload:        { answerRoute: 'inbox', askedVia: 'ask_user_question', answeredInChat: true },
    };
    ipc.transcriptRecords = [updatedHistoryOnly];
    ipc.emit('decisions:changed', updatedHistoryOnly);
    await flushPromises();

    expect(store.decisions.value.map(r => r.id)).toEqual([rootQuestion.id]);
    expect(store.openCount.value).toBe(0);
    expect(store.inlineRecord(historyOnly.id, 'question')?.status).toBe('answered');
    expect(draft.picks).toEqual([['Option B']]);
  });

  it('re-syncs the inline draft when an interrupted answer delivery reopens the card', async() => {
    // risk: lost draft on retry — interrupted delivery must restore saved answers into the editable draft.
    const queued = makeOpenQuestion('q-interrupted', {
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'queued',
      answers:        [{ question: 'Which approach should we ship?', selected: ['Option A'] }],
    });
    ipc.records = [queued];
    const { store } = await mountChatAndForYou(queued);

    const draft = store.draft(queued);
    draft.picks = [['Option B']];

    const interrupted: DecisionRecord = {
      ...queued,
      answerDelivery: 'interrupted',
    };
    ipc.records = [interrupted];
    ipc.emit('decisions:changed', interrupted);
    await flushPromises();

    expect(draft.picks).toEqual([['Option A']]);
  });

  it('updates PersonaAdapter transcript statuses when decisions are dismissed or answered in chat', async() => {
    // risk: stale thread activity — dismissing or answering a pending decision must transition PersonaAdapter transcript statuses cleanly.
    const controller = new ChatController();
    const qDismiss: ToolQuestionMessage = {
      id: asMessageId('m-q-dismiss'), kind: 'tool_question', createdAt: 100, questionId: 'q-dismiss',
      questions: [{ question: 'Proceed?', options: [{ label: 'Yes' }] }], status: 'pending',
    };
    const qAnswered: ToolQuestionMessage = {
      id: asMessageId('m-q-answered'), kind: 'tool_question', createdAt: 101, questionId: 'q-answered',
      questions: [{ question: 'Ship?', options: [{ label: 'Yes' }, { label: 'No' }] }], status: 'pending',
    };
    const aDismiss: ToolApprovalMessage = {
      id: asMessageId('m-a-dismiss'), kind: 'tool_approval', createdAt: 102, approvalId: 'a-dismiss',
      command: 'ls', reason: 'test', decision: 'pending',
    };
    controller.appendMessage(qDismiss);
    controller.appendMessage(qAnswered);
    controller.appendMessage(aDismiss);

    const ci = {
      messages: ref([]), messagesRevision: ref(0), hasMessages: ref(false), graphRunning: ref(false), showContinueButton: ref(false),
      threadId: ref('thread-sync'), loading: ref(false),
      requestResumeSnapshot: async() => [],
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
    ipc.emit('decisions:changed', makeOpenQuestion('q-answered', {
      status:         'answered',
      attention:      'answered',
      answerDelivery: 'delivered',
      answeredBy:     { kind: 'human', via: 'chat' },
      answers:        [{ question: 'Ship?', selected: ['Yes'] }],
    }));
    ipc.emit('decisions:changed', {
      id: 'a-dismiss', conversationId: 'thread-sync', channel: 'sulla-desktop', title: 'Allow exec?',
      kind: 'approval', status: 'pending', attention: 'dismissed', createdAt: 102, expiresAt: 999_999_999_999,
    } satisfies DecisionRecord);
    await flushPromises();

    expect((controller.messages.value.find(m => m.id === qDismiss.id) as ToolQuestionMessage).status).toBe('timed_out');
    expect((controller.messages.value.find(m => m.id === qAnswered.id) as ToolQuestionMessage)).toMatchObject({
      status:  'answered',
      answers: [{ question: 'Ship?', selected: ['Yes'] }],
    });
    expect((controller.messages.value.find(m => m.id === aDismiss.id) as ToolApprovalMessage).decision).toBe('timed_out');
    adapter.dispose();
  });
});
