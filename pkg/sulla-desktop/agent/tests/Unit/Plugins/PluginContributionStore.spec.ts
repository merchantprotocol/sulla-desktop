/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it } from 'vitest';

import { PluginSidebarController } from '@pkg/components/plugins/PluginSidebarController';
import { PluginContributionStore, type PluginContributionIpc } from '@pkg/composables/plugins/PluginContributionStore';
import type { PluginListItem } from '@pkg/shared/plugins/PluginHostIpc';
import type { PluginContributions } from '@pkg/shared/plugins/PluginManifest';

function plugin(id: string, contributions: PluginContributions, extra: Partial<PluginListItem> & { iconDataUrl?: string } = {}): PluginListItem {
  return {
    id,
    name:            `${ id } name`,
    version:         '1.0.0',
    enabled:         true,
    installedAt:     '2026-12-01T00:00:00.000Z',
    previousVersion: null,
    grants:          null,
    integrityError:  null,
    manifest:        {
      apiVersion: 'sulla-plugin/v1', id, name: `${ id } name`, version: '1.0.0', author: { name: 'Test' },
      sullaApi: '^1.0.0', permissions: [], network: { origins: [] }, contributions,
    },
    ...extra,
  };
}

const panel = { title: 'Drawer', entry: 'panel.html', defaultWidth: 360 };
const header = { title: 'Drawer', opens: 'chat_side_panel' as const };

class FakeIpc implements PluginContributionIpc {
  rows: PluginListItem[] = [];
  failNext = false;
  listeners = new Set<() => void>();
  async invoke(): Promise<PluginListItem[]> {
    if (this.failNext) { this.failNext = false; throw new Error('main unavailable') }
    return this.rows;
  }
  on(_channel: 'plugins:changed', listener: () => void) { this.listeners.add(listener) }
  removeListener(_channel: 'plugins:changed', listener: () => void) { this.listeners.delete(listener) }
  emitChanged() { for (const listener of this.listeners) listener() }
}

const settle = () => new Promise(resolve => setTimeout(resolve, 0));

describe('PluginContributionStore', () => {
  // risk: policy — a disabled or tampered plugin must never get UI in the app.
  it('returns only enabled, intact plugins\' contributions for each slot', async() => {
    const ipc = new FakeIpc();
    ipc.rows = [
      plugin('com.a.on', { chat_header_action: header, chat_side_panel: panel }),
      plugin('com.b.off', { chat_header_action: header, chat_side_panel: panel }, { enabled: false }),
      plugin('com.c.tampered', { chat_side_panel: panel }, { integrityError: 'hash mismatch' }),
      plugin('com.d.settings', { settings_page: { title: 'Settings', entry: 'settings.html' } }),
    ];
    const store = new PluginContributionStore(ipc);
    store.start();
    await settle();

    expect(store.forSlot('chat_side_panel').map(item => item.pluginId)).toEqual(['com.a.on']);
    expect(store.forSlot('chat_header_action').map(item => item.pluginId)).toEqual(['com.a.on']);
    expect(store.forSlot('settings_page').map(item => item.pluginId)).toEqual(['com.d.settings']);
    expect(store.forSlot('sidebar_entry')).toEqual([]);
    expect(store.find('com.a.on', 'chat_side_panel')?.contribution).toEqual(panel);
    expect(store.find('com.b.off', 'chat_side_panel')).toBeUndefined();
    expect(store.isActive('com.b.off')).toBe(false);
    expect(store.isActive('com.c.tampered')).toBe(false);
  });

  // risk: policy — disabling/uninstalling removes the icon and panel at once.
  it('drops a plugin\'s contributions when plugins:changed reports it disabled, and stops listening after stop()', async() => {
    const ipc = new FakeIpc();
    ipc.rows = [plugin('com.a.on', { chat_side_panel: panel }), plugin('com.e.other', { chat_side_panel: panel })];
    const store = new PluginContributionStore(ipc);
    store.start();
    await settle();
    expect(store.forSlot('chat_side_panel')).toHaveLength(2);

    ipc.rows = [plugin('com.a.on', { chat_side_panel: panel }, { enabled: false })];
    ipc.emitChanged();
    await settle();
    expect(store.forSlot('chat_side_panel').map(item => item.pluginId)).toEqual([]);

    store.stop();
    ipc.rows = [plugin('com.a.on', { chat_side_panel: panel })];
    ipc.emitChanged();
    await settle();
    expect(ipc.listeners.size).toBe(0);
    expect(store.forSlot('chat_side_panel')).toEqual([]);
  });

  // risk: policy — an unreadable list fails closed rather than keeping stale plugin UI.
  it('shows no contributions when the plugin list cannot be read', async() => {
    const ipc = new FakeIpc();
    ipc.rows = [plugin('com.a.on', { chat_side_panel: panel })];
    const store = new PluginContributionStore(ipc);
    store.start();
    await settle();
    ipc.failNext = true;
    ipc.emitChanged();
    await settle();
    expect(store.forSlot('chat_side_panel')).toEqual([]);
    expect(store.error.value).toContain('main unavailable');
  });

  // risk: data accuracy — only image data URLs reach <img src>; anything else falls back to the glyph.
  it('passes through only PNG/SVG image data URLs as icons', async() => {
    const ipc = new FakeIpc();
    ipc.rows = [
      plugin('com.icon.ok', { chat_header_action: header }, { iconDataUrl: 'data:image/svg+xml;base64,PHN2Zy8+' }),
      plugin('com.icon.bad', { chat_header_action: header }, { iconDataUrl: 'javascript:alert(1)' }),
      plugin('com.icon.html', { chat_header_action: header }, { iconDataUrl: 'data:text/html;base64,PHNjcmlwdD4=' }),
    ];
    const store = new PluginContributionStore(ipc);
    await store.refresh();
    const icons = Object.fromEntries(store.forSlot('chat_header_action').map(item => [item.pluginId, item.iconDataUrl]));
    expect(icons).toEqual({ 'com.icon.ok': 'data:image/svg+xml;base64,PHN2Zy8+', 'com.icon.bad': undefined, 'com.icon.html': undefined });
  });
});

describe('PluginSidebarController', () => {
  class FakeWindow {
    listeners = new Map<string, (event: Event) => void>();
    addEventListener(type: string, listener: (event: Event) => void) { this.listeners.set(type, listener) }
    removeEventListener(type: string) { this.listeners.delete(type) }
    open(detail: unknown) { this.listeners.get('sulla:open-extension-ui')?.({ detail } as unknown as Event) }
  }

  // risk: business logic — rail clicks open only active plugin pages, and a disabled plugin's pane closes.
  it('opens a plugin sidebar page from the rail event, ignores other extensions, and closes when the plugin is disabled', async() => {
    const ipc = new FakeIpc();
    ipc.rows = [plugin('com.side.bar', { sidebar_entry: { title: 'Board', entry: 'view.html' } })];
    const store = new PluginContributionStore(ipc);
    store.start();
    await settle();
    const events = new FakeWindow();
    const sidebar = new PluginSidebarController(store, events);
    sidebar.start();

    expect(sidebar.railItems.value).toEqual([expect.objectContaining({ extensionId: 'plugin:com.side.bar', label: 'Board', component: 'view.html' })]);
    events.open({ extensionId: 'function:some-ext', id: 'x' });
    expect(sidebar.openPluginId.value).toBeNull();
    events.open({ extensionId: 'plugin:com.not.installed' });
    expect(sidebar.openPluginId.value).toBeNull();
    events.open(sidebar.railItems.value[0]);
    expect(sidebar.openPluginId.value).toBe('com.side.bar');

    ipc.rows = [plugin('com.side.bar', { sidebar_entry: { title: 'Board', entry: 'view.html' } }, { enabled: false })];
    ipc.emitChanged();
    await settle();
    expect(sidebar.railItems.value).toEqual([]);
    expect(sidebar.openPluginId.value).toBeNull();
    sidebar.stop();
    expect(events.listeners.size).toBe(0);
  });
});
