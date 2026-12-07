/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
// @vitest-environment jsdom
import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { defineComponent, h, nextTick, ref } from 'vue';

import ForYouPanel from '@pkg/pages/chat/components/sidedock/ForYouPanel.vue';
import WaitingOnYou from '@pkg/pages/chat/components/sidedock/WaitingOnYou.vue';
import { ChatDecisions, type ChatDecisionStore } from '@pkg/pages/chat/composables/useChatDecisions';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { initSullaApprovalEvents } from '@pkg/main/sullaApprovalEvents';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

const f = vi.hoisted(() => ({ records: [] as any[], transcriptRecords: [] as any[], listeners: new Map<string, any>(), handlers: new Map<string, any>(), windows: [] as any[], invoke: vi.fn(), resolve: vi.fn(), sender: undefined as any, bridgeToMain: false }));
vi.mock('electron', () => {
  const BrowserWindow = { fromWebContents: (contents: any) => f.windows.find(window => window.webContents === contents) ?? null, getAllWindows: () => f.windows };
  class WebContentsView {
    webContents: any = { mainFrame: { url: '' }, loadURL: vi.fn(async(url: string) => { this.webContents.mainFrame.url = url; }), on: vi.fn(), isDestroyed: () => false, close: vi.fn(), send: vi.fn() };
    setBounds = vi.fn();
    setBackgroundColor = vi.fn();
  }
  const electron = { app: { isPackaged: true }, BrowserWindow, WebContentsView };
  return { ...electron, default: electron };
});
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: (...args: any[]) => f.invoke(...args), on: (name: string, fn: any) => f.listeners.set(name, fn), removeListener: (name: string) => f.listeners.delete(name) } }));
vi.mock('@pkg/window', () => ({ windowMapping: {} }));
vi.mock('@pkg/main/startup/AppStartupTelemetry', () => ({ AppStartupTelemetry: { startupId: 'test-startup' } }));
vi.mock('@pkg/main/ipcMain', () => ({ getIpcMainProxy: () => ({ handle: (name: string, handler: (...args: any[]) => any) => f.handlers.set(name, handler) }) }));
vi.mock('@pkg/agent/services/DecisionService', () => ({ decisionService: { subscribe: vi.fn(() => () => undefined), list: vi.fn(async() => f.records), resolve: (...args: any[]) => f.resolve(...args), listForConversation: vi.fn(async() => f.records), listTranscriptDecisions: vi.fn(async() => f.records), listTranscriptHistory: vi.fn(async() => f.records), dismiss: vi.fn(), policies: vi.fn(async() => []), find: vi.fn(), setPolicy: vi.fn() } }));
vi.mock('@pkg/agent/services/ApprovalService', () => ({ ApprovalService: { getInstance: () => ({ resolve: vi.fn(), resolveQuestion: vi.fn() }) } }));
vi.mock('@pkg/agent/services/DecisionExpirySweeper', () => ({ DecisionExpirySweeper: class { start() {} } }));
vi.mock('@pkg/agent/tools/toolRuntime', () => ({ toolRuntime: { start: vi.fn() } }));
vi.mock('@pkg/agent/tools', () => ({ toolRegistry: { getCategories: () => [], getToolNamesForCategory: () => [], getToolDescription: () => '' } }));
vi.mock('@pkg/utils/logging', () => ({ default: { background: { error: vi.fn(), warn: vi.fn() } } }));
vi.mock('@pkg/main/sullaFilesClient', () => ({ getSullaFilesClient: () => ({ json: vi.fn() }) }));
vi.mock('@pkg/main/sullaFilesWatcher', () => ({ getSullaFilesWatcher: () => ({ requestNativeFiles: vi.fn() }) }));
vi.mock('@pkg/main/FilesPublishBatch', () => ({ FilesPublishBatch: class { authorize() {} request() {} apply() {} } }));
vi.mock('@pkg/main/TeamsAgentDraftWriter', () => ({ TeamsAgentDraftWriter: class {} }));
vi.mock('@pkg/main/TeamsDraftWriteFlow', () => ({ TeamsDraftWriteFlow: class { write() {} } }));
vi.mock('@pkg/main/FilesPublishDecisionApplier', () => ({ FilesPublishDecisionApplier: class { start() {} } }));

const question = (id = 'q', extra: any = {}): any => ({
  id,
  conversationId: 'a',
  channel: 'channel',
  title: 'Choose an environment',
  kind: 'question',
  status: 'expired',
  attention: 'active',
  createdAt: 10,
  expiresAt: 1,
  questions: [{ header: 'Environment', question: 'Which environment?', options: [{ label: 'Staging' }, { label: 'Production' }] }],
  ...extra,
});
const mounted: any[] = [];

beforeEach(() => {
  f.records = [question()];
  f.transcriptRecords = [];
  f.listeners.clear();
  f.handlers.clear();
  f.windows.length = 0;
  f.sender = undefined;
  f.bridgeToMain = false;
  (InternalTabViewManager.getInstance() as any).tabs.clear();
  f.invoke.mockReset();
  f.invoke.mockImplementation(async(name: string, ...args: any[]) => {
    await Promise.resolve();
    if (name === 'decisions:conversation') return structuredClone(f.records.filter(record => record.conversationId === args[0] || record.relatedConversationIds?.includes(args[0])));
    if (name === 'decisions:transcript') return structuredClone(f.transcriptRecords.filter(record => args[1].includes(record.id)));
    if (name === 'decisions:resolve') {
      const response = args[0];
      if (f.bridgeToMain) return f.handlers.get('decisions:resolve')!({ sender: f.sender, senderFrame: f.sender.mainFrame }, response);
      f.records = f.records.map(record => record.id === response.id ? { ...record, attention: response.action, answers: response.answers, answerDelivery: 'queued' } : record);
      return { settled: true, late: true };
    }
    if (name === 'decisions:dismiss') {
      f.records = f.records.map(record => record.id === args[0] ? { ...record, attention: 'dismissed' } : record);
      return { settled: true };
    }
    return [];
  });
});
afterEach(() => { mounted.splice(0).forEach(wrapper => wrapper.unmount()); vi.useRealTimers(); });

async function fixture(initialMessages: any[] = [], options: { transcriptIds?: string[]; includeDescendantHistory?: boolean } = {}) {
  const owner = ref<string | undefined>('a');
  const visible = ref(true);
  const messages = ref(initialMessages);
  const transcriptIds = ref(options.transcriptIds ?? []);
  const includeDescendantHistory = ref(options.includeDescendantHistory ?? false);
  let store!: ChatDecisionStore;
  const controller = { thread: ref({ id: 'ui-a' }), messages, isRunning: ref(false) };
  const component = defineComponent({
    setup() {
      store = ChatDecisions.provide(owner, transcriptIds, includeDescendantHistory);
      return () => visible.value ? h(ForYouPanel) : h('div');
    },
  });
  const wrapper = mount(component, { global: { provide: { [ChatControllerKey as symbol]: controller, 'chat:activity-context': { backendThreadId: owner } } } });
  mounted.push(wrapper);
  await flushPromises();
  return { wrapper, store, owner, visible, messages };
}

describe('For You decision behavior', () => {
  it('submits a free-text answer through the real approval handler from an enrolled chat', async() => {
    // risk: a card can render and accept input but silently lose it at the main-process trust boundary.
    const owner = { id: 71, isDestroyed: () => false, once: vi.fn(), webContents: { send: vi.fn() }, contentView: { addChildView: vi.fn(), removeChildView: vi.fn() } };
    f.windows.push(owner);
    const manager = InternalTabViewManager.getInstance() as any;
    manager.activate(owner, 'for-you-chat', 'main', { x: 0, y: 0, width: 20, height: 20 }, { id: 'for-you-chat', mode: 'chat' });
    f.sender = manager.tabs.get('for-you-chat').view.webContents;
    initSullaApprovalEvents();
    f.resolve.mockImplementation(async(response: any, actor: any) => {
      f.records = f.records.map(record => record.id === response.id ? { ...record, attention: 'answered', answers: response.answers, answeredBy: actor, answerDelivery: 'queued' } : record);
      return { settled: true, late: true };
    });
    f.bridgeToMain = true;

    const record = question('ui-answer');
    f.records = [record];
    const view = await fixture();
    const card = view.wrapper.find('[data-decision-id="ui-answer"]');
    const note = 'I checked the staging output; it matches the request.';
    await card.get('input[aria-label="Your own answer to: Which environment?"]').setValue(note);
    await card.get('.qc-submit').trigger('click');
    await flushPromises();

    expect(f.resolve).toHaveBeenCalledWith(expect.objectContaining({ id: 'ui-answer', answers: [{ question: 'Which environment?', selected: [note] }] }), { kind: 'human' });
    expect(f.records[0]).toMatchObject({ attention: 'answered', answers: [{ question: 'Which environment?', selected: [note] }], answeredBy: { kind: 'human' } });
    // Answering moves the durable request out of the active card. Re-query the
    // rendered panel instead of asserting against the now-detached submit card.
    const answeredCard = view.wrapper.find('[data-decision-id="ui-answer"]');
    expect(answeredCard.exists()).toBe(true);
    expect(answeredCard.text()).toContain(note);
  });

  it('does not settle an older duplicate after the newer copy is answered', async() => {
    f.records = [question('old'), question('new', { createdAt: 20 })];
    const view = await fixture();
    const newer = view.store.decisions.value.find(record => record.id === 'new')!;
    const answers = [{ question: 'Which environment?', selected: ['Staging'] }];

    await view.store.resolve(newer, 'answered', answers);
    await flushPromises();

    expect(view.store.openCount.value).toBe(0);
    expect(view.store.decisions.value.find(record => record.id === 'new')).toMatchObject({ attention: 'answered', answers });
    expect(f.records.find(record => record.id === 'old')).toMatchObject({ attention: 'active' });
    expect(f.records.find(record => record.id === 'old').answers).toBeUndefined();
    expect(f.invoke.mock.calls.filter(call => call[0] === 'decisions:resolve')).toHaveLength(1);
  });

  it('preserves late-answer drafts across tab mounts and persists the confirmed answer', async() => {
    const view = await fixture();
    expect(view.store.openCount.value).toBe(0);
    const record = view.store.decisions.value[0];

    await view.wrapper.findAll('[role=radio]')[0].trigger('click');
    view.visible.value = false;
    await nextTick();
    view.visible.value = true;
    await nextTick();
    expect(view.store.draft(record).picks[0]).toEqual(['Staging']);

    await view.wrapper.find('.qc-submit').trigger('click');
    await flushPromises();
    expect(f.records[0]).toMatchObject({ attention: 'answered', answers: [{ question: 'Which environment?', selected: ['Staging'] }] });
    expect(view.store.decisions.value[0].answerDelivery).toBe('queued');
  });

  it('submits a linked-agent card using the same copy the panel judged answerable', async() => {
    const linked = question('linked-old', { conversationId: 'agent-thread', relatedConversationIds: ['a'], createdAt: 10 });
    const newerSaved = question('linked-new', {
      conversationId: 'agent-thread', relatedConversationIds: ['a'], createdAt: 20,
      status: 'answered', attention: 'answered',
      answers: [{ question: 'Which environment?', selected: ['Production'] }],
    });
    f.records = [linked];
    // Transcript reconciliation can find this saved duplicate even though it is
    // absent from the panel's conversation page; both records describe the same
    // linked agent request, but only the older one is currently displayed.
    f.transcriptRecords = [newerSaved];
    const view = await fixture([], { transcriptIds: ['linked-new'] });
    const card = view.wrapper.find('[data-decision-id="linked-old"]');

    expect(card.exists()).toBe(true);
    expect(card.text()).toContain('Linked agent');
    expect(card.text()).not.toContain('newer request');
    await card.find('[role=radio]').trigger('click');
    await card.find('.qc-submit').trigger('click');
    await flushPromises();

    expect(f.invoke.mock.calls.filter(call => call[0] === 'decisions:resolve')).toHaveLength(1);
    expect(view.wrapper.get('.fy-past [data-decision-id="linked-old"]').text()).toContain('Answer queued');
    expect(view.store.actionError('linked-old')).toBeUndefined();
    expect(view.store.draft(linked).picks[0]).toEqual(['Staging']);
  });

  it('retains the draft and actionable request after persistence rejects an answer or dismissal', async() => {
    const view = await fixture();
    const record = view.store.decisions.value[0];
    await view.wrapper.find('[role=radio]').trigger('click');
    f.invoke.mockImplementation(async(name: string) => {
      await Promise.resolve();
      if (name === 'decisions:resolve') return { settled: false, reason: 'Unavailable' };
      if (name === 'decisions:dismiss') return { settled: false };
      return f.records;
    });

    await view.wrapper.find('.qc-submit').trigger('click');
    await flushPromises();
    expect(view.wrapper.get('[data-decision-id="q"] [role=alert]').text()).toContain('Unavailable');
    expect(view.store.draft(record).picks[0]).toEqual(['Staging']);
    expect(view.store.decisions.value[0].attention).toBe('active');

    await view.wrapper.get('.fy-dismiss').trigger('click');
    await flushPromises();
    expect(view.wrapper.get('[data-decision-id="q"] [role=alert]').text()).toMatch(/before dismissing/i);
    expect(f.invoke).toHaveBeenCalledWith('decisions:dismiss', 'q', 'a');
    expect(view.store.decisions.value[0].attention).toBe('active');
  });

  it.each([
    ['Submit answer', '.qc-submit'],
    ['Dismiss', '.fy-dismiss'],
    ['Done', '.tk-pri'],
  ])('shows a refusal on the card when it closes just before %s', async(_action, button) => {
    const task = button === '.tk-pri';
    const record = question('closing', task ? { questions: [{ question: 'Finish signing in', task: true, options: [{ label: 'Done' }] }] } : {});
    f.records = [record];
    const view = await fixture();
    const card = view.wrapper.get('[data-decision-id="closing"]');
    if (!task) await card.get('[role=radio]').trigger('click');

    // The event changes store state synchronously, before Vue replaces the old button.
    f.listeners.get('decisions:changed')({}, { ...record, attention: 'dismissed' });
    await card.get(button).trigger('click');
    await flushPromises();

    expect(f.invoke.mock.calls.some(([name]) => ['decisions:resolve', 'decisions:dismiss'].includes(name))).toBe(false);
    expect(view.wrapper.get('.fy-past').element.hasAttribute('open')).toBe(true);
    expect(view.wrapper.get('[data-decision-id="closing"] [role=alert]').text()).toMatch(/no longer available/i);
    if (!task) expect(view.store.draft(record).picks[0]).toEqual(['Staging']);
  });

  it('locks out a second submit without interrupting the first save', async() => {
    const view = await fixture();
    await view.wrapper.get('[role=radio]').trigger('click');
    const submit = view.wrapper.get('.qc-submit');
    let finish!: (result: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));

    const clicks = [submit.trigger('click'), submit.trigger('click')];
    // A competing action can also reach the store from another surface.
    await expect(view.store.dismiss(view.store.decisions.value[0])).rejects.toThrow(/already being saved/i);
    await Promise.all(clicks);
    expect(view.store.busy('q')).toBe(true);
    expect(f.invoke.mock.calls.filter(([name]) => name === 'decisions:resolve')).toHaveLength(1);

    f.records = [question('q', { attention: 'answered', answerDelivery: 'queued' })];
    finish({ settled: true, late: true });
    await flushPromises();
    expect(view.wrapper.get('.fy-past [data-decision-id="q"]').text()).toContain('Answer queued');
    expect(view.store.actionError('q')).toBeUndefined();
  });

  it('shows a refresh refusal if a transcript request is revalidating at click time', async() => {
    const record = question();
    f.records = [];
    f.transcriptRecords = [record];
    const view = await fixture([], { transcriptIds: [record.id] });
    f.listeners.get('decisions:changed')({}, record);
    await nextTick();
    await view.wrapper.get('[role=radio]').trigger('click');

    const refresh = view.store.refresh();
    await view.wrapper.get('.qc-submit').trigger('click');
    await refresh;
    expect(view.wrapper.get('[data-decision-id="q"] [role=alert]').text()).toMatch(/refresh/i);
    expect(view.store.draft(record).picks[0]).toEqual(['Staging']);
    expect(f.invoke.mock.calls.some(([name]) => name === 'decisions:resolve')).toBe(false);
  });

  it.each([true, false])('isolates a previous chat’s save (settled: %s) and preserves its draft', async(settled) => {
    const view = await fixture();
    const record = view.store.decisions.value[0];
    await view.wrapper.get('[role=radio]').trigger('click');
    let finish!: (value: unknown) => void;
    f.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
    await view.wrapper.get('.qc-submit').trigger('click');
    view.owner.value = 'b';
    await flushPromises();
    finish({ settled, late: true, reason: 'Save failed in chat A' });
    await flushPromises();

    expect(view.store.decisions.value).toEqual([]);
    expect(view.store.actionError(record.id)).toBeUndefined();
    expect(view.wrapper.find('[role=alert]').exists()).toBe(false);
    view.owner.value = 'a';
    await flushPromises();
    expect(view.store.draft(record).picks[0]).toEqual(['Staging']);
  });

  it('opens the requested historical record without changing its durable state', async() => {
    f.records = [question('past', { status: 'answered', attention: 'answered', answers: [{ question: 'Which environment?', selected: ['Staging'] }] })];
    const view = await fixture();

    view.store.show('past');
    await flushPromises();
    expect(view.store.open.value).toBe(true);
    expect(view.store.selectedId.value).toBe('past');
    expect(view.store.decisions.value[0].attention).toBe('answered');
  });

  it('restores the saved selection after interrupted delivery without resubmitting', async() => {
    f.records = [question('interrupted', { answerDelivery: 'interrupted', answers: [{ question: 'Which environment?', selected: ['Staging'] }] })];
    const view = await fixture();
    const record = view.store.decisions.value[0];

    expect(view.store.draft(record).picks[0]).toEqual(['Staging']);
    expect(f.invoke.mock.calls.some(call => call[0] === 'decisions:resolve')).toBe(false);
  });

  it('routes task Done through the shared durable decision service', async() => {
    const answers = [{ question: 'Finish signing in', selected: ['Done'] }];
    f.records = [question('task', { questions: [{ question: 'Finish signing in', task: true, command: 'example --sign-in', options: [{ label: 'Done' }] }] })];
    const view = await fixture();

    await view.wrapper.find('.tk-pri').trigger('click');
    await flushPromises();
    expect(f.invoke).toHaveBeenCalledWith('decisions:resolve', expect.objectContaining({ id: 'task', answers }));
    expect(f.records[0]).toMatchObject({ attention: 'answered', answers });
  });

  it('keeps an agent-held task out of human answer actions', async() => {
    f.records = [question('held-task', { status: 'pending', expiresAt: Date.now() + 60_000, route: { authority: 'any', holderIndex: 0, chain: [
      { threadId: 'agent-thread', channel: 'channel', agentId: 'worker', kind: 'agent' },
      { threadId: 'a', channel: 'sulla-desktop', agentId: 'human', kind: 'human' },
    ] } })];
    const view = await fixture();
    const record = view.store.decisions.value[0];

    expect(view.store.openCount.value).toBe(0);
    await expect(view.store.resolve(record, 'answered', [{ question: 'Which environment?', selected: ['Staging'] }]))
      .rejects.toThrow(/no longer available|already being saved/i);
    expect(f.invoke.mock.calls.some(call => call[0] === 'decisions:resolve')).toBe(false);
  });

  it('keeps durable decisions out of Waiting on you and makes transcript-only entries jump-only', async() => {
    const durableMessage = { id: 'task-card', kind: 'tool_question', questionId: 'task', status: 'pending', createdAt: 10, questions: [{ question: 'Finish signing in', task: true, command: 'example --sign-in', options: [{ label: 'Done' }] }] };
    const transcriptOnly = { id: 'orphan-card', kind: 'tool_question', questionId: 'transcript-only', status: 'pending', createdAt: 20, questions: [{ question: 'A transcript-only question', options: [{ label: 'Yes' }] }] };
    f.records = [question('task', { questions: durableMessage.questions })];
    const view = await fixture([durableMessage, transcriptOnly]);
    const jumped = vi.fn();
    window.addEventListener('chat:jump-to-message', jumped);

    try {
      const waiting = view.wrapper.findComponent(WaitingOnYou);
      expect(waiting.text()).toContain('A transcript-only question');
      expect(waiting.text()).not.toContain('Finish signing in');
      expect(waiting.findAll('button')).toHaveLength(1);
      await waiting.find('button').trigger('click');
      expect(jumped).toHaveBeenCalledWith(expect.objectContaining({ detail: { messageId: 'orphan-card' } }));
      expect(f.invoke.mock.calls.some(call => call[0] === 'decisions:resolve')).toBe(false);
    } finally {
      window.removeEventListener('chat:jump-to-message', jumped);
    }
  });

  it('resolves a caller-owned approval when the fallback store has no loaded record', async() => {
    const record = question('decide-owned-approval', {
      conversationId: 'decide-thread',
      kind: 'approval',
      status: 'pending',
      expiresAt: Date.now() + 60_000,
      questions: undefined,
    });
    let store!: ChatDecisionStore;
    const component = defineComponent({
      setup() {
        store = ChatDecisions.useChatDecisions();
        return () => h('div');
      },
    });
    const wrapper = mount(component);
    mounted.push(wrapper);
    await flushPromises();

    expect(store.decisions.value).toEqual([]);
    await store.resolve(record, 'approved');

    expect(f.invoke.mock.calls.filter(([name]) => name === 'decisions:resolve')).toHaveLength(1);
  });
});
