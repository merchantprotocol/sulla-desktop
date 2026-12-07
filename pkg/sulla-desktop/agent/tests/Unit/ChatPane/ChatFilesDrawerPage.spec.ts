// @vitest-environment jsdom
// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { flushPromises, shallowMount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

import { AGENT_STATE_CLIENT_KEY } from '@pkg/services/agentState/AgentStateInjection';
import { CHAT_PANE_SHOW_CHANNEL, type ChatPaneShowEvent } from '@pkg/shared/chatPane';

// The real ChatPage, Files drawer, artifact pane and left rail; only the Electron bridge,
// the backend persona and the model list are faked.
const fixture = vi.hoisted(() => ({
  listeners: new Map<string, Set<(event: unknown, payload: unknown) => void>>(),
  invoke:    [] as { channel: string; payload: unknown }[],
  inventory: { files: [] as unknown[] } as { files: unknown[]; error?: string },
  backendThreadId: { value: undefined as string | undefined },
}));

vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: vi.fn(async(channel: string, payload: unknown) => {
      fixture.invoke.push({ channel, payload });
      if (channel === 'files-ui:chat-inventory') return fixture.inventory;
      return null;
    }),
    send: vi.fn(),
    sendSync: vi.fn(),
    on: (channel: string, listener: (event: unknown, payload: unknown) => void) => {
      if (!fixture.listeners.has(channel)) fixture.listeners.set(channel, new Set());
      fixture.listeners.get(channel)!.add(listener);
    },
    removeListener: (channel: string, listener: (event: unknown, payload: unknown) => void) => fixture.listeners.get(channel)?.delete(listener),
  },
}));
vi.mock('electron', () => ({ webUtils: { getPathForFile: () => '' } }));
vi.mock('@pkg/composables/useBrowserTabs', () => ({
  useBrowserTabs: () => ({ createTab: vi.fn(() => ({ id: 'files-tab' })), tabs: [], updateTab: vi.fn() }),
  openWorkspaceTab: vi.fn(),
  openDocumentTab: vi.fn(),
  shouldPersistTabList: () => true,
}));
vi.mock('@pkg/pages/chat/services/PersonaAdapter', async() => {
  const { customRef, ref } = await import('vue');
  // The adapter's backend thread id is reactive in production (ChatInterface.threadId).
  const threadId = customRef((track, trigger) => ({
    get: () => { track(); return fixture.backendThreadId.value },
    set: (value: string | undefined) => { fixture.backendThreadId.value = value; trigger() },
  }));
  (fixture as any).threadRef = threadId;
  class PersonaAdapter {
    hasSentMessage = ref(true);
    get backendThreadId() { return threadId.value }
    setSupportSessionContext = vi.fn();
    send = vi.fn();
    newChat = vi.fn();
    dispose = vi.fn();
  }
  return { PersonaAdapter };
});
vi.mock('@pkg/pages/agent/AgentModelSelectorController', async() => {
  const { ref } = await import('vue');
  class AgentModelSelectorController {
    agentOptions = ref([]);
    chatDefaultAgentName = ref('');
    activePrimaryProvider = ref('');
    activeModelId = ref('');
    activeModelLabel = ref('');
    restoreForChat = vi.fn();
    start = vi.fn(async() => undefined);
    dispose = vi.fn();
  }
  return { AgentModelSelectorController };
});
vi.mock('@pkg/pages/chat/composables/useChatDecisions', async() => {
  const { ref } = await import('vue');
  return { ChatDecisions: {
    provide: () => ({ decisions: ref([]) }),
    useChatDecisions: () => ({ openCount: ref(0) }),
  } };
});
vi.mock('@pkg/pages/chat/composables/useThreadAgentActivity', async() => {
  const { ref } = await import('vue');
  return {
    THREAD_AGENT_ACTIVITY_KEY: Symbol('thread-agent-activity'),
    useThreadAgentActivity: () => ({ chartRoot: ref(null), snippetTick: ref(0), actionBlips: ref([]), clock: ref(0), projection: ref({ agents: [] }) }),
  };
});

// The rail's Decide badge count is out of scope here.
vi.mock('@pkg/composables/useDecisions', async() => {
  const { ref } = await import('vue');
  return { useDecisions: () => ({ pending: ref([]) }) };
});

// Template-only decoration the test SFC compiler can't load; it has no behaviour.
vi.mock('@pkg/pages/chat/components/chrome/Canvas.vue', () => ({ default: { name: 'Canvas', render: () => null } }));

import { defineComponent, h, onBeforeUnmount, onMounted } from 'vue';
import ChatPage from '@pkg/pages/chat/ChatPage.vue';
import ModeRail from '@pkg/pages/chat/components/chrome/ModeRail.vue';
import { LocalStoragePersister } from '@pkg/pages/chat/services/LocalStoragePersister';
import { ThreadRegistry } from '@pkg/pages/chat/controller/ThreadRegistry';
import { ChatFilesRailBridge } from '@pkg/pages/chat/services/ChatFilesDrawerState';

const T = Date.parse('2026-11-29T18:00:00Z');

function ref_(fileId: string, versionId: string, path: string, extra: Record<string, string> = {}) {
  return { fileId, versionId, path, mime: path.endsWith('.pdf') ? 'application/pdf' : 'text/html', size: 10, ...extra };
}

// Seeds tab-1 with a chat that mentions report.pdf twice (once by the user, once again by Sulla)
// plus a Playbook Sulla made: three mentions, two unique files.
const seeded = { threadId: '' };
function seedChat(): void {
  const persister = new LocalStoragePersister();
  const seed = new ThreadRegistry(persister).create({ tabId: 'tab-1' });
  const state = seed.serialize();
  state.thread.title = 'Files chat';
  state.thread.messages = [
    { id: 'm1', kind: 'user', createdAt: T, text: 'Review this.', attachments: [{ id: 'a1', name: 'report.pdf', size: '10 B', kind: 'file', fileRef: ref_('f-report', 'v1', 'Projects/report.pdf') }] },
    { id: 'm2', kind: 'sulla', createdAt: T + 60_000, text: 'Done.', fileReferences: [
      { id: 'a2', name: 'Playbook.html', size: '10 B', kind: 'file', fileRef: ref_('f-play', 'v2abcdef', 'Projects/Playbook.html', { createdByType: 'agent-run', agentRunId: 'run-1' }) },
      { id: 'a3', name: 'report.pdf', size: '10 B', kind: 'file', fileRef: ref_('f-report', 'v1', 'Projects/report.pdf') },
    ] },
    { id: 'm3', kind: 'sulla', createdAt: T + 120_000, text: 'Again.', fileReferences: [
      { id: 'a4', name: 'Playbook.html', size: '10 B', kind: 'file', fileRef: ref_('f-play', 'v2abcdef', 'Projects/Playbook.html', { createdByType: 'agent-run', agentRunId: 'run-1' }) },
    ] },
  ] as any;
  persister.save(state);
  persister.setTabThread('tab-1', state.thread.id);
  seeded.threadId = state.thread.id;
}

// The left rail exactly as AgentRouter wires it: the real ModeRail driven by the real rail bridge.
const bridge = { current: null as ChatFilesRailBridge | null };
const Rail = defineComponent({
  name: 'Rail',
  setup() {
    const rail = new ChatFilesRailBridge(window);
    bridge.current = rail;
    onMounted(() => rail.start());
    onBeforeUnmount(() => rail.stop());
    return () => h(ModeRail, { active: 'chat', chatFilesOpen: rail.open.value, onToggleChatFiles: () => rail.requestToggle() });
  },
});

function agentShows(threadId: string, requestId: string): void {
  const event: ChatPaneShowEvent = {
    requestId, threadId, origin: 'agent', shownAt: '2026-11-29T18:40:00.000Z',
    item: { kind: 'url', url: 'https://example.com/report', title: 'Report' },
  };
  for (const listener of fixture.listeners.get(CHAT_PANE_SHOW_CHANNEL) ?? []) listener({}, event);
}

describe('the per-chat Files drawer (left rail → File Explorer)', () => {
  const wrappers: VueWrapper[] = [];

  beforeEach(() => {
    localStorage.clear();
    fixture.listeners.clear();
    fixture.invoke.length = 0;
    fixture.inventory = { files: [] };
    fixture.backendThreadId.value = 'thread-1';
    seedChat();
  });
  afterEach(() => {
    while (wrappers.length) wrappers.pop()!.unmount();
  });

  // One window: the real left rail and the real chat tab, mounted together (as AgentRouter hosts them).
  const tabActive = ref(true);
  function mountWindow(isActive = true): { page: VueWrapper; rail: VueWrapper } {
    tabActive.value = isActive;
    const Window = defineComponent({
      setup: () => () => h('div', [h(Rail), h(ChatPage, { tabId: 'tab-1', isActive: tabActive.value })]),
    });
    const win = shallowMount(Window, {
      global: {
        provide: { [AGENT_STATE_CLIENT_KEY as symbol]: { snapshot: ref({ version: 1, generatedAt: '', rows: [] }) } },
        stubs:   { Rail: false, ModeRail: false, ChatPage: false, SideDock: false, ChatArtifactPane: false, ChatPaneHeader: false, ChatPaneDivider: false, ChatFilesDrawer: false },
      },
    });
    wrappers.push(win);
    return { page: win.findComponent(ChatPage) as VueWrapper, rail: win.findComponent(ModeRail) as VueWrapper };
  }
  const railButton = (rail: VueWrapper) => rail.get('button[aria-label="File Explorer"]');

  it('clicking the left-rail button toggles this chat\'s drawer, lists each mentioned file once, and shows the button pressed', async() => {
    // risk: data accuracy — the drawer must list exactly this chat's unique files, and the rail must reflect the real state.
    const { page, rail } = mountWindow();
    await flushPromises();
    expect(page.find('.chat-files-drawer').exists()).toBe(false);
    expect(railButton(rail).attributes('aria-pressed')).toBe('false');

    await railButton(rail).trigger('click');
    await flushPromises();

    const drawer = page.get('aside.chat-files-drawer');
    expect(page.get('.chat-root').classes()).toContain('chat-drawer-open');
    expect(page.get('.sdk').attributes('aria-label')).toBe('Chat drawer');
    const names = drawer.findAll('.file-meta b').map(b => b.text());
    expect(names).toEqual(['report.pdf', 'Playbook.html']);
    expect(drawer.findAll('h3').map(x => x.text())).toEqual(['Attached', 'Made here']);
    expect(railButton(rail).attributes('aria-pressed')).toBe('true');
    expect(railButton(rail).classes()).toContain('active');
    // It asked Files for this chat's own runs, never a bare inventory.
    const asked = fixture.invoke.find(call => call.channel === 'files-ui:chat-inventory')?.payload as { runIds: string[]; threadId: string };
    expect(asked.threadId).toBe(seeded.threadId);
    expect(asked.runIds).toContain('run-1');

    await railButton(rail).trigger('click');
    await flushPromises();
    expect(page.find('.chat-files-drawer').exists()).toBe(false);
    expect(page.get('.chat-root').classes()).not.toContain('chat-drawer-open');
    expect(railButton(rail).attributes('aria-pressed')).toBe('false');
  });

  it('a hidden chat tab ignores the rail button, and showing a tab again tells the rail its own state', async() => {
    // risk: tab isolation — a background chat must not open its drawer or claim the rail button.
    const { page, rail } = mountWindow(false);
    await flushPromises();

    await railButton(rail).trigger('click');
    await flushPromises();
    expect(page.find('.chat-files-drawer').exists()).toBe(false);
    expect(railButton(rail).attributes('aria-pressed')).toBe('false');

    tabActive.value = true; await flushPromises();
    await railButton(rail).trigger('click');
    await flushPromises();
    expect(page.find('.chat-files-drawer').exists()).toBe(true);

    bridge.current!.open.value = false; // another chat tab was showing
    tabActive.value = false; await flushPromises();
    tabActive.value = true; await flushPromises();
    await flushPromises();
    expect(railButton(rail).attributes('aria-pressed')).toBe('true');
  });

  it('the drawer and the artifact pane can both be open: chat column, pane and drawer all render', async() => {
    // risk: layout — opening one must never blank the other or the chat.
    const { page, rail } = mountWindow();
    await flushPromises();
    agentShows('thread-1', 'req-1');
    await flushPromises();
    expect(page.find('.cpane-main').exists()).toBe(true);

    await railButton(rail).trigger('click');
    await flushPromises();

    expect(page.find('.chat-files-drawer').exists()).toBe(true);
    expect(page.get('.chat-root').classes()).toContain('chat-drawer-open');
    expect(page.find('.cpane').classes()).toContain('cpane--open');
    expect(page.find('.cpane-main').exists()).toBe(true);
    expect(page.find('.cpane-chat .chat-column').exists()).toBe(true);
    // The Files drawer is embedded in the chat drawer, never inside or over the artifact pane.
    expect(page.find('main.main .chat-files-drawer').exists()).toBe(false);
    expect(page.find('.sdk .chat-files-drawer').exists()).toBe(true);

    // Closing the drawer leaves the pane open.
    await page.get('.chat-files-drawer button[aria-label="Close files drawer"]').trigger('click');
    await flushPromises();
    expect(page.find('.chat-files-drawer').exists()).toBe(false);
    expect(page.find('.sdk').exists()).toBe(false);
    expect(page.get('.chat-root').classes()).not.toContain('chat-drawer-open');
    expect(page.find('.cpane').classes()).toContain('cpane--open');
    expect(page.find('.cpane-main').exists()).toBe(true);
    expect(railButton(rail).attributes('aria-pressed')).toBe('false');
  });

  it('shows the agent run\'s scratch files with Keep, and Keep moves the file into a persistent collection', async() => {
    // risk: data preservation — Keep must copy the exact scratch file into the knowledge collection.
    fixture.inventory = { files: [{ fileId: 'f-scratch', versionId: 'v9', path: 'tmp/notes.md', name: 'notes.md', mime: 'text/markdown', size: 4, collectionId: 'c-scratch', collectionKind: 'scratch', createdByType: 'agent-run', agentRunId: 'run-1' }] };
    const { page, rail } = mountWindow();
    await flushPromises();
    await railButton(rail).trigger('click');
    await flushPromises();

    const drawer = page.get('.chat-files-drawer');
    expect(drawer.findAll('h3').map(x => x.text())).toEqual(['Attached', 'Made here', 'Scratch']);
    const { ipcRenderer } = await import('@pkg/utils/ipcRenderer');
    (ipcRenderer.invoke as any).mockImplementationOnce(async() => [{ id: 'c-know', kind: 'knowledge' }]);
    await drawer.get('button.keep').trigger('click');
    await flushPromises();
    expect(fixture.invoke.find(call => call.channel === 'sulla-files:keep')?.payload).toEqual({ fileId: 'f-scratch', collectionId: 'c-know', path: 'tmp/notes.md' });
  });
});
