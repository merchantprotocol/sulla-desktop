// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom

import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createApp, h, nextTick, onUnmounted, provide, ref } from 'vue';
import { createMemoryHistory, createRouter } from 'vue-router';

import { WindowTabStripState, windowTabStripKey } from './WindowTabStripState';
import { useBrowserTabs } from './useBrowserTabs';

import { ThemeStore, useTheme } from '@pkg/composables/useTheme';
import AgentHeader from '@pkg/pages/agent/AgentHeader.vue';
import TabStripTab from '@pkg/pages/agent/TabStripTab.vue';

const ipc = vi.hoisted(() => ({
  send:   vi.fn(),
  invoke: vi.fn(() => Promise.resolve([])),
  events: undefined as EventEmitter | undefined,
}));
const themeSettings = vi.hoisted(() => {
  class InMemoryThemeSettings {
    private readonly values = new Map<string, unknown>();

    async get(key: string): Promise<unknown> { return this.values.get(key) ?? null }
    async set(key: string, value: unknown): Promise<void> { this.values.set(key, value) }
  }

  return new InMemoryThemeSettings();
});

vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: themeSettings,
}));
vi.mock('@pkg/composables/useTypography', () => ({ startTypography: () => {} }));
vi.mock('@pkg/composables/usePrimaryColor', () => ({
  setPrimaryColorMode: () => {},
  startPrimaryColor:  () => {},
}));
vi.mock('@pkg/agent', () => ({ getExtensionService: () => ({ getHeaderMenuItems: () => [] }) }));
vi.mock('@pkg/utils/ipcRenderer', async() => {
  const { EventEmitter } = await import('node:events');
  const events = new EventEmitter();

  ipc.events = events;
  return {
    ipcRenderer: {
      send:           ipc.send,
      invoke:         ipc.invoke,
      on:             events.on.bind(events),
      once:           events.once.bind(events),
      removeListener: events.removeListener.bind(events),
    },
  };
});

const store = useBrowserTabs();

async function mountShell(count = 1, toggleTheme: () => void = () => {}, useRealTheme = false) {
  const router = createRouter({
    history: createMemoryHistory(),
    routes:  [{ path: '/Browser/:id', component: { render: () => null } }],
  });

  const initial = store.tabs[0] ?? store.createTab('about:blank', { mode: 'chat' });

  await router.push(`/Browser/${ initial.id }`);
  const generation = ref(0);
  const tabProps = new Map<string, InstanceType<typeof TabStripTab>['$props']>();
  const state = new WindowTabStripState(window, ipc.events!);
  const app = createApp({
    setup: () => {
      provide(windowTabStripKey, state);
      state.connect();
      onUnmounted(() => state.dispose());
      const theme = useRealTheme ? useTheme() : undefined;
      return () => Array.from({ length: count }, (_, header) => h(AgentHeader, {
        key:         `${ header }:${ generation.value }`,
        isDark:      theme?.isDark.value ?? true,
        toggleTheme: theme?.toggleTheme ?? toggleTheme,
      }));
    },
  });
  const root = document.body.appendChild(document.createElement('div'));

  app.mixin({
    mounted() {
      if (this.$.type !== TabStripTab) return;
      const props = this.$props;

      tabProps.set(props.tab.id, props);
    },
  });
  app.use(router).mount(root);
  const unmount = () => { app.unmount(); root.remove() };

  shells.push(unmount);
  await nextTick();
  return { root, router, tabProps, state, replaceHeaders: () => { generation.value++ } };
}

const shells: (() => void)[] = [];

describe('window tab state with real AgentHeaders', () => {
  beforeEach(() => {
    vi.stubGlobal('ResizeObserver', class {
      observe() {}
      disconnect() {}
    });
    ipc.send.mockClear();
  });

  afterEach(() => {
    shells.splice(0).forEach(unmount => unmount());
    for (const tab of [...store.tabs]) store.releaseTab(tab.id);
    ThemeStore.shared().setTheme('default-light');
    themeSettings.set('theme', 'default-light');
    document.documentElement.className = '';
    localStorage.removeItem('agentTheme');
    vi.unstubAllGlobals();
  });

  it('keeps the working ring and independent attention state after replacing the header without new IPC', async() => {
    const chat = store.createTab('about:blank', { mode: 'chat' });
    const shell = await mountShell();
    const headerTabId = `browser-${ chat.id }`;
    const original = shell.tabProps.get(headerTabId);

    ipc.events!.emit('internal-tab-view:chat-running', {}, chat.id, true, { state: 'you' });
    await nextTick();
    expect(original?.tab).toMatchObject({ working: true, activity: 'you' });

    shell.replaceHeaders();
    await nextTick();
    const replacement = shell.tabProps.get(headerTabId);

    expect(replacement).not.toBe(original);
    expect(replacement?.tab).toMatchObject({ working: true, activity: 'you' });
    expect(ipc.events!.listenerCount('internal-tab-view:chat-running')).toBe(1);

    ipc.events!.emit('internal-tab-view:chat-running', {}, chat.id, false);
    await nextTick();
    expect(replacement?.tab).toMatchObject({ working: false, activity: 'you' });

    ipc.events!.emit('internal-tab-view:chat-running', {}, chat.id, false, { state: 'monitoring', detail: 'Heartbeat every 15m' });
    await nextTick();
    const tabLink = shell.root.querySelector(`[data-tab-id="${ headerTabId }"]`);
    expect(replacement?.tab).toMatchObject({ working: false, activity: 'monitoring' });
    expect(tabLink?.classList.contains('tab-busy')).toBe(true);
    expect(tabLink?.classList.contains('tab-idle')).toBe(false);
    expect(tabLink?.querySelector('.tab-activity-monitoring')).not.toBeNull();
  });

  it('invokes the mode change from the accessible native button click', async() => {
    // risk: accessibility — AXPress must produce the same click action as a pointer activation.
    const toggleTheme = vi.fn();
    const { root } = await mountShell(1, toggleTheme);
    const button = root.querySelector<HTMLButtonElement>('[aria-label="Switch to light mode"]');

    expect(button?.tagName).toBe('BUTTON');
    expect(button?.type).toBe('button');
    expect(button?.getAttribute('aria-pressed')).toBe('true');
    button?.click();
    await nextTick();

    expect(toggleTheme).toHaveBeenCalledTimes(1);
  });

  it('toggles the real theme store through the AgentHeader button wiring', async() => {
    // risk: accessibility — the shell header's native click must change the actual app theme.
    themeSettings.set('theme', 'default-dark');
    const themeStore = ThemeStore.shared();

    themeStore.setTheme('default-dark');
    const { root } = await mountShell(1, undefined, true);
    await new Promise(resolve => setTimeout(resolve, 0));
    await nextTick();

    expect(document.documentElement.classList.contains('dark')).toBe(true);
    root.querySelector<HTMLButtonElement>('[aria-label="Switch to light mode"]')?.click();
    await nextTick();

    expect(themeStore.currentTheme.value).toBe('default-light');
    expect(document.documentElement.classList.contains('dark')).toBe(false);

    root.querySelector<HTMLButtonElement>('[aria-label="Switch to dark mode"]')?.click();
    await nextTick();

    expect(themeStore.currentTheme.value).toBe('default-dark');
    expect(document.documentElement.classList.contains('dark')).toBe(true);
  });

  it('does not assign a group when a tab changes page mode', async() => {
    // risk: data integrity — a page mode change must not silently create membership.
    const selected = store.createTab('about:blank', { mode: 'welcome' });
    const { router, tabProps } = await mountShell();

    expect(store.tabGroupModel.groups).toEqual([]);
    store.updateTab(selected.id, { mode: 'chat', title: 'New Chat' });
    await nextTick();

    expect(router.currentRoute.value.params.id).toBe(selected.id);
    expect(tabProps.get(`browser-${ selected.id }`)?.tab).toMatchObject({ mode: 'chat', isActive: true });
    expect(store.tabGroupModel.getGroupIdForTab(`browser-${ selected.id }`)).toBeUndefined();
    expect(store.tabGroupModel.groups).toEqual([]);
  });

  it('removes the last-tab group when a grouped browser tab closes', async() => {
    // risk: data integrity — closing one tab must prune its membership without touching siblings.
    const selected = store.createTab('https://selected.test');
    const sibling = store.createTab('https://sibling.test');
    const group = store.tabGroupModel.createGroup('Temporary', 'green', [`browser-${ selected.id }`]);

    expect(await store.closeTab(selected.id)).toBe(true);
    expect(store.tabs.map(tab => tab.id)).not.toContain(selected.id);
    expect(store.tabs.map(tab => tab.id)).toContain(sibling.id);
    expect(store.tabGroupModel.groups.some(candidate => candidate.id === group.id)).toBe(false);
  });

  it('duplicates exactly once with two mounted headers and a repeated menu reply', async() => {
    const tab = store.createTab('https://example.test');
    const { root } = await mountShell(2);
    const links = root.querySelectorAll(`[data-tab-id="browser-${ tab.id }"]`);

    expect(links).toHaveLength(2);
    links[0].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    const [, request] = ipc.send.mock.calls.find(([channel]) => channel === 'tab-context-menu:show')!;

    expect(ipc.events!.listenerCount('tab-context-menu:selected')).toBe(1);
    ipc.events!.emit('tab-context-menu:selected', {}, request.requestId, 'duplicate');
    ipc.events!.emit('tab-context-menu:selected', {}, request.requestId, 'duplicate');
    expect(store.tabs.map(current => current.url)).toEqual([tab.url, tab.url]);
  });

  it('activates a group overflow row exactly once with two mounted headers', async() => {
    // risk: data accuracy — selecting the overflow list must activate its intended tab after pill removal.
    store.createTab('https://example.test');
    const chat = store.createTab('about:blank', { mode: 'chat' });
    store.tabGroupModel.createGroup('Needs', 'blue', [`browser-${ chat.id }`]);
    const { root, router } = await mountShell(2);
    const push = vi.spyOn(router, 'push');

    ipc.events!.emit('internal-tab-view:chat-running', {}, chat.id, false, { state: 'stalled' });
    await nextTick();
    ipc.events!.emit('internal-tab-view:chat-running', {}, chat.id, true, { state: 'you' });
    await nextTick();
    const button = root.querySelector<HTMLButtonElement>('.tab-group-more')!;
    const anchor = DOMRect.fromRect({ x: 10, y: 10, width: 60, height: 28 });

    expect(button).not.toBeNull();
    button.style.visibility = 'visible';
    vi.spyOn(button, 'getClientRects').mockReturnValue(Object.assign([anchor], { item: () => anchor }));
    vi.spyOn(button, 'getBoundingClientRect').mockReturnValue(anchor);
    button.click();
    const [, request] = ipc.send.mock.calls.find(([channel]) => channel === 'tab-context-menu:show')!;

    ipc.events!.emit('tab-context-menu:selected', {}, request.requestId, `attention:browser-${ chat.id }`);
    ipc.events!.emit('tab-context-menu:selected', {}, request.requestId, `attention:browser-${ chat.id }`);
    expect(push).toHaveBeenCalledExactlyOnceWith(`/Browser/${ chat.id }`);
    await push.mock.results[0].value;
    await nextTick();
    expect(router.currentRoute.value.params.id).toBe(chat.id);
    ipc.events!.emit('internal-tab-view:chat-running', {}, chat.id, false);
  });

  it.each(['closeRight', 'closeOther'])('leaves the surviving tabs untouched on %s after its target disappears', async(action) => {
    const left = store.createTab('https://left.test');
    const target = store.createTab('https://target.test');
    const right = store.createTab('https://right.test');
    const { root } = await mountShell();

    root.querySelector(`[data-tab-id="browser-${ target.id }"]`)!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    const [, request] = ipc.send.mock.calls.find(([channel]) => channel === 'tab-context-menu:show')!;

    store.releaseTab(target.id);
    await nextTick();
    ipc.events!.emit('tab-context-menu:selected', {}, request.requestId, action);
    await nextTick();
    expect(store.tabs.map(tab => tab.id)).toEqual([left.id, right.id]);
  });

  it('decouples volatile streaming statusLine detail ticks from reactive tab activity reads', async() => {
    const chat = store.createTab('about:blank', { mode: 'chat' });
    const { state } = await mountShell();
    let reactiveRuns = 0;
    let computedRuns = 0;

    const { computed, watchEffect } = await import('vue');
    const activityComputed = computed(() => {
      computedRuns += 1;
      return state.readActivity(chat.id);
    });
    const dispose = watchEffect(() => {
      void activityComputed.value;
      reactiveRuns += 1;
    });

    ipc.events!.emit('internal-tab-view:chat-running', {}, chat.id, true, { state: 'working', detail: 'Step 1' });
    await nextTick();
    expect(activityComputed.value.snapshot?.detail).toBe('Step 1');
    const afterStartRuns = reactiveRuns;
    const afterStartComputedRuns = computedRuns;

    // Repeated streaming detail updates must NOT trigger reactive recomputation of readActivity().
    ipc.events!.emit('internal-tab-view:chat-running', {}, chat.id, true, { state: 'working', detail: 'Step 2' });
    ipc.events!.emit('internal-tab-view:chat-running', {}, chat.id, true, { state: 'working', detail: 'Step 3' });
    await nextTick();
    expect(activityComputed.value.snapshot?.state).toBe('working');
    expect(reactiveRuns).toBe(afterStartRuns);
    expect(computedRuns).toBe(afterStartComputedRuns);
    expect(state.readStatusDetail(chat.id)).toBe('Step 3');
    expect(state.readActivity(chat.id).snapshot?.detail).toBe('Step 3');

    // Transitioning to idle without detail (or empty detail) clears stale streaming text.
    ipc.events!.emit('internal-tab-view:chat-running', {}, chat.id, false, { state: 'idle' });
    await nextTick();
    expect(state.readStatusDetail(chat.id)).toBe('');
    expect(state.readActivity(chat.id).snapshot?.detail).toBeUndefined();

    dispose();
  });

  it('routes tab-hover:renamed and right-click rename to both updateTab and internal-tab-view:rename for chat tabs, and updateTab only for non-chat tabs', async() => {
    const chat = store.createTab('about:blank', { mode: 'chat', title: 'Initial Chat' });
    const web = store.createTab('https://example.test', { mode: 'browser', title: 'Example' });
    const { root } = await mountShell(1);

    ipc.invoke.mockClear();
    // Simulate hover-card rename on the chat tab via AgentHeader's hover flow.
    const scrollEl = root.querySelector<HTMLElement>('.tab-scroll-container')!;
    const chatLink = root.querySelector<HTMLElement>(`[data-tab-id="browser-${ chat.id }"]`)!;
    const scrollRect = DOMRect.fromRect({ x: 0, y: 0, width: 800, height: 44 });
    const anchor = DOMRect.fromRect({ x: 10, y: 10, width: 120, height: 30 });

    vi.spyOn(scrollEl, 'getBoundingClientRect').mockReturnValue(scrollRect);
    chatLink.style.visibility = 'visible';
    vi.spyOn(chatLink, 'getClientRects').mockReturnValue(Object.assign([anchor], { item: () => anchor }));
    vi.spyOn(chatLink, 'getBoundingClientRect').mockReturnValue(anchor);

    vi.useFakeTimers();
    try {
      chatLink.dispatchEvent(new Event('pointerenter'));
      vi.advanceTimersByTime(350);
    } finally {
      vi.useRealTimers();
    }

    const showCall = ipc.send.mock.calls.find(([channel]) => channel === 'tab-hover:show');

    expect(showCall).toBeDefined();
    const hoverReqId = showCall![1].id;
    const family = '👨‍👩‍👧‍👦';
    const overlongTitle = family.repeat(205);

    ipc.events!.emit('tab-hover:renamed', {}, hoverReqId, `browser-${ chat.id }`, overlongTitle);
    await nextTick();

    const expectedClamped = family.repeat(200);

    expect(store.getTab(chat.id)?.customTitle).toBe(expectedClamped);
    expect(ipc.invoke).toHaveBeenCalledWith('internal-tab-view:rename', chat.id, expectedClamped);

    // Right-click inline rename on a chat tab also forwards internal-tab-view:rename.
    ipc.invoke.mockClear();
    ipc.send.mockClear();
    chatLink.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    const [, menuReq] = ipc.send.mock.calls.find(([channel]) => channel === 'tab-context-menu:show')!;

    ipc.events!.emit('tab-context-menu:selected', {}, menuReq.requestId, 'rename');
    await nextTick();
    const input = root.querySelector<HTMLInputElement>('.tab-rename')!;

    expect(input).not.toBeNull();
    input.value = 'Sprint Planning';
    input.dispatchEvent(new Event('input'));
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await nextTick();
    expect(store.getTab(chat.id)?.customTitle).toBe('Sprint Planning');
    expect(ipc.invoke).toHaveBeenCalledWith('internal-tab-view:rename', chat.id, 'Sprint Planning');

    // Right-click rename on a non-chat browser tab updates customTitle without calling internal-tab-view:rename.
    ipc.invoke.mockClear();
    ipc.send.mockClear();
    const webLink = root.querySelector<HTMLElement>(`[data-tab-id="browser-${ web.id }"]`)!;

    webLink.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
    const [, webMenuReq] = ipc.send.mock.calls.find(([channel]) => channel === 'tab-context-menu:show')!;

    ipc.events!.emit('tab-context-menu:selected', {}, webMenuReq.requestId, 'rename');
    await nextTick();
    const webInput = root.querySelector<HTMLInputElement>('.tab-rename')!;

    webInput.value = 'Docs Reference';
    webInput.dispatchEvent(new Event('input'));
    webInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await nextTick();
    expect(store.getTab(web.id)?.customTitle).toBe('Docs Reference');
    expect(ipc.invoke).not.toHaveBeenCalledWith('internal-tab-view:rename', web.id, expect.anything());
  });

  it('routes tab-hover:renamed exactly once per window across two mounted headers', async() => {
    const chat = store.createTab('about:blank', { mode: 'chat' });
    const { state } = await mountShell(2);
    const rename = vi.fn();

    expect(ipc.events!.listenerCount('tab-hover:renamed')).toBe(1);
    state.registerHoverRename('hover-req-1', rename);
    ipc.events!.emit('tab-hover:renamed', {}, 'hover-req-1', `browser-${ chat.id }`, 'Renamed Thread');
    ipc.events!.emit('tab-hover:renamed', {}, 'hover-req-1', `browser-${ chat.id }`, 'Renamed Thread');
    expect(rename).toHaveBeenCalledExactlyOnceWith(`browser-${ chat.id }`, 'Renamed Thread');
  });

  it('preserves earlier hover-rename handler by requestId when another request registers or clears, and commits id 1 cleanly', async() => {
    const { state } = await mountShell(1);
    const rename1 = vi.fn();
    const rename2 = vi.fn();

    state.registerHoverRename('req-1', rename1);
    state.registerHoverRename('req-2', rename2);
    state.unregisterHoverRename('req-2');

    expect(state.consumeHoverRename('req-1', 'browser-1', 'Kept Title')).toBe(true);
    expect(rename1).toHaveBeenCalledExactlyOnceWith('browser-1', 'Kept Title');
    expect(rename2).not.toHaveBeenCalled();

    // Unregistering via tab-hover:closed cleans up unconsumed handlers.
    state.registerHoverRename('req-3', rename2);
    ipc.events!.emit('tab-hover:closed', {}, { id: 'req-3' });
    expect(state.consumeHoverRename('req-3', 'browser-3', 'Should Drop')).toBe(false);
    expect(rename2).not.toHaveBeenCalled();
  });

  it('re-shows hover card on same tab after tab-hover:closed and ignores hover on another tab while editing', async() => {
    const tabA = store.createTab('about:blank', { mode: 'chat', title: 'Tab A' });
    const tabB = store.createTab('about:blank', { mode: 'chat', title: 'Tab B' });
    const { root } = await mountShell(1);
    const scrollEl = root.querySelector<HTMLElement>('.tab-scroll-container')!;
    const linkA = root.querySelector<HTMLElement>(`[data-tab-id="browser-${ tabA.id }"]`)!;
    const linkB = root.querySelector<HTMLElement>(`[data-tab-id="browser-${ tabB.id }"]`)!;
    const scrollRect = DOMRect.fromRect({ x: 0, y: 0, width: 800, height: 44 });
    const anchorA = DOMRect.fromRect({ x: 10, y: 10, width: 120, height: 30 });
    const anchorB = DOMRect.fromRect({ x: 140, y: 10, width: 120, height: 30 });

    vi.spyOn(scrollEl, 'getBoundingClientRect').mockReturnValue(scrollRect);
    for (const [link, anchor] of [[linkA, anchorA], [linkB, anchorB]] as const) {
      link.style.visibility = 'visible';
      vi.spyOn(link, 'getClientRects').mockReturnValue(Object.assign([anchor], { item: () => anchor }));
      vi.spyOn(link, 'getBoundingClientRect').mockReturnValue(anchor);
    }

    vi.useFakeTimers();
    try {
      // 1. Hover tab A -> tab-hover:show fires.
      linkA.dispatchEvent(new Event('pointerenter'));
      vi.advanceTimersByTime(350);
      const firstShow = ipc.send.mock.calls.find(([channel]) => channel === 'tab-hover:show');

      expect(firstShow).toBeDefined();
      const req1 = firstShow![1].id;

      // 2. While editing tab A, hovering tab B must NOT emit tab-hover:show or hide.
      ipc.events!.emit('tab-hover:editing-state', {}, { id: req1, editing: true });
      ipc.send.mockClear();
      linkB.dispatchEvent(new Event('pointerenter'));
      vi.advanceTimersByTime(500);
      expect(ipc.send).not.toHaveBeenCalled();

      // 3. Main commits rename and closes card A -> re-hovering tab A shows again AND rename commits!
      ipc.events!.emit('tab-hover:renamed', {}, req1, `browser-${ tabA.id }`, 'Updated Tab A');
      ipc.events!.emit('tab-hover:closed', {}, { id: req1 });
      await nextTick();
      expect(store.getTab(tabA.id)?.customTitle).toBe('Updated Tab A');

      ipc.send.mockClear();
      linkA.dispatchEvent(new Event('pointerenter'));
      vi.advanceTimersByTime(350);
      const secondShow = ipc.send.mock.calls.find(([channel]) => channel === 'tab-hover:show');

      expect(secondShow).toBeDefined();
      expect(secondShow![1].id).not.toBe(req1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('passes real conversationId from agentChat.threadId or chat:tab:<id> when renaming chat tabs', async() => {
    const agentTab = store.createTab('about:blank', {
      mode:      'chat',
      title:     'Agent Chat',
      agentChat: {
        threadId:        'thread-agent-123',
        agentId:         'agent-1',
        agentName:       'Worker',
        parentThreadId:  'parent-1',
        parentAgentId:   'parent-agent',
        parentAgentName: 'Manager',
        contractId:      'contract-1',
        depth:           1,
      },
    });
    const localTab = store.createTab('about:blank', { mode: 'chat', title: 'Local Chat' });

    localStorage.setItem(`chat:tab:${ localTab.id }`, 'thread-local-456');
    try {
      const { root } = await mountShell(1);

      ipc.invoke.mockClear();
      ipc.send.mockClear();
      const agentLink = root.querySelector<HTMLElement>(`[data-tab-id="browser-${ agentTab.id }"]`)!;

      agentLink.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      const [, agentMenuReq] = ipc.send.mock.calls.find(([channel]) => channel === 'tab-context-menu:show')!;

      ipc.events!.emit('tab-context-menu:selected', {}, agentMenuReq.requestId, 'rename');
      await nextTick();
      const agentInput = root.querySelector<HTMLInputElement>('.tab-rename')!;

      agentInput.value = 'Agent Thread Renamed';
      agentInput.dispatchEvent(new Event('input'));
      agentInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await nextTick();
      expect(ipc.invoke).toHaveBeenCalledWith('internal-tab-view:rename', agentTab.id, 'Agent Thread Renamed', 'thread-agent-123');

      ipc.invoke.mockClear();
      ipc.send.mockClear();
      const localLink = root.querySelector<HTMLElement>(`[data-tab-id="browser-${ localTab.id }"]`)!;

      localLink.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true }));
      const [, localMenuReq] = ipc.send.mock.calls.find(([channel]) => channel === 'tab-context-menu:show')!;

      ipc.events!.emit('tab-context-menu:selected', {}, localMenuReq.requestId, 'rename');
      await nextTick();
      const localInput = root.querySelector<HTMLInputElement>('.tab-rename')!;

      localInput.value = 'Local Thread Renamed';
      localInput.dispatchEvent(new Event('input'));
      localInput.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
      await nextTick();
      expect(ipc.invoke).toHaveBeenCalledWith('internal-tab-view:rename', localTab.id, 'Local Thread Renamed', 'thread-local-456');
    } finally {
      localStorage.removeItem(`chat:tab:${ localTab.id }`);
    }
  });
});
