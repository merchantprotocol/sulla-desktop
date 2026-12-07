// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, provide, ref } from 'vue';

import MessageRouter from '@pkg/pages/chat/components/transcript/MessageRouter.vue';
import ToolApproval from '@pkg/pages/chat/components/tool/ToolApproval.vue';
import ToolQuestion from '@pkg/pages/chat/components/tool/ToolQuestion.vue';
import ToolTask from '@pkg/pages/chat/components/tool/ToolTask.vue';
import { ChatDecisions } from '@pkg/pages/chat/composables/useChatDecisions';
import type { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { ChatDecisionScope, type ChatDecisionScopeInput } from '@pkg/pages/chat/decisions/ChatDecisionScope';
import { TranscriptReporting } from '@pkg/pages/chat/components/transcript/toolGroups';
import type { ReportingLevel } from '@pkg/pages/chat/models/ReportingLevel';
import type { ToolApprovalMessage, ToolQuestionMessage } from '@pkg/pages/chat/models/Message';
import { asMessageId } from '@pkg/pages/chat/types/chat';
import type { DecisionRecord, DecisionResponse } from '@pkg/shared/decisions';

// This route does not render Sulla replies; avoid starting unrelated browser-tab IPC at import time.
vi.mock('@pkg/pages/chat/components/transcript/TurnSulla.vue', () => ({ default: {} }));

const ipc = vi.hoisted(() => ({ invoke: vi.fn(), listeners: new Set<(event: unknown, record: DecisionRecord) => void>() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: ipc.invoke,
    send: vi.fn(),
    sendSync: vi.fn(),
    on: (channel: string, listener: (event: unknown, record: DecisionRecord) => void) => {
      if (channel === 'decisions:changed') ipc.listeners.add(listener);
    },
    removeListener: (_channel: string, listener: (event: unknown, record: DecisionRecord) => void) => ipc.listeners.delete(listener),
  },
}));

const owner = 'main-thread';
const approval: DecisionRecord = { id: 'permission', conversationId: owner, channel: 'sulla-desktop', kind: 'approval', status: 'pending', attention: 'active', title: 'Approve the operation', createdAt: 30, expiresAt: 0 };
const question: DecisionRecord = { ...approval, id: 'choice', kind: 'question', status: 'expired', createdAt: 10, title: 'Where?', questions: [{ question: 'Where?', options: [{ label: 'Staging' }, { label: 'Production' }] }] };
const task: DecisionRecord = { ...question, id: 'task', createdAt: 20, title: 'Review the preview', questions: [{ question: 'Review the preview', task: true, command: 'preview --open', options: [{ label: 'Done' }] }] };
let records: DecisionRecord[];
let historyOnly: Set<string>;
let beforeResolve: () => Promise<void>;
const mounted = new Set<ReturnType<typeof mount>>();
const submissions = () => ipc.invoke.mock.calls.filter(([channel]) => channel === 'decisions:resolve');

function publish(next: DecisionRecord): void {
  records = records.map(record => record.id === next.id ? next : record);
  for (const listener of ipc.listeners) listener(undefined, structuredClone(next));
}

beforeEach(() => {
  records = [structuredClone(question), structuredClone(task), { ...approval, expiresAt: Date.now() + 60_000 }];
  historyOnly = new Set();
  beforeResolve = async() => {};
  ipc.invoke.mockReset().mockImplementation(async(channel: string, input: unknown, ids?: string[]) => {
    if (channel === 'decisions:conversation') return structuredClone(records.filter(record => record.conversationId === input && !historyOnly.has(record.id)));
    if (channel === 'decisions:transcript') return structuredClone(records.filter(record => record.conversationId === input && ids?.includes(record.id)));
    if (channel === 'decisions:dismiss') {
      const current = records.find(record => record.id === input)!;
      publish({ ...current, attention: 'dismissed' });
      return { settled: true };
    }
    if (channel === 'decisions:resolve') {
      await beforeResolve();
      const response = input as DecisionResponse;
      const current = records.find(record => record.id === response.id && record.conversationId === response.conversationId);
      if (!current) return { settled: false };
      const late = current.status === 'expired';
      // A pass re-routes the decision without settling it, so its status is unchanged.
      const status: DecisionRecord['status'] = response.action === 'passed' ? current.status : response.action;
      publish({ ...current, attention: 'answered', answers: response.answers, ...(late ? { answerDelivery: 'queued' } : { status }) });
      return { settled: true, late };
    }
    throw new Error(`Unexpected IPC: ${ channel }`);
  });
});
afterEach(() => { for (const wrapper of mounted) wrapper.unmount(); mounted.clear(); ipc.listeners.clear(); });

/** A chat tab as ChatPage builds it; `tab` holds the ChatPage props the decision scope reads. */
function fixture(tab: ChatDecisionScopeInput = {}, includeLegacy = false) {
  const scope = new ChatDecisionScope();
  const main = scope.answersInline(tab);
  const thread = ref<string | undefined>(owner);
  const messages: (ToolQuestionMessage | ToolApprovalMessage)[] = [
    ...[question, task].map(record => ({
      id: asMessageId(`original-${ record.id }`), kind: 'tool_question', createdAt: record.createdAt, status: 'pending',
      questions: record.questions!, questionId: record.id,
    } satisfies ToolQuestionMessage)),
    { id: asMessageId('original-approval'), kind: 'tool_approval', createdAt: 30, approvalId: approval.id, reason: 'User permission required', command: 'preview --publish', decision: 'pending' } satisfies ToolApprovalMessage,
  ];
  if (includeLegacy) messages.push({ ...messages[0] as ToolQuestionMessage, id: asMessageId('legacy'), questionId: 'legacy-question' });
  const controller = { messages: ref(messages), thread: ref({ id: 'ui-thread' }), send: vi.fn(), answerQuestion: vi.fn(), approveTool: vi.fn(), denyTool: vi.fn() };
  const TranscriptHarness = defineComponent({
    setup: () => () => h('section', messages.map(msg => h(MessageRouter, { key: msg.id, msg }))),
  });
  const wrapper = mount(defineComponent({
    setup() {
      ChatDecisions.provide(thread, ref(scope.transcriptDecisionIds(messages, main)), ref(main));
      provide(ChatControllerKey, controller as unknown as ChatController);
      provide('chat:main-decision-transcript', ref(main));
      provide('chat:activity-context', { backendThreadId: thread });
      return () => h('div', [h(TranscriptHarness)]);
    },
  }));
  mounted.add(wrapper);
  return { controller, wrapper, messages, transcript: wrapper.getComponent(TranscriptHarness) };
}

describe('requests answered from their chat cards', () => {
  it.each(['Done', 'Preview is good'])('saves task %s and restores the original result after reload', async(reply) => {
    // risk: losing a recorded task acknowledgement or bypassing the durable route
    const { wrapper, transcript, controller } = fixture();
    await flushPromises();
    const card = transcript.getComponent(ToolTask);
    if (reply === 'Done') {
      await card.get('.tk-pri').trigger('click');
    } else {
      await card.get('footer button:last-child').trigger('click');
      await card.get('input').setValue(reply);
      await card.get('input').trigger('keyup.enter');
    }
    await flushPromises();
    expect(submissions()).toEqual([['decisions:resolve', { id: task.id, conversationId: owner, action: 'answered', answers: [{ question: task.title, selected: [reply] }] }]]);
    expect(controller.answerQuestion).not.toHaveBeenCalled();
    expect(controller.send).not.toHaveBeenCalled();
    wrapper.unmount();
    mounted.delete(wrapper);
    historyOnly.add(task.id);
    const reloaded = fixture();
    await flushPromises();
    const saved = reloaded.transcript.getComponent(ToolTask);
    expect(saved.props('msg')).toMatchObject({ id: 'original-task', status: 'answered', answers: [{ question: task.title, selected: [reply] }] });
    expect(saved.get('code').text()).toBe(task.questions![0].command);
    expect(saved.find('footer').exists()).toBe(false);
    expect(submissions()).toHaveLength(1);
  });

  it.each(['approved', 'denied'] as const)('sends one %s action and restores it outside the first inbox page', async(action) => {
    // risk: executing an approval twice or reopening a decided operation
    const { wrapper, transcript, controller } = fixture();
    await flushPromises();
    const card = transcript.getComponent(ToolApproval);
    const index = action === 'approved' ? 0 : 1;
    let release!: () => void;
    beforeResolve = () => new Promise<void>(resolve => { release = resolve; });
    await card.findAll('button')[index].trigger('click');
    expect(submissions()).toEqual([['decisions:resolve', { id: approval.id, conversationId: owner, action }]]);
    release();
    await flushPromises();
    // The card shows the saved Decide row, not the transcript's copy.
    expect(card.props('msg')).toMatchObject({ decision: action, command: approval.title });
    expect(controller.approveTool).not.toHaveBeenCalled();
    expect(controller.denyTool).not.toHaveBeenCalled();
    wrapper.unmount();
    mounted.delete(wrapper);
    historyOnly.add(approval.id);
    const reloaded = fixture();
    // While the saved outcome loads, nothing on the restored card can approve it a second time.
    expect(reloaded.transcript.findAll('button.approve, button.deny').filter(button => button.attributes('disabled') === undefined)).toHaveLength(0);
    await flushPromises();
    expect(reloaded.transcript.getComponent(ToolApproval).props('msg').decision).toBe(action);
    expect(reloaded.transcript.getComponent(ToolApproval).findAll('button.approve, button.deny')).toHaveLength(0);
    expect(ipc.invoke).toHaveBeenCalledWith('decisions:transcript', owner, [approval.id]);
    expect(submissions()).toHaveLength(1);
  });

  it('shows a durable answer from another surface instead of a stale local choice, and restores it on interruption', async() => {
    // risk: showing an unsubmitted choice as the user's recorded answer
    const { transcript } = fixture();
    await flushPromises();
    const card = transcript.getComponent(ToolQuestion);
    await card.get('[role=radio]').trigger('click');
    const queued: DecisionRecord = {
      ...question, attention: 'answered', answerDelivery: 'queued',
      answers: [{ question: 'Where?', selected: ['Production'] }],
    };
    publish(queued);
    await flushPromises();
    expect(card.findAll('[role=radio]').map(option => option.attributes('aria-checked'))).toEqual(['false', 'true']);
    publish({ ...queued, attention: 'active', answerDelivery: 'interrupted' });
    await flushPromises();
    expect(card.props('msg').status).toBe('pending');
    expect(card.findAll('[role=radio]').map(option => option.attributes('aria-checked'))).toEqual(['false', 'true']);
    expect(submissions()).toHaveLength(0);
  });

  it('shows a failed save, then accepts a retry without changing the draft', async() => {
    // risk: silently dropping an answer or trapping it after a transient IPC failure
    const { transcript } = fixture();
    await flushPromises();
    const card = transcript.getComponent(ToolQuestion);
    await card.get('[role=radio]').trigger('click');
    beforeResolve = async() => { throw new Error('Could not save'); };
    await card.get('.qc-submit').trigger('click');
    await flushPromises();
    expect(card.props('msg')).toMatchObject({ status: 'pending', resolutionError: 'Could not save' });
    expect(card.get('[role=radio]').attributes('aria-checked')).toBe('true');
    beforeResolve = async() => {};
    await card.get('.qc-submit').trigger('click');
    await flushPromises();
    expect(card.props('msg')).toMatchObject({ status: 'answered', answers: [{ question: 'Where?', selected: ['Staging'] }] });
    expect(submissions()).toHaveLength(2);
  });

  it('revalidates an older cached request on focus even when its change event was missed', async() => {
    // risk: a missed delivery transition turns a stale card back into an actionable request
    historyOnly.add(task.id);
    records = records.map(record => record.id === task.id
      ? { ...record, attention: 'answered', answerDelivery: 'queued', answers: [{ question: task.title, selected: ['Done'] }] }
      : record);
    const { transcript } = fixture();
    await flushPromises();
    const card = transcript.getComponent(ToolTask);
    expect(card.find('footer').exists()).toBe(false);

    // Recover an interrupted delivery without notifying this renderer.
    records = records.map(record => record.id === task.id ? { ...record, attention: 'active', answerDelivery: 'interrupted' } : record);
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(card.get('.tk-pri').attributes('disabled')).toBeUndefined();

    // A second missed event closes this now-actionable cached request.
    records = records.map(record => record.id === task.id ? { ...record, attention: 'answered', answerDelivery: 'delivered' } : record);
    window.dispatchEvent(new Event('focus'));
    await flushPromises();
    expect(card.find('footer').exists()).toBe(false);
    expect(ipc.invoke.mock.calls.filter(([channel]) => channel === 'decisions:transcript')).toHaveLength(3);
    expect(submissions()).toHaveLength(0);
  });

  it('honors a dismissal from Decide inline without sending anything, including on reopen', async() => {
    // risk: reviving a dismissed request from stale transcript data
    const { wrapper, transcript } = fixture();
    await flushPromises();
    publish({ ...records.find(record => record.id === task.id)!, attention: 'dismissed' });
    await flushPromises();
    expect(transcript.getComponent(ToolTask).find('footer').exists()).toBe(false);
    wrapper.unmount();
    mounted.delete(wrapper);
    const reloaded = fixture();
    await flushPromises();
    expect(reloaded.transcript.getComponent(ToolTask).find('footer').exists()).toBe(false);
    expect(submissions()).toHaveLength(0);
  });

  it.each([
    ['a visible agent tab', { agentTabThreadId: 'tab-thread' }],
    ['a chat opened with a chosen agent', { initialAgentId: 'delivery-lead' }],
  ] as const)('answers questions and tasks inline in %s, through the request\'s own conversation', async(_name, tab) => {
    // risk: data accuracy — a request placed in an agent tab must be answerable there and settle its own Decide row, not the tab agent's chat.
    const { transcript, controller } = fixture(tab);
    await flushPromises();
    const choice = transcript.getComponent(ToolQuestion);
    await choice.get('[role=radio]').trigger('click');
    await choice.get('.qc-submit').trigger('click');
    await transcript.getComponent(ToolTask).get('.tk-pri').trigger('click');
    await flushPromises();
    expect(submissions()).toEqual([
      ['decisions:resolve', { id: question.id, conversationId: owner, action: 'answered', answers: [{ question: 'Where?', selected: ['Staging'] }] }],
      ['decisions:resolve', { id: task.id, conversationId: owner, action: 'answered', answers: [{ question: task.title, selected: ['Done'] }] }],
    ]);
    expect(controller.answerQuestion).not.toHaveBeenCalled();
    expect(controller.send).not.toHaveBeenCalled();
  });

  it('submits a typed answer note from the inline card control', async() => {
    // risk: inline typed feedback is lost or sent under a shape the decision service rejects.
    const { transcript } = fixture();
    await flushPromises();
    const note = 'I checked the preview and it looks good.';
    const choice = transcript.getComponent(ToolQuestion);
    await choice.get('input[aria-label="Your own answer to: Where?"]').setValue(note);
    await choice.get('.qc-submit').trigger('click');
    await flushPromises();

    expect(submissions()).toEqual([
      ['decisions:resolve', { id: question.id, conversationId: owner, action: 'answered', answers: [{ question: 'Where?', selected: [note] }] }],
    ]);
    expect(choice.props('msg')).toMatchObject({ status: 'answered' });
  });

  it('keeps a legacy card without a saved request, and a support session\'s questions, on their existing routes', async() => {
    // risk: routing a reply to the wrong conversation — only a saved request may settle through Decide.
    const primary = fixture({}, true);
    await flushPromises();
    const legacy = primary.transcript.findAllComponents(ToolQuestion).at(-1)!;
    await legacy.get('[role=radio]').trigger('click');
    await legacy.get('.qc-submit').trigger('click');
    expect(primary.controller.answerQuestion).toHaveBeenCalledWith('legacy', [{ question: 'Where?', selected: ['Staging'] }]);
    const support = fixture({ supportSessionId: 'support-1' });
    await flushPromises();
    expect(support.transcript.findComponent(ToolQuestion).exists()).toBe(false);
    expect(support.transcript.findComponent(ToolTask).exists()).toBe(false);
    expect(submissions()).toHaveLength(0);
  });

  it.each([['Brief', 'fatal'], ['Standard', 'info'], ['Detailed', 'debug']] as const)('keeps every open request card in %s', async(_view, level: ReportingLevel) => {
    // risk: data accuracy — a request waiting on the human must not be filtered out of any reporting view.
    records = records.map(record => ({ ...record, status: 'pending', expiresAt: Date.now() + 60_000 }));
    const { messages } = fixture();
    await flushPromises();
    const entries = new TranscriptReporting().standardEntries(messages, level, undefined, records);
    expect(entries.flatMap(entry => entry.kind === 'card' ? [entry.message.id] : [])).toEqual(messages.map(message => message.id));
  });
});
