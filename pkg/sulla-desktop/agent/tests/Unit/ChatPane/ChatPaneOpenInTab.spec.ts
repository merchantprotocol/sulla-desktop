// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.
// @vitest-environment jsdom

import { flushPromises, mount } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { useBrowserTabs, type BrowserTab } from '@pkg/composables/useBrowserTabs';
import ChatArtifactPane from '@pkg/pages/chat/components/artifact/pane/ChatArtifactPane.vue';
import { ChatPaneRendererServices } from '@pkg/pages/chat/services/pane/ChatPaneRendererServices';
import type { ChatPaneServices } from '@pkg/pages/chat/services/pane/ChatPaneServices';
import { CHAT_PANE_SHOW_CHANNEL, type ChatPaneShowEvent } from '@pkg/shared/chatPane';

/** Only Electron's IPC bridge is faked; tab routing below is the production code. */
const ipc = vi.hoisted(() => {
  class FakeElectronIpc {
    readonly listeners = new Map<string, Set<(event: unknown, payload: unknown) => void>>();
    readonly sent: { channel: string; args: unknown[] }[] = [];
    files = new Map<string, Record<string, unknown>>();

    readonly invoke = vi.fn(async(channel: string, input?: { fileId?: string }) => {
      if (channel === 'sulla-files:metadata') return this.files.get(input?.fileId ?? '') ?? null;
      return null;
    });

    readonly send = vi.fn((channel: string, ...args: unknown[]) => { this.sent.push({ channel, args }) });
    readonly sendSync = vi.fn();
    readonly on = (channel: string, listener: (event: unknown, payload: unknown) => void) => {
      if (!this.listeners.has(channel)) this.listeners.set(channel, new Set());
      this.listeners.get(channel)!.add(listener);
    };

    readonly removeListener = (channel: string, listener: (event: unknown, payload: unknown) => void) => { this.listeners.get(channel)?.delete(listener) };

    appOpens(): unknown[][] { return this.sent.filter(entry => entry.channel === 'open-url-in-app').map(entry => entry.args) }

    emit(channel: string, payload: unknown): void { for (const listener of [...this.listeners.get(channel) ?? []]) listener({}, payload) }

    reset(): void { this.sent.length = 0; this.files.clear(); this.invoke.mockClear(); this.send.mockClear() }
  }
  return { current: new FakeElectronIpc() };
});
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke:         (...args: [string, any]) => ipc.current.invoke(...args),
    send:           (channel: string, ...args: unknown[]) => ipc.current.send(channel, ...args),
    sendSync:       () => undefined,
    on:             (channel: string, listener: any) => ipc.current.on(channel, listener),
    removeListener: (channel: string, listener: any) => ipc.current.removeListener(channel, listener),
  },
}));

/** Records every app-level navigation the renderer dispatches. */
class NavigationRecorder {
  readonly tabIds: string[] = [];
  private readonly onNavigate = (event: Event) => { this.tabIds.push((event as CustomEvent<{ tabId: string }>).detail.tabId) };
  start(): void { window.addEventListener('sulla:navigate-tab', this.onNavigate) }
  stop(): void { window.removeEventListener('sulla:navigate-tab', this.onNavigate) }
}

const tabs = () => useBrowserTabs().tabs as BrowserTab[];
const tabIds = () => tabs().map(tab => tab.id);
const showEvent = (patch: Partial<ChatPaneShowEvent>): ChatPaneShowEvent => ({
  requestId: `request-${ Math.random().toString(36).slice(2) }`, threadId: 'thread-a', origin: 'agent',
  item: { kind: 'url', url: 'https://example.com/report', title: 'Report' }, shownAt: new Date().toISOString(), ...patch,
});

describe('chat pane Open in tab uses the real tab routing', () => {
  let services: ChatPaneServices;
  let navigation: NavigationRecorder;
  let before: string[];

  beforeEach(() => {
    ipc.current.reset();
    window.history.replaceState(null, '', '/');
    navigation = new NavigationRecorder();
    navigation.start();
    services = new ChatPaneRendererServices().create();
    before = tabIds();
  });
  afterEach(() => navigation.stop());

  const newTabs = () => tabs().filter(tab => !before.includes(tab.id));

  it('opens a web page as a browser tab in this window and navigates to it', async() => {
    // risk: routing — Open in tab must land on the same page, in this window's tab strip.
    await expect(services.tabs.openUrl('https://example.com/report?q=1')).resolves.toBe(true);

    const [opened] = newTabs();
    expect(newTabs()).toHaveLength(1);
    expect(opened).toMatchObject({ mode: 'browser', url: 'https://example.com/report?q=1' });
    expect(navigation.tabIds).toEqual([opened.id]);
    expect(ipc.current.appOpens()).toEqual([]);
  });

  it('asks the main process to open the page when this renderer is a tab host with no tab list', async() => {
    // risk: routing — an isolated tab host must not create a tab nobody shows.
    window.history.replaceState(null, '', '/?tabHost=1');

    await services.tabs.openUrl('https://example.com/report');

    expect(ipc.current.appOpens()).toEqual([['https://example.com/report']]);
    expect(newTabs()).toEqual([]);
    expect(navigation.tabIds).toEqual([]);
  });

  it('refuses unsafe addresses without opening anything', async() => {
    // risk: security — a javascript: address from an agent must never become a tab.
    await expect(services.tabs.openUrl('javascript:alert(1)')).resolves.toBe(false);
    expect(newTabs()).toEqual([]);
    expect(navigation.tabIds).toEqual([]);
  });

  it('opens a Files document in File Manager at its current version, resolved at click time', async() => {
    // risk: data accuracy — the tab must show the file's current version, not the one the pane loaded earlier.
    ipc.current.files.set('file-1', { id: 'file-1', path: 'Projects/plan.pdf', collection_id: 'collection-1', current_version_id: 'version-7' });

    await expect(services.tabs.openFile('file-1')).resolves.toBe(true);

    const [opened] = newTabs();
    expect(newTabs()).toHaveLength(1);
    expect(opened).toMatchObject({
      mode: 'files',
      filesNavigation: { fileId: 'file-1', path: 'Projects/plan.pdf', section: 'detail', collectionId: 'collection-1', versionId: 'version-7' },
    });
    expect(navigation.tabIds).toEqual([opened.id]);
  });

  it('opens an HTML file in the Paper editor, reusing its tab on a second click', async() => {
    // risk: routing — HTML never falls back to the Details viewer, and repeat clicks do not pile up tabs.
    ipc.current.files.set('page-1', { id: 'page-1', path: 'Projects/site/index.html', collection_id: 'collection-1', current_version_id: 'version-2' });

    await services.tabs.openFile('page-1');
    await services.tabs.openFile('page-1');

    expect(newTabs()).toHaveLength(1);
    expect(newTabs()[0]).toMatchObject({ mode: 'paper', documentFile: { fileId: 'page-1', path: 'Projects/site/index.html', collectionId: 'collection-1' } });
    expect(navigation.tabIds).toEqual([newTabs()[0].id, newTabs()[0].id]);
  });

  it.each([
    ['deleted', { id: 'gone', path: 'a.pdf', collection_id: 'c', deleted_at: '2026-11-01T00:00:00Z' }],
    ['missing', undefined],
  ])('does not open a tab for a %s file', async(_label, record) => {
    // risk: data accuracy — a stale pane must not open a tab for a file that no longer exists.
    if (record) ipc.current.files.set('gone', record);
    await expect(services.tabs.openFile('gone')).resolves.toBe(false);
    expect(newTabs()).toEqual([]);
    expect(navigation.tabIds).toEqual([]);
  });

  it('shows an agent request in the pane without opening a tab, navigating or taking focus; the user click then opens it', async() => {
    // risk: user control — an agent's show_in_pane must never move the user to another tab or steal keyboard focus.
    const input = document.createElement('textarea');
    document.body.append(input);
    input.focus();
    const wrapper = mount(ChatArtifactPane, { props: { threadId: 'thread-a', services }, attachTo: document.body });
    await flushPromises();

    ipc.current.emit(CHAT_PANE_SHOW_CHANNEL, showEvent({ origin: 'agent' }));
    await flushPromises();

    expect(wrapper.find('main.cpane-main').attributes('aria-label')).toBe('Showing Report');
    expect(document.activeElement).toBe(input);
    expect(newTabs()).toEqual([]);
    expect(navigation.tabIds).toEqual([]);
    expect(ipc.current.appOpens()).toEqual([]);

    await wrapper.get('[aria-label="Open in tab"]').trigger('click');
    await flushPromises();
    expect(newTabs()).toEqual([expect.objectContaining({ mode: 'browser', url: 'https://example.com/report' })]);
    expect(navigation.tabIds).toEqual([newTabs()[0].id]);

    wrapper.unmount();
    input.remove();
  });
});
