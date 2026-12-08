// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, provide, ref } from 'vue';

import type { DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';

// The chat inline card and the Decide page's answer panel (DecideAnswerPanel + DecideAnswerPanelController,
// wired exactly as DecidePage wires them) are two independent renderer surfaces; both reach the
// real main-process DecisionService through decisions:resolve. Only the database and the Electron
// bridge are replaced: persistence by an in-memory repository with the same conditional-update
// semantics as HumanDecisionRepository.settle (UPDATE … WHERE status IN ('pending','deferred')).
vi.mock('@pkg/agent/database/PostgresClient', () => ({ postgresClient: { query: vi.fn(async() => []) } }));
const followUps = vi.hoisted(() => ({ events: [] as { channel: string; message: any }[] }));
vi.mock('@pkg/agent/services/WebSocketClientService', () => ({ getWebSocketClientService: () => ({
  send: async(channel: string, message: any) => { if (message?.type === 'decision_answer_queued') followUps.events.push({ channel, message }); return true },
}) }));
vi.mock('@pkg/pages/chat/components/transcript/TurnSulla.vue', () => ({ default: {} }));
const nav = vi.hoisted(() => ({ push: vi.fn(async() => undefined), openChat: vi.fn(async() => ({ ok: true as const })), restored: [] as string[] }));
vi.mock('vue-router', () => ({ useRouter: () => ({ push: nav.push }) }));
vi.mock('@pkg/pages/chat/services/historyRestore', () => ({ restoreChatFromHistory: (entry: { id: string }) => { nav.restored.push(entry.id); return { id: `tab-${ entry.id }` } } }));

const bridge = vi.hoisted(() => ({
  handlers: new Map<string, (...args: any[]) => Promise<unknown>>(),
  listeners: new Map<string, Set<(event: unknown, payload: unknown) => void>>(),
}));
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: async(channel: string, ...args: unknown[]) => {
      const handler = bridge.handlers.get(channel);
      if (!handler) throw new Error(`Unexpected IPC: ${ channel }`);
      // Structured clone mirrors Electron's IPC boundary: no shared object identity across processes.
      return structuredClone(await handler(...args.map(arg => structuredClone(arg))));
    },
    send: vi.fn(),
    sendSync: vi.fn(),
    on: (channel: string, listener: (event: unknown, payload: unknown) => void) => {
      if (!bridge.listeners.has(channel)) bridge.listeners.set(channel, new Set());
      bridge.listeners.get(channel)!.add(listener);
    },
    removeListener: (channel: string, listener: (event: unknown, payload: unknown) => void) => { bridge.listeners.get(channel)?.delete(listener) },
  },
}));

import { DecisionService } from '@pkg/agent/services/DecisionService';
import MessageRouter from '@pkg/pages/chat/components/transcript/MessageRouter.vue';
import ForYouPanel from '@pkg/pages/chat/components/sidedock/ForYouPanel.vue';
import ToolApproval from '@pkg/pages/chat/components/tool/ToolApproval.vue';
import ToolQuestion from '@pkg/pages/chat/components/tool/ToolQuestion.vue';
import { ChatDecisions } from '@pkg/pages/chat/composables/useChatDecisions';
import DecideAnswerPanel from '@pkg/pages/chat/decisions/DecideAnswerPanel.vue';
import { DecideAnswerPanelController } from '@pkg/pages/chat/decisions/DecideAnswerPanelController';
import { DecisionConversationOpener } from '@pkg/pages/chat/decisions/DecisionConversationOpener';
import type { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import type { ToolApprovalMessage, ToolQuestionMessage } from '@pkg/pages/chat/models/Message';
import { asMessageId } from '@pkg/pages/chat/types/chat';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';

/** In-memory human_decisions table. `settle` is a single conditional write, like the SQL it replaces. */
class InMemoryDecisionTable {
  readonly rows = new Map<string, DecisionRecord>();
  readonly settleAttempts: string[] = [];
  private gate: Promise<void> = Promise.resolve();

  /** Hold every write until `release` so both surfaces are in flight at the same time. */
  hold(): () => void {
    let release!: () => void;
    this.gate = new Promise<void>(resolve => { release = resolve });
    return release;
  }

  async insert(record: DecisionRecord): Promise<void> { this.rows.set(record.id, structuredClone(record)) }
  async settle(id: string, status: string, next: DecisionRecord): Promise<boolean> {
    this.settleAttempts.push(status);
    await this.gate;
    const row = this.rows.get(id);
    if (!row || !['pending', 'deferred'].includes(row.status)) return false;
    this.rows.set(id, structuredClone({ ...next, status } as DecisionRecord));
    return true;
  }

  async expirePending(): Promise<undefined> { return undefined }
  async expireUnavailableApprovals(): Promise<DecisionRecord[]> { return [] }
  async listRecent(): Promise<DecisionRecord[]> { return [...this.rows.values()].sort((a, b) => b.createdAt - a.createdAt) }
  async ancestry(conversationId: string): Promise<string[]> { return [conversationId] }
  async expireOpenDecisions(): Promise<DecisionRecord[]> { return [] }
  async preserveAncestry(): Promise<void> {}
  async listForConversation(conversationId: string): Promise<DecisionRecord[]> { return [...this.rows.values()].filter(row => row.conversationId === conversationId) }
  async listTranscriptDecisions(conversationId: string, ids: string[]): Promise<DecisionRecord[]> { return (await this.listForConversation(conversationId)).filter(row => ids.includes(row.id)) }
  async findById(id: string): Promise<DecisionRecord | undefined> { return this.rows.get(id) }
  async findConversation(recordOrConversationId: DecisionRecord | string): Promise<{ id: string; agentId: string | null; type: 'chat' | 'graph' } | null> {
    const conversationId = typeof recordOrConversationId === 'string' ? recordOrConversationId : recordOrConversationId.conversationId;
    return { id: conversationId, agentId: null, type: 'chat' };
  }
  async taskForThread(): Promise<null> { return null }
  async queueLateAnswer(record: DecisionRecord, answers: DecisionRecord['answers'], _body: string, options: { retainOnly?: boolean } = {}): Promise<DecisionRecord | undefined> {
    const row = this.rows.get(record.id);
    if (!row || row.answerDelivery) return undefined;
    const next = { ...row, status: 'answered' as const, attention: 'answered' as const, answers, answeredBy: record.answeredBy, answerDelivery: options.retainOnly ? 'unavailable' as const : 'queued' as const };
    this.rows.set(record.id, next);
    return next;
  }
  async markQuestionAnswerDelivered(id: string): Promise<boolean> {
    const row = this.rows.get(id);
    if (!row || row.answerDelivery !== 'queued') return false;
    this.rows.set(id, { ...row, answerDelivery: 'delivered' });
    return true;
  }
}

/** Main-process side: the real DecisionService wired to the renderer bridge the way sullaApprovalEvents.ts does it. */
class DecisionDesk {
  readonly table = new InMemoryDecisionTable();
  readonly receipts: { settled: boolean }[] = [];
  readonly changes: DecisionRecord[] = [];
  readonly service = new DecisionService(undefined, {
    decisions:         this.table as any,
    pendingDecisions:  this.table as any,
    parentFyiNotifier: { notify: async() => undefined } as any,
    escalation:        { reconcile: async() => undefined } as any,
  });

  constructor() {
    this.service.subscribe(record => {
      this.changes.push(record);
      for (const listener of [...bridge.listeners.get('decisions:changed') ?? []]) listener({}, structuredClone(record));
    });
    bridge.handlers.set('decisions:list', () => this.service.list());
    bridge.handlers.set('decisions:conversation', (id: string, before?: { at: number; id: string }) => this.service.listForConversation(id, before));
    bridge.handlers.set('decisions:transcript', (id: string, ids: string[]) => this.service.listTranscriptDecisions(id, ids));
    bridge.handlers.set('decisions:transcript-history', async() => []);
    bridge.handlers.set('decisions:resolve', async(response: DecisionResponse) => {
      const receipt = await this.service.resolve(response, { kind: 'human' });
      this.receipts.push(receipt);
      return receipt;
    });
  }

  accepted(): number { return this.receipts.filter(receipt => receipt.settled).length }
}

const owner = 'main-thread';
const mounted: ReturnType<typeof mount>[] = [];

/** The chat transcript surface: the original inline card bound to the durable record. */
function mountInlineCard(message: ToolQuestionMessage | ToolApprovalMessage) {
  const controller = { messages: ref([message]), thread: ref({ id: 'ui-thread' }), send: vi.fn(), answerQuestion: vi.fn(), approveTool: vi.fn(), denyTool: vi.fn() };
  const decisionId = message.kind === 'tool_question' ? message.questionId! : message.approvalId!;
  const wrapper = mount(defineComponent({
    setup() {
      const thread = ref<string | undefined>(owner);
      ChatDecisions.provide(thread, ref([decisionId]));
      provide(ChatControllerKey, controller as unknown as ChatController);
      provide('chat:main-decision-transcript', ref(true));
      provide('chat:activity-context', { backendThreadId: thread });
      return () => h(MessageRouter, { msg: message });
    },
  }));
  mounted.push(wrapper);
  return { wrapper, controller };
}

/** The opt-in drawer and the transcript card share ChatPage's one scoped ChatDecisions store. */
function mountDrawerAndInlineCard(message: ToolQuestionMessage) {
  const controller = { messages: ref([message]), thread: ref({ id: 'ui-thread', backendThreadId: owner }), send: vi.fn(), answerQuestion: vi.fn(), approveTool: vi.fn(), denyTool: vi.fn() };
  let store: ReturnType<typeof ChatDecisions.provide> | null = null;
  const wrapper = mount(defineComponent({
    setup() {
      const thread = ref<string | undefined>(owner);
      store = ChatDecisions.provide(thread, ref([message.questionId!]));
      provide(ChatControllerKey, controller as unknown as ChatController);
      provide('chat:main-decision-transcript', ref(true));
      provide('chat:activity-context', { backendThreadId: thread });
      return () => h('div', [h(ForYouPanel), h(MessageRouter, { msg: message })]);
    },
  }));
  mounted.push(wrapper);
  return { wrapper, controller, get store() { return store! } };
}

/**
 * The Decide surface: the answer panel for the record as Decide lists it (read over the bridge), with its
 * controller wired to ipcRenderer and a list refresh, the same way DecidePage constructs it.
 */
async function mountDecidePanel(id: string) {
  const listed = (await ipcRenderer.invoke('decisions:list') as DecisionRecord[]).find(row => row.id === id)!;
  const record = ref(listed);
  const panel = new DecideAnswerPanelController(
    { invoke: (channel, response) => ipcRenderer.invoke(channel, response) },
    async() => { record.value = (await ipcRenderer.invoke('decisions:list') as DecisionRecord[]).find(row => row.id === id) ?? record.value },
  );
  const opener = new DecisionConversationOpener({ open: nav.openChat });
  panel.open(listed);
  const wrapper = mount(defineComponent({ setup: () => () => h(DecideAnswerPanel, { record: record.value, panel, opener }) }));
  mounted.push(wrapper);
  return wrapper;
}

describe('one answer when the inline card and the Decide answer panel submit the same decision', () => {
  let desk: DecisionDesk;
  beforeEach(() => {
    bridge.handlers.clear();
    followUps.events.length = 0;
    nav.push.mockClear();
    nav.openChat.mockClear();
    nav.restored.length = 0;
    desk = new DecisionDesk();
  });
  afterEach(() => { for (const wrapper of mounted.splice(0)) wrapper.unmount() });

  it('accepts only the first question answer; the asker receives it once and Decide is told it was not accepted', async() => {
    // risk: irreversible side effects — two surfaces must never deliver two (different) answers to one waiting agent.
    const questions = [{ question: 'Where should it deploy?', options: [{ label: 'Staging' }, { label: 'Production' }] }];
    const { record, result } = await desk.service.request({ kind: 'question', conversationId: owner, channel: 'sulla-desktop', title: 'Where should it deploy?', questions } as any);
    const delivered = vi.fn();
    void result.then(delivered);

    const inline = mountInlineCard({ id: asMessageId('original-question'), kind: 'tool_question', createdAt: record.createdAt, status: 'pending', questions, questionId: record.id });
    const decide = await mountDecidePanel(record.id);
    await flushPromises();

    const card = inline.wrapper.getComponent(ToolQuestion);
    await card.get('[role=radio]').trigger('click');
    const production = decide.findAll('label.option').find(option => option.text().includes('Production'))!;
    await production.get('input[type=radio]').trigger('change');

    const release = desk.table.hold();
    await card.get('button.qc-submit').trigger('click');
    await decide.findAll('button').find(button => button.text() === 'Send answer')!.trigger('click');
    release();
    await flushPromises();

    expect(desk.accepted()).toBe(1);
    expect(desk.receipts).toHaveLength(2);
    expect(desk.table.rows.get(record.id)).toMatchObject({ status: 'answered', answers: [{ question: 'Where should it deploy?', selected: ['Staging'] }] });
    await expect(result).resolves.toMatchObject({ status: 'answered', answers: [{ question: 'Where should it deploy?', selected: ['Staging'] }] });
    expect(delivered).toHaveBeenCalledTimes(1);
    expect(desk.changes.filter(change => change.id === record.id && change.status === 'answered')).toHaveLength(1);
    expect(followUps.events).toHaveLength(1);
    expect(followUps.events[0]).toMatchObject({ channel: 'sulla-desktop', message: {
      type: 'decision_answer_queued', id: `decision-follow-up:${ record.id }`, data: { decisionId: record.id },
    } });
    expect(card.props('msg')).toMatchObject({ status: 'answered', answers: [{ question: 'Where should it deploy?', selected: ['Staging'] }] });
    expect(decide.get('[role=alert]').text()).not.toBe('');
    expect(nav.push).not.toHaveBeenCalled();
    expect(nav.openChat).not.toHaveBeenCalled();
    expect(inline.controller.answerQuestion).not.toHaveBeenCalled();
    expect(inline.controller.send).not.toHaveBeenCalled();
  });

  it('delivers exactly once when Decide answers before the inline chat card', async() => {
    // risk: duplicate communication — the Decide surface and chat card must share the same answer delivery claim whichever one wins.
    const questions = [{ question: 'Where should it deploy?', options: [{ label: 'Staging' }, { label: 'Production' }] }];
    const { record } = await desk.service.request({ kind: 'question', conversationId: owner, channel: 'sulla-desktop', title: 'Where should it deploy?', questions } as any);
    const inline = mountInlineCard({ id: asMessageId('decide-first-question'), kind: 'tool_question', createdAt: record.createdAt, status: 'pending', questions, questionId: record.id });
    const decide = await mountDecidePanel(record.id);
    await flushPromises();

    const card = inline.wrapper.getComponent(ToolQuestion);
    await card.get('[role=radio]').trigger('click');
    const production = decide.findAll('label.option').find(option => option.text().includes('Production'))!;
    await production.get('input[type=radio]').trigger('change');

    const release = desk.table.hold();
    await decide.findAll('button').find(button => button.text() === 'Send answer')!.trigger('click');
    await card.get('button.qc-submit').trigger('click');
    release();
    await flushPromises();

    expect(desk.table.rows.get(record.id)).toMatchObject({ status: 'answered', answers: [{ question: 'Where should it deploy?', selected: ['Production'] }] });
    expect(followUps.events).toHaveLength(1);
    expect(followUps.events[0].message).toMatchObject({ type: 'decision_answer_queued', data: { decisionId: record.id } });
  });

  it('accepts only the first of opposing approval actions; the operation is never both approved and denied', async() => {
    // risk: irreversible side effects — an approval executes the waiting operation exactly once, with one outcome.
    const { record, result } = await desk.service.request({ kind: 'approval', conversationId: owner, channel: 'sulla-desktop', title: 'Publish the preview?', toolName: 'publish_preview' } as any);
    const inline = mountInlineCard({ id: asMessageId('original-approval'), kind: 'tool_approval', createdAt: record.createdAt, approvalId: record.id, reason: 'User permission required', command: 'preview --publish', decision: 'pending' });
    const decide = await mountDecidePanel(record.id);
    await flushPromises();

    const release = desk.table.hold();
    await inline.wrapper.getComponent(ToolApproval).get('button.approve').trigger('click');
    await decide.findAll('button').find(button => button.text() === 'Deny')!.trigger('click');
    release();
    await flushPromises();

    expect(desk.accepted()).toBe(1);
    expect(desk.receipts).toHaveLength(2);
    expect(desk.table.rows.get(record.id)?.status).toBe('approved');
    await expect(result).resolves.toMatchObject({ status: 'approved' });
    expect(desk.changes.filter(change => change.id === record.id && ['approved', 'denied'].includes(change.status))).toEqual([expect.objectContaining({ status: 'approved' })]);
    expect(inline.wrapper.getComponent(ToolApproval).props('msg').decision).toBe('approved');
    expect(decide.get('[role=alert]').text()).not.toBe('');
    expect(nav.push).not.toHaveBeenCalled();
    expect(nav.openChat).not.toHaveBeenCalled();
  });
});

describe('For You and the chat card resolve through one decision store', () => {
  let desk: DecisionDesk;
  beforeEach(() => {
    bridge.handlers.clear();
    followUps.events.length = 0;
    desk = new DecisionDesk();
  });
  afterEach(() => { for (const wrapper of mounted.splice(0)) wrapper.unmount() });

  it.each(['drawer', 'card'] as const)('shares the answer when %s submits first and refuses the second answer', async(firstSurface) => {
    // risk: irreversible side effects — one decision must not deliver conflicting answers to a waiting agent.
    const questions = [{ question: 'Where should it deploy?', options: [{ label: 'Staging' }, { label: 'Production' }] }];
    const { record, result } = await desk.service.request({ kind: 'question', conversationId: owner, channel: 'sulla-desktop', title: 'Where should it deploy?', questions } as any);
    const cardMessage: ToolQuestionMessage = { id: asMessageId('drawer-question'), kind: 'tool_question', createdAt: record.createdAt, status: 'pending', questions, questionId: record.id };
    const fixture = mountDrawerAndInlineCard(cardMessage);
    await flushPromises();

    const cards = fixture.wrapper.findAllComponents(ToolQuestion);
    expect(cards).toHaveLength(2);
    const drawer = cards[0];
    const transcript = cards[1];
    const first = firstSurface === 'drawer' ? drawer : transcript;
    const answer = firstSurface === 'drawer' ? 'Staging' : 'Production';
    await first.findAll('[role=radio]')[firstSurface === 'drawer' ? 0 : 1].trigger('click');
    await first.get('button.qc-submit').trigger('click');
    await flushPromises();

    const expected = [{ question: 'Where should it deploy?', selected: [answer] }];
    expect(desk.accepted()).toBe(1);
    expect(desk.table.rows.get(record.id)).toMatchObject({ status: 'answered', answers: expected });
    if (firstSurface === 'drawer') {
      expect(transcript.props('msg')).toMatchObject({ status: 'answered', answers: expected });
    } else {
      expect(fixture.store.inlineRecord(record.id, 'question')).toMatchObject({ status: 'answered', answers: expected });
      expect(fixture.store.openCount.value).toBe(0);
      const settledDrawerRow = fixture.wrapper.findAll('.fy-past-item')
        .find(item => item.attributes('data-decision-id') === record.id);
      expect(settledDrawerRow?.text()).toContain(answer);
    }
    await expect(result).resolves.toMatchObject({ status: 'answered', answers: expected });

    await expect(fixture.store.resolve(record, 'answered', [{ question: 'Where should it deploy?', selected: ['Production'] }]))
      .rejects.toThrow(/no longer available|already being saved/i);
    expect(desk.accepted()).toBe(1);
  });
});
