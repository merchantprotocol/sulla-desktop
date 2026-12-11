// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
// A long chat whose browser cache holds only the recent tail reopens with its complete history:
// the real ChatPage, ThreadRegistry, LocalStoragePersister and ChatController run; only IPC is faked.
import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

const f = vi.hoisted(() => ({
  pending: new Map<string, Array<{ resolve: (value: unknown) => void; reject: (error: unknown) => void }>>(),
  hold: new Set<string>(),
  responses: new Map<string, unknown>(),
}));

vi.mock('electron', () => ({ webUtils: { getPathForFile: () => '' }, ipcRenderer: { invoke: vi.fn(), on: vi.fn(), removeListener: vi.fn(), send: vi.fn() } }));
vi.mock('../../../../pages/chat/components/sidedock/SideDock.vue', () => ({ default: { name: 'SideDock', render: () => null } }));
vi.mock('@pkg/main/cloud/byoUsageSync', () => ({ ByoUsageSync: { enqueue: vi.fn(), flush: vi.fn(), start: vi.fn(), stop: vi.fn() } }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: {
  invoke: vi.fn((channel: string) => {
    if (f.hold.has(channel)) return new Promise((resolve, reject) => { f.pending.set(channel, [...(f.pending.get(channel) ?? []), { resolve, reject }]) });
    return Promise.resolve(f.responses.has(channel) ? f.responses.get(channel) : undefined);
  }),
  on: vi.fn(), removeListener: vi.fn(), removeAllListeners: vi.fn(), send: vi.fn(), sendSync: vi.fn(),
} }));
// Transport boundary: the renderer message bus is inert here.
vi.mock('@pkg/agent/services/WebSocketClientService', () => {
  const inert: any = new Proxy({}, { get: (_target, key) => key === 'then' ? undefined : () => () => undefined });
  return { getWebSocketClientService: () => inert };
});
// Canvas.vue is template-only, which the agent test SFC compiler cannot load; it only lays out slots.
vi.mock('@pkg/pages/chat/components/chrome/Canvas.vue', () => ({ default: { name: 'Canvas', template: '<div><slot /></div>' } }));

import ChatPage from '@pkg/pages/chat/ChatPage.vue';
import { ChatController } from '@pkg/pages/chat/controller/ChatController';
import { ChatControllerKey } from '@pkg/pages/chat/controller/useChatController';
import { LocalStoragePersister } from '@pkg/pages/chat/services/LocalStoragePersister';
import WorkerChart from '@pkg/pages/chat/components/workerChart/WorkerChart.vue';
import { asMessageId, type ThreadId } from '@pkg/pages/chat/types/chat';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import EmptyState from '@pkg/pages/chat/components/empty/EmptyState.vue';
import type { AgentStateRow, AgentStateSnapshot } from '@pkg/shared/agentState/AgentStateSnapshot';

import type { ThreadState } from '@pkg/pages/chat/models/Thread';

const TAB = 'tab_mwfmz5sq_jmlj8c';

/** The canonical thread the database holds: `count` ordered messages with stable ids. */
function canonicalThread(count: number, textSize = 8): ThreadState {
  const controller = new ChatController();
  controller.renameThread('T&B Staging Test');
  const state = controller.serialize();
  controller.dispose();
  state.thread.messages = Array.from({ length: count }, (_, index) => ({
    id: asMessageId(`m${ index }`), kind: 'user', createdAt: 1_794_000_000_000 + index, text: `message ${ index } ${ 'x'.repeat(textSize) }`,
  }));
  return state;
}

/** What an earlier build left in localStorage: only the recent tail, with no marker. */
function legacyTailCache(full: ThreadState, tail = 60): void {
  const cached = { ...full, thread: { ...full.thread, messages: full.thread.messages.slice(-tail) } };
  localStorage.setItem(`chat:thread:${ full.thread.id }`, JSON.stringify(cached));
  localStorage.setItem('chat:index', JSON.stringify([full.thread.id]));
  localStorage.setItem(`chat:tab:${ TAB }`, full.thread.id);
}

function release(channel: string, value: unknown): void {
  f.hold.delete(channel);
  for (const waiter of f.pending.get(channel) ?? []) waiter.resolve(value);
  f.pending.delete(channel);
}

function mountChatPage(snapshot: AgentStateSnapshot = { version: 1, generatedAt: '', rows: [] }, renderChatSlot = false): VueWrapper {
  const wrapper = shallowMount(ChatPage, {
    props:  { tabId: TAB },
    global: {
      provide: { [AGENT_STATE_CLIENT_KEY as symbol]: { snapshot: ref(snapshot) } },
      stubs: {
        ChatActionToast: false,
        ...(renderChatSlot ? { ChatArtifactPane: { template: '<div><slot name="chat" /></div>' } } : {}),
      },
    },
  }) as VueWrapper;
  mounted.push(wrapper);
  return wrapper;
}

function mountChat(snapshot?: AgentStateSnapshot) {
  const wrapper = mountChatPage(snapshot);
  const provides = (wrapper.vm as unknown as { $: { provides: Record<symbol, unknown> } }).$.provides;
  return () => provides[ChatControllerKey as symbol] as ChatController;
}

function activeElsewhere(): AgentStateRow {
  return {
    key: 'outside:0', jobId: 'outside', taskIndex: 0, parentJobId: null, parentTaskIndex: null,
    rootThreadId: 'outside-chat', threadId: null, depth: 0, agentId: 'codex-sol-worker', label: 'Outside worker',
    visibility: 'hidden', state: 'working', stateReason: null, killedByHuman: false, waitingOnChildren: 0,
    startedAt: '2026-12-10T00:00:00.000Z', endedAt: null, lastActivityAt: '2026-12-10T00:00:01.000Z',
    actionCount: 0, lastCheckinAt: null, lastCheckinSummary: null, canMessage: true, canStop: true, canOpen: true,
  };
}

const loads = () => vi.mocked(ipcRenderer.invoke).mock.calls.filter(([channel]) => channel === 'chat-messages:load').length;
const ids = (controller: ChatController) => controller.messages.value.map(message => String(message.id));

const mounted: VueWrapper[] = [];
beforeEach(() => {
  localStorage.clear(); f.pending.clear(); f.hold.clear(); f.responses.clear();
  vi.mocked(ipcRenderer.invoke).mockClear();
  f.responses.set('agent-definitions:list', []);
  f.responses.set('model-provider:get-providers', []);
  f.responses.set('conversation-history:get-recent', []);
});
afterEach(() => { mounted.splice(0).forEach(wrapper => wrapper.unmount()); vi.useRealTimers() });

describe('reopening a long chat from a tail-only browser cache', () => {
  it('restores all 981 canonical messages behind a legacy 60-message cache', async() => {
    const full = canonicalThread(981);
    legacyTailCache(full);
    f.responses.set('chat-messages:load', { success: true, data: full });
    const controller = mountChat();
    await flushPromises();
    expect(new Set(ids(controller())).size).toBe(981);
    expect(ids(controller())).toEqual(full.thread.messages.map(message => String(message.id)));
    expect(controller().thread.value.title).toBe('T&B Staging Test');
  });

  it('restores the full history behind a newly capped (marked) cache copy', async() => {
    const full = canonicalThread(981, 1_600);
    new LocalStoragePersister().save(full);
    localStorage.setItem(`chat:tab:${ TAB }`, full.thread.id);
    expect((JSON.parse(localStorage.getItem(`chat:thread:${ full.thread.id }`)!) as ThreadState).thread.messages.length).toBe(60);
    f.responses.set('chat-messages:load', { success: true, data: full });
    const controller = mountChat();
    await flushPromises();
    expect(ids(controller())).toEqual(full.thread.messages.map(message => String(message.id)));
    // The browser cache stays a capped tail; the database keeps the full thread.
    expect((JSON.parse(localStorage.getItem(`chat:thread:${ full.thread.id }`)!) as ThreadState).thread.messages.length).toBe(60);
  });

  it('keeps edits, a new human message and live chat state made while the database read was pending', async() => {
    const full = canonicalThread(981);
    legacyTailCache(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    const chat = controller();
    chat.updateMessage(asMessageId('m975'), { text: 'edited locally' } as any);
    chat.appendMessage({ id: asMessageId('human-new'), kind: 'user', createdAt: Date.now(), text: 'sent while loading' });
    chat.transitionRun({ type: 'send', messageId: asMessageId('human-new') });
    chat.send('queued behind the run');
    chat.stageAttachment({ id: 'att-1', name: 'notes.md', size: '1 KB', kind: 'file' } as any);
    chat.selectForChat({ id: 'grok-4.7', name: 'Grok 4.7', tier: 'hosted', ctx: '' }, 'grok', null);
    const live = JSON.stringify({ runState: chat.runState.value, queue: chat.queue.value, staged: chat.staged.value, model: chat.model.value, title: chat.thread.value.title, providerId: chat.thread.value.providerId });

    release('chat-messages:load', { success: true, data: full });
    await flushPromises();
    const restored = ids(chat);
    expect(restored).toEqual([...full.thread.messages.map(message => String(message.id)), 'human-new']);
    expect(new Set(restored).size).toBe(982);
    expect((chat.messages.value.find(message => message.id === 'm975') as any).text).toBe('edited locally');
    expect(JSON.stringify({ runState: chat.runState.value, queue: chat.queue.value, staged: chat.staged.value, model: chat.model.value, title: chat.thread.value.title, providerId: chat.thread.value.providerId })).toBe(live);
  });

  it('keeps the cached 60 messages and the tab pointer when the database read keeps failing', async() => {
    const full = canonicalThread(981);
    legacyTailCache(full);
    f.responses.set('chat-messages:load', { success: false, error: 'database unavailable' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    const controller = mountChat();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(ids(controller())).toEqual(full.thread.messages.slice(-60).map(message => String(message.id)));
    expect(localStorage.getItem(`chat:tab:${ TAB }`)).toBe(full.thread.id);
    expect(loads()).toBe(5);
  });

  // Story: Jonathon reopens a cached chat and receives DB rows written while it was closed, without duplicates and in order
  // Asked: 2026-12-09 · Source: ACCEPTANCE-chat-history-gap.md S7
  // Catches: a localStorage cache hit hiding durable heartbeat/reply rows appended while the tab was closed
  it('merges durable rows written while a small cached chat was closed', async() => {
    const full = canonicalThread(3);
    new LocalStoragePersister().save(full);
    localStorage.setItem(`chat:tab:${ TAB }`, full.thread.id as ThreadId);
    const durable = canonicalThread(5);
    f.responses.set('chat-messages:load', { success: true, data: durable });
    const controller = mountChat();
    await flushPromises();
    expect(ids(controller())).toEqual(['m0', 'm1', 'm2', 'm3', 'm4']);
    expect(new Set(ids(controller())).size).toBe(5);
    expect(loads()).toBe(1);
  });
});

describe('write provenance of a tail-only browser-cache view', () => {
  const saves = () => vi.mocked(ipcRenderer.invoke).mock.calls.filter(([channel]) => channel === 'chat-messages:save').map(([, , state]) => state as any);

  it('marks every save made while the full read is pending as partial, then saves complete after the merge', async() => {
    const full = canonicalThread(981);
    legacyTailCache(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    controller().selectForChat({ id: 'grok-4.7', name: 'Grok 4.7', tier: 'hosted', ctx: '' }, 'grok', null);
    expect(saves().at(-1)).toMatchObject({ partialHistory: true });
    expect(saves().at(-1).thread.messages).toHaveLength(60);

    release('chat-messages:load', { success: true, data: full });
    await flushPromises();
    expect(controller().serialize()).not.toHaveProperty('partialHistory');
    controller().renameThread('Renamed after merge');
    expect(saves().at(-1)).not.toHaveProperty('partialHistory');
    expect(saves().at(-1).thread.messages).toHaveLength(981);
  });

  it('clears partial provenance after a complete read even when it adds no messages', async() => {
    const full = canonicalThread(60);
    legacyTailCache(full);
    f.responses.set('chat-messages:load', { success: true, data: full });
    const controller = mountChat();
    await flushPromises();
    expect(ids(controller())).toHaveLength(60);
    expect(controller().serialize()).not.toHaveProperty('partialHistory');
  });

  it('keeps the partial marker in the browser cache through failed reads, even after an edit leaves 59 messages', async() => {
    const full = canonicalThread(981);
    legacyTailCache(full);
    f.responses.set('chat-messages:load', { success: false, error: 'database unavailable' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    const controller = mountChat();
    await vi.advanceTimersByTimeAsync(60_000);
    controller().removeMessage(asMessageId('m975'));
    controller().persistThread();
    const cached = JSON.parse(localStorage.getItem(`chat:thread:${ full.thread.id }`)!) as ThreadState;
    expect(cached.thread.messages).toHaveLength(59);
    expect(new LocalStoragePersister().isTailOnlyCache(cached)).toBe(true);
    expect(saves().at(-1)).toMatchObject({ partialHistory: true });
  });

  it('keeps an ordinary fresh chat complete', async() => {
    const controller = mountChat();
    await flushPromises();
    controller().renameThread('Fresh');
    expect(saves().at(-1)).not.toHaveProperty('partialHistory');
  });
});

describe('ChatPage empty state with cross-chat agent activity', () => {
  it('keeps EmptyState mounted while the all-active chart is available', async() => {
    const page = mountChatPage({ version: 1, generatedAt: new Date().toISOString(), rows: [activeElsewhere()] }, true);
    await flushPromises();

    expect(page.findComponent(EmptyState).exists()).toBe(true);
    expect(page.findComponent({ name: 'WorkerChart' }).exists()).toBe(true);
    expect(page.findComponent({ name: 'Transcript' }).exists()).toBe(false);
  });
});

describe('ChatPage worker-chart navigation', () => {
  it('opens a completed hidden-worker row with the opener before trying any fallback', async() => {
    const active = activeElsewhere();
    const completed = {
      ...active, key: 'shared-job:0', jobId: 'shared-job', taskIndex: 0, parentThreadId: 'parent-thread',
      threadId: 'completed-thread', label: 'Completed task', state: 'done' as const, canStop: false, canOpen: false,
      endedAt: '2026-12-10T00:00:02.000Z',
    };
    f.responses.set('agents:open-job-in-tab', true);
    const page = mountChatPage({ version: 1, generatedAt: new Date().toISOString(), rows: [active, completed] }, true);
    const listener = vi.fn();
    window.addEventListener('sulla:navigate-tab', listener);
    try {
      await flushPromises();
      const chart = page.findComponent(WorkerChart);
      expect(chart.exists()).toBe(true);
      chart.vm.$emit('open-agent', { agentId: 'shared-job:0' });
      await flushPromises();

      expect(ipcRenderer.invoke).toHaveBeenCalledWith('agents:open-job-in-tab', 'shared-job', 'parent-thread', 0);
      expect(listener).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener('sulla:navigate-tab', listener);
    }
  });

  it('opens a group header through its persona-tab backend-thread key without corrupting chat:tab', async() => {
    const backendThreadId = 'backend-graph-1';
    const tabId = 'backend-tab';
    localStorage.setItem(`chat_threadId_sulla-desktop_${ tabId }`, backendThreadId);
    const row = { ...activeElsewhere(), rootThreadId: backendThreadId };
    const page = mountChatPage({ version: 1, generatedAt: new Date().toISOString(), rows: [row] }, true);
    let openedTab: string | undefined;
    const listener = (event: Event): void => { openedTab = (event as CustomEvent<{ tabId: string }>).detail.tabId };
    window.addEventListener('sulla:navigate-tab', listener);
    try {
      await flushPromises();
      const chart = page.findComponent(WorkerChart);
      expect(chart.exists()).toBe(true);
      chart.vm.$emit('open-agent', { agentId: `chat:${ backendThreadId }` });
      await flushPromises();

      expect(openedTab).toBe(tabId);
      expect(localStorage.getItem(`chat:tab:${ tabId }`)).toBeNull();
    } finally {
      window.removeEventListener('sulla:navigate-tab', listener);
    }
  });

  it('shows visible feedback when a completed-row opener and backend-tab lookup miss', async() => {
    const row = {
      ...activeElsewhere(), key: 'missing-job:0', jobId: 'missing-job', taskIndex: 0,
      parentThreadId: 'parent-thread', threadId: 'backend-thread-missing', state: 'done' as const,
      canStop: false, canOpen: false,
    };
    const noThread = { ...row, key: 'no-thread-job:0', jobId: 'no-thread-job', threadId: null };
    const live = activeElsewhere();
    f.responses.set('agents:open-job-in-tab', false);
    f.responses.set('chat-messages:load', null);
    const page = mountChatPage({ version: 1, generatedAt: new Date().toISOString(), rows: [live, row, noThread] }, true);
    await flushPromises();

    const chart = page.findComponent(WorkerChart);
    expect(page.find('[role="status"]').exists()).toBe(false);
    chart.vm.$emit('open-agent', { agentId: 'missing-job:0' });
    await flushPromises();

    expect(ipcRenderer.invoke).toHaveBeenCalledWith('agents:open-job-in-tab', 'missing-job', 'parent-thread', 0);
    expect(page.find('[role="status"]').exists()).toBe(true);

    chart.vm.$emit('open-agent', { agentId: 'no-thread-job:0' });
    await flushPromises();
    expect(page.find('[role="status"]').exists()).toBe(true);

    chart.vm.$emit('open-agent', { agentId: 'chat:missing-root-thread' });
    await flushPromises();
    expect(page.find('[role="status"]').exists()).toBe(true);
  });
});
