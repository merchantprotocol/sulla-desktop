// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
// A restored tab whose browser-cache copy was evicted keeps its OWN chat thread id: the real ChatPage,
// ThreadRegistry, LocalStoragePersister and ChatController run; only IPC is faked.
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
import { ChatRunStateReconciler } from '@pkg/pages/chat/services/ChatRunStateReconciler';
import { asMessageId } from '@pkg/pages/chat/types/chat';
import { ipcRenderer } from '@pkg/utils/ipcRenderer';
import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';

import type { ThreadState } from '@pkg/pages/chat/models/Thread';

const TAB = 'tab_mwlpmydk_v5ma9p';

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

function release(channel: string, value: unknown): void {
  f.hold.delete(channel);
  for (const waiter of f.pending.get(channel) ?? []) waiter.resolve(value);
  f.pending.delete(channel);
}

function mountChat() {
  const wrapper = shallowMount(ChatPage, {
    props:  { tabId: TAB },
    global: { provide: { [AGENT_STATE_CLIENT_KEY as symbol]: { snapshot: ref({ version: 1, generatedAt: '', rows: [] }) } } },
  }) as VueWrapper;
  mounted.push(wrapper);
  const provides = (wrapper.vm as unknown as { $: { provides: Record<symbol, unknown> } }).$.provides;
  return () => provides[ChatControllerKey as symbol] as ChatController;
}

const saves = () => vi.mocked(ipcRenderer.invoke).mock.calls.filter(([channel]) => channel === 'chat-messages:save').map(([, id, payload]) => ({
  id: String(id),
  delta: payload as { state: ThreadState; messages: ThreadState['thread']['messages']; removedMessageIds: string[] },
}));
const settleSave = () => new Promise(resolve => setTimeout(resolve, 60));
const loads = () => vi.mocked(ipcRenderer.invoke).mock.calls.filter(([channel]) => channel === 'chat-messages:load').length;
const ids = (controller: ChatController) => controller.messages.value.map(message => String(message.id));

const mounted: VueWrapper[] = [];
beforeEach(() => {
  localStorage.clear(); f.pending.clear(); f.hold.clear(); f.responses.clear();
  vi.mocked(ipcRenderer.invoke).mockClear();
  f.responses.set('agent-definitions:list', []);
  f.responses.set('model-provider:get-providers', []);
  f.responses.set('conversation-history:get-recent', []);
  f.responses.set('chat-messages:save', { success: true });
});
afterEach(() => { mounted.splice(0).forEach(wrapper => wrapper.unmount()); vi.restoreAllMocks(); vi.useRealTimers() });

/** A tab whose cached blob the cache GC evicted: only its chat:tab pointer survives. */
function evictedTab(full: ThreadState): void {
  localStorage.setItem(`chat:tab:${ TAB }`, full.thread.id);
}

/** What backend sync does while the DB read is in flight: append a message and save. */
function liveArrival(chat: ChatController, id: string): void {
  chat.appendMessage({ id: asMessageId(id), kind: 'sulla', createdAt: 1_794_000_000_500, text: `live ${ id }` } as any);
  chat.persistThread();
}

describe('a restored tab whose browser-cache copy was evicted', () => {
  // risk: data integrity — a second thread id re-saved the tab's recent history as duplicate rows.
  it('mounts under the tab\'s own thread id and never saves under another id', async() => {
    const full = canonicalThread(5);
    evictedTab(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    expect(String(controller().thread.value.id)).toBe(full.thread.id);
    liveArrival(controller(), 'm3');
    liveArrival(controller(), 'live-new');

    release('chat-messages:load', { success: true, data: full });
    await flushPromises();
    await settleSave();
    expect(new Set(saves().map(save => save.id))).toEqual(new Set([full.thread.id]));
    expect(localStorage.getItem(`chat:tab:${ TAB }`)).toBe(full.thread.id);
  });

  // risk: data loss — placeholder state saved before the read finished overwrote the stored thread (title, model).
  it('saves nothing while the database read is pending, then saves the merged thread once', async() => {
    const full = canonicalThread(5);
    evictedTab(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    liveArrival(controller(), 'm3');
    liveArrival(controller(), 'live-new');
    expect(saves()).toHaveLength(0);

    release('chat-messages:load', { success: true, data: full });
    await flushPromises();
    await settleSave();
    expect(ids(controller())).toEqual(['m0', 'm1', 'm2', 'm3', 'm4', 'live-new']);
    expect(controller().thread.value.title).toBe('T&B Staging Test');
    const last = saves().at(-1)!;
    expect(last.delta.state.thread.title).toBe('T&B Staging Test');
    expect(last.delta.messages.map(message => String(message.id))).toEqual(['m3', 'live-new']);
  });

  // risk: data integrity — a thread missing from the DB too still keeps the tab's id instead of minting one.
  it('keeps the id and the pointer when the database has no copy either', async() => {
    const full = canonicalThread(0);
    evictedTab(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    liveArrival(controller(), 'live-new');
    release('chat-messages:load', { success: true, data: null });
    await flushPromises();
    await settleSave();
    expect(String(controller().thread.value.id)).toBe(full.thread.id);
    expect(localStorage.getItem(`chat:tab:${ TAB }`)).toBe(full.thread.id);
    expect(saves().length).toBeGreaterThan(0);
    expect(new Set(saves().map(save => save.id))).toEqual(new Set([full.thread.id]));
  });

  // risk: data loss — live messages from a tab whose DB read keeps failing are still saved, under the tab's id.
  it('saves live messages under the tab\'s id after the database read gives up', async() => {
    const full = canonicalThread(5);
    evictedTab(full);
    f.responses.set('chat-messages:load', { success: false, error: 'database unavailable' });
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.useFakeTimers();
    const controller = mountChat();
    liveArrival(controller(), 'live-new');
    expect(saves()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(loads()).toBe(5);
    expect(saves().length).toBeGreaterThan(0);
    expect(new Set(saves().map(save => save.id))).toEqual(new Set([full.thread.id]));
    expect(localStorage.getItem(`chat:tab:${ TAB }`)).toBe(full.thread.id);
  });

  // risk: data integrity — a /new during the read must not be overwritten by the restored thread.
  it('leaves a new chat started during the read alone', async() => {
    const full = canonicalThread(5);
    evictedTab(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    controller().newChat();
    const newId = String(controller().thread.value.id);
    expect(newId).not.toBe(full.thread.id);
    release('chat-messages:load', { success: true, data: full });
    await flushPromises();
    expect(String(controller().thread.value.id)).toBe(newId);
    expect(ids(controller())).toEqual([]);
  });
});

describe('foreground run-state reconciliation', () => {
  it('checks on focus and visible state only for a local active run', async() => {
    const checkNow = vi.spyOn(ChatRunStateReconciler.prototype, 'checkNow').mockResolvedValue(undefined);
    const getController = mountChat();
    await flushPromises();
    const controller = getController();
    expect(checkNow).toHaveBeenCalledTimes(1); // initial mount check

    controller.transitionRun({ type: 'send', messageId: asMessageId('focus-run') });
    window.dispatchEvent(new Event('focus'));
    expect(checkNow).toHaveBeenCalledTimes(2);
    const visibilityDescriptor = Object.getOwnPropertyDescriptor(document, 'visibilityState');
    Object.defineProperty(document, 'visibilityState', { configurable: true, value: 'visible' });
    document.dispatchEvent(new Event('visibilitychange'));
    expect(checkNow).toHaveBeenCalledTimes(3);

    controller.remoteRunning.value = true;
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(checkNow).toHaveBeenCalledTimes(3);
    controller.remoteRunning.value = false;
    controller.transitionRun({ type: 'idle' });
    window.dispatchEvent(new Event('focus'));
    document.dispatchEvent(new Event('visibilitychange'));
    expect(checkNow).toHaveBeenCalledTimes(3);
    if (visibilityDescriptor) Object.defineProperty(document, 'visibilityState', visibilityDescriptor);
    else Reflect.deleteProperty(document, 'visibilityState');
  });
});

describe('nothing made while a restore read is pending is lost', () => {
  // risk: data loss — a held save (here the backend thread link) was dropped when the DB had no copy.
  it('saves a held change even when the database has no copy and no message arrived', async() => {
    const full = canonicalThread(0);
    evictedTab(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    controller().setBackendThreadId('bt-held');
    expect(saves()).toHaveLength(0);
    release('chat-messages:load', { success: true, data: null });
    await flushPromises();
    await settleSave();
    const last = saves().at(-1);
    expect(last?.id).toBe(full.thread.id);
    expect(last?.delta.state.thread.backendThreadId).toBe('bt-held');
  });

  // risk: data loss — a /new during the read dropped the old thread's live messages.
  it('saves the old thread merged under its own id when /new happens during the read', async() => {
    const full = canonicalThread(3);
    evictedTab(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    liveArrival(controller(), 'live-new');
    window.dispatchEvent(new CustomEvent('chat:new-chat'));
    const newId = String(controller().thread.value.id);
    expect(newId).not.toBe(full.thread.id);

    release('chat-messages:load', { success: true, data: full });
    await flushPromises();
    await settleSave();
    const old = saves().filter(save => save.id === full.thread.id).at(-1);
    expect(old?.delta.messages.map(message => String(message.id))).toEqual(['live-new']);
    expect(old?.delta.state.thread.title).toBe('T&B Staging Test');
    expect(old?.delta.state.partialHistory).toBeUndefined();
    expect(String(controller().thread.value.id)).toBe(newId);
    expect(ids(controller())).toEqual([]);
    // The tab now shows the new chat, so reopening it must open that one.
    expect(localStorage.getItem(`chat:tab:${ TAB }`)).toBe(newId);
  });

  // risk: data loss — a title the human set during the read was replaced by the stale stored one on /new.
  it('keeps settings changed during the read when /new saves the old thread', async() => {
    const full = canonicalThread(2);
    evictedTab(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    controller().renameByHuman('Renamed live');
    window.dispatchEvent(new CustomEvent('chat:new-chat'));
    release('chat-messages:load', { success: true, data: full });
    await flushPromises();
    await settleSave();
    const old = saves().filter(save => save.id === full.thread.id).at(-1);
    expect(old?.delta.state.thread.title).toBe('Renamed live');
    expect(old?.delta.messages).toEqual([]);
  });

  // risk: data loss — a database read that never answered held the tab's saves forever.
  it('ends a read that never settles as unavailable and saves the live state once, append-only', async() => {
    const full = canonicalThread(5);
    evictedTab(full);
    f.hold.add('chat-messages:load');
    vi.useFakeTimers();
    const controller = mountChat();
    liveArrival(controller(), 'live-new');
    await vi.advanceTimersByTimeAsync(29_000);
    expect(saves()).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(saves()).toHaveLength(1);
    expect(saves()[0].id).toBe(full.thread.id);
    // Partial: the store only appends it, so stored history the chat never loaded is never touched.
    expect(saves()[0].delta.state.partialHistory).toBe(true);
    expect(String(controller().thread.value.id)).toBe(full.thread.id);
  });

  // risk: data loss — closing the tab while held lost what arrived live.
  it('flushes the live state when the tab closes during the read', async() => {
    const full = canonicalThread(5);
    evictedTab(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    liveArrival(controller(), 'live-new');
    mounted.splice(0).forEach(wrapper => wrapper.unmount());
    expect(saves().length).toBeGreaterThan(0);
    expect(saves()[0].id).toBe(full.thread.id);
    expect(saves()[0].delta.state.partialHistory).toBe(true);
    expect(saves()[0].delta.messages.map(message => String(message.id))).toEqual(['live-new']);
  });

  // risk: data loss — quitting the app while held lost what arrived live.
  it('flushes the live state when the app quits during the read', async() => {
    const full = canonicalThread(5);
    evictedTab(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    liveArrival(controller(), 'live-new');
    window.dispatchEvent(new Event('beforeunload'));
    expect(saves().map(save => save.id)).toEqual([full.thread.id]);
    expect(saves()[0].delta.state.partialHistory).toBe(true);
  });

  // risk: data loss — a stored pending send and staged attachment were replaced by the live ones.
  it('merges queued sends and staged attachments by id instead of replacing them', async() => {
    const full = canonicalThread(2);
    full.queue = [{ id: 'q-stored', text: 'stored send', attachments: [], queuedAt: 1, sendId: 's1', route: 'steer', deliveryStatus: 'pending', enqueuedAtMs: 1 } as any];
    full.staged = [{ id: 'a-stored', name: 'stored.md', size: '1 KB', kind: 'md' } as any];
    evictedTab(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    controller().stageAttachment({ id: 'a-live', name: 'live.md', size: '1 KB', kind: 'md' } as any);
    controller().queue.value = [{ ...full.queue[0], id: 'q-live', sendId: 's2', text: 'live send' } as any];
    release('chat-messages:load', { success: true, data: full });
    await flushPromises();
    await settleSave();
    expect(controller().queue.value.map(item => String(item.id))).toEqual(['q-stored', 'q-live']);
    expect(controller().staged.value.map(item => String(item.id))).toEqual(['a-stored', 'a-live']);
  });

  // risk: data integrity — a message removed during the read came back from the older stored copy.
  it('never brings back a message removed while the read was pending', async() => {
    const full = canonicalThread(5);
    evictedTab(full);
    f.hold.add('chat-messages:load');
    const controller = mountChat();
    await flushPromises();
    liveArrival(controller(), 'm3');
    controller().removeMessage(asMessageId('m3'));
    release('chat-messages:load', { success: true, data: full });
    await flushPromises();
    await settleSave();
    expect(ids(controller())).toEqual(['m0', 'm1', 'm2', 'm4']);
    expect(saves().at(-1)?.delta.messages).toEqual([]);
    expect(saves().at(-1)?.delta.removedMessageIds).toEqual(['m3']);
  });
});
