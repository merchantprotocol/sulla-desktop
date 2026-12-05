// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import path from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { PLUGIN_ID, PluginBridgeHarness, RecordingHost, THREAD_A } from './PluginBridgeHarness';

import { PluginIpcController, type PluginGuestCandidate, type PluginHostInvokeEvent } from '@pkg/main/plugins/PluginIpcController';
import { PluginLifecycleService } from '@pkg/main/plugins/PluginLifecycleService';

class FakeIpc {
  readonly handlers = new Map<string, (event: any, input: unknown) => Promise<unknown>>();
  handle(channel: string, listener: (event: any, input: unknown) => Promise<unknown>): void { this.handlers.set(channel, listener) }
  invoke(channel: string, event: PluginHostInvokeEvent, input: unknown): Promise<unknown> { return this.handlers.get(channel)!(event, input) }
}

let harness: PluginBridgeHarness;
afterEach(() => harness?.cleanup());

async function setup(extraFiles: Record<string, string> = {}, declared: any[] = ['chat.agents.read'], granted?: any[]) {
  harness = new PluginBridgeHarness();
  await harness.install(declared, granted, extraFiles);
  const ipc = new FakeIpc();
  const trustedHosts = new Set<unknown>();
  const guests = new Map<number, PluginGuestCandidate>();
  const binds: unknown[] = [];
  const views = Object.assign(Object.create(harness.registry), {
    bind: (input: any) => { binds.push(input); return harness.registry.bind(input) },
  });
  new PluginIpcController(ipc as any, {
    trust:       { isTrustedHost: event => trustedHosts.has(event.sender) },
    guests:      { fromId: id => guests.get(id) ?? null },
    views,
    hosts:       harness.hosts,
    events:      harness.events,
    permissions: harness.permissions,
    lifecycle:   harness.lifecycle,
    projection:  harness.projection,
  }).register();
  const host = new RecordingHost();
  trustedHosts.add(host);
  guests.set(7, { hostWebContents: host, getType: () => 'webview', isDestroyed: () => false });
  return { ipc, host, guests, trustedHosts, binds };
}

const bindPayload = { viewId: 'v1', pluginId: PLUGIN_ID, slot: 'chat_side_panel', threadId: THREAD_A, webContentsId: 7 };

describe('PluginIpcController bind-view', () => {
  // risk: permissions — only the page that embeds the guest can bind it to a chat
  it('refuses a bind from a trusted page that does not host that webview', async() => {
    const { ipc, trustedHosts, binds } = await setup();
    const otherWindow = new RecordingHost();
    trustedHosts.add(otherWindow);
    await expect(ipc.invoke('plugins:bind-view', { sender: otherWindow }, bindPayload)).rejects.toThrow(/not embedded by this page/);
    expect(binds).toEqual([]);
  });

  // risk: permissions — untrusted senders (plugin guests, tabs) can't call plugins:* at all
  it('refuses every channel from an untrusted sender', async() => {
    const { ipc, guests, binds } = await setup();
    const guest = new RecordingHost();
    guests.set(8, { hostWebContents: guest, getType: () => 'webview', isDestroyed: () => false });
    await expect(ipc.invoke('plugins:bind-view', { sender: guest }, { ...bindPayload, webContentsId: 8 })).rejects.toThrow(/Only the Desktop application/);
    await expect(ipc.invoke('plugins:grants-revoke', { sender: guest }, { id: PLUGIN_ID, permission: 'chat.agents.read' })).rejects.toThrow(/Only the Desktop application/);
    expect(binds).toEqual([]);
    expect(harness.permissions.check(PLUGIN_ID, 'chat.agents.read')).toBe(true);
  });

  it('binds a hosted plugin webview and requires webContentsId', async() => {
    const { ipc, host } = await setup();
    await expect(ipc.invoke('plugins:bind-view', { sender: host }, { ...bindPayload, webContentsId: undefined })).rejects.toThrow(/webContentsId/);
    await ipc.invoke('plugins:bind-view', { sender: host }, bindPayload);
    expect(harness.registry.list()).toEqual([{ viewId: 'v1', pluginId: PLUGIN_ID, slot: 'chat_side_panel', threadId: THREAD_A }]);
    expect(harness.hosts.get('v1')).toBe(host);
  });

  // risk: permissions — version and effective-grant fingerprints are trusted main-process state, never renderer input.
  it('derives binding version and permission hash in main', async() => {
    const { ipc, host, binds } = await setup();
    const expected = harness.permissions.current(PLUGIN_ID)!;
    await ipc.invoke('plugins:bind-view', { sender: host }, {
      ...bindPayload, activeVersion: '99.0.0', permissionHash: 'sha256:renderer-forged',
    });
    expect(binds[0]).toMatchObject(expected);
    expect(binds[0]).not.toMatchObject({ activeVersion: '99.0.0', permissionHash: 'sha256:renderer-forged' });
    const beforeRevoke = (binds[0] as any).permissionHash;
    await ipc.invoke('plugins:grants-revoke', { sender: host }, { id: PLUGIN_ID, permission: 'chat.agents.read' });
    expect(harness.permissions.current(PLUGIN_ID)?.permissionHash).not.toBe(beforeRevoke);
  });

  // risk: tenant isolation — Amendment 3 slot/thread rules
  it('requires a chat for the side panel and no chat for settings/sidebar views', async() => {
    const { ipc, host, binds } = await setup();
    await expect(ipc.invoke('plugins:bind-view', { sender: host }, { ...bindPayload, threadId: '' })).rejects.toThrow(/bound to a chat/);
    await expect(ipc.invoke('plugins:bind-view', { sender: host }, { ...bindPayload, slot: 'settings_page' })).rejects.toThrow(/threadId must be ''/);
    expect(binds).toEqual([]);
    await ipc.invoke('plugins:bind-view', { sender: host }, { ...bindPayload, slot: 'settings_page', threadId: '' });
    expect(harness.registry.list()[0]).toMatchObject({ slot: 'settings_page', threadId: '' });
  });

  it('refuses to bind a disabled plugin', async() => {
    const { ipc, host, binds } = await setup();
    await ipc.invoke('plugins:set-enabled', { sender: host }, { id: PLUGIN_ID, enabled: false });
    await expect(ipc.invoke('plugins:bind-view', { sender: host }, bindPayload)).rejects.toThrow(/not enabled/);
    expect(binds).toEqual([]);
  });

  it('lets only the binding page unbind a view', async() => {
    const { ipc, host, trustedHosts } = await setup();
    await ipc.invoke('plugins:bind-view', { sender: host }, bindPayload);
    const other = new RecordingHost();
    trustedHosts.add(other);
    await expect(ipc.invoke('plugins:unbind-view', { sender: other }, { viewId: 'v1' })).rejects.toThrow(/Only the page/);
    await ipc.invoke('plugins:unbind-view', { sender: host }, { viewId: 'v1' });
    expect(harness.registry.list()).toEqual([]);
  });
});

describe('PluginIpcController lifecycle', () => {
  // risk: permissions — disable closes all plugin guests before the disabled state is persisted.
  it('closes bound views before disabling the plugin', async() => {
    const { ipc, host } = await setup();
    await ipc.invoke('plugins:bind-view', { sender: host }, bindPayload);
    const order: string[] = [];
    const close = harness.registry.closePlugin.bind(harness.registry);
    const setEnabled = harness.store.setEnabled.bind(harness.store);
    vi.spyOn(harness.registry, 'closePlugin').mockImplementation((id, status) => { order.push('close'); close(id, status) });
    vi.spyOn(harness.store, 'setEnabled').mockImplementation(async(id, enabled) => {
      if (!enabled) order.push('disable');
      return setEnabled(id, enabled);
    });
    await ipc.invoke('plugins:set-enabled', { sender: host }, { id: PLUGIN_ID, enabled: false });
    expect(order.slice(0, 2)).toEqual(['close', 'disable']);
    expect(harness.registry.closed).toEqual([{ pluginId: PLUGIN_ID, status: 'disabled' }]);
  });

  // risk: permissions — an integrity failure immediately disables and closes every active plugin view.
  it('disables and closes the plugin when integrity failure is reported', async() => {
    await setup();
    harness.bindView('integrity-view', THREAD_A);
    await harness.lifecycle.reportIntegrityFailure(PLUGIN_ID);
    expect((await harness.store.get(PLUGIN_ID))?.enabled).toBe(false);
    expect(harness.permissions.isActive(PLUGIN_ID)).toBe(false);
    expect(harness.registry.closed).toEqual([{ pluginId: PLUGIN_ID, status: 'disabled' }]);
    expect(harness.notified).toEqual(['changed']);
  });

  // risk: permissions — update closes the previous renderer before replacing the active version.
  it('closes old views before installing a new version', async() => {
    await setup();
    harness.bindView('old-version-view', THREAD_A);
    const order: string[] = [];
    const installer = { preview: async() => { throw new Error('unused') }, install: async(_ticket: string, before?: (id: string) => void) => {
      before?.(PLUGIN_ID);
      order.push('install');
      const raw = harness.fixtures.manifest({ version: '2.0.0' });
      const files = harness.fixtures.files(raw);
      const manifest = harness.validator.validate(raw, new Set(Object.keys(files)));
      return harness.store.install({ manifest, sourceDir: harness.fixtures.writeDir(files), grants: { permHash: harness.hasher.hash(manifest), permissions: manifest.permissions } });
    } };
    const views = { closePlugin: (id: string, status?: any) => { order.push('close'); harness.registry.closePlugin(id, status) } };
    const lifecycle = new PluginLifecycleService(harness.store, installer, harness.permissions, views, { changed: () => undefined });
    await lifecycle.install('valid-ticket');
    expect(order).toEqual(['close', 'install']);
    expect(harness.registry.list()).toEqual([]);
    expect((await harness.store.get(PLUGIN_ID))?.version).toBe('2.0.0');
    expect(harness.permissions.current(PLUGIN_ID)?.activeVersion).toBe('2.0.0');
  });

  // risk: permissions — only a main-issued preview ticket authorizes installing the reviewed artifact.
  it('passes a preview ticket to install and refuses the former caller-supplied consent hash', async() => {
    const { ipc, host } = await setup();
    const install = vi.spyOn(harness.lifecycle, 'install').mockResolvedValue({
      id: PLUGIN_ID, version: '1.0.0', alreadyInstalled: false, previousVersion: null,
    });
    await ipc.invoke('plugins:install', { sender: host }, { ticketId: 'preview-ticket-1' });
    expect(install).toHaveBeenCalledWith('preview-ticket-1');
    await expect(ipc.invoke('plugins:install', { sender: host }, { templateId: 'tpl-1', consentPermHash: 'sha256:forged' })).rejects.toThrow(/ticketId/);
  });

  // risk: permissions — Undo can restore only a declared permission from the stored consent set.
  it('restores a previously consented grant and denies out-of-consent or inactive permissions', async() => {
    const { ipc, host } = await setup({}, ['chat.agents.read', 'chat.results.read'], ['chat.agents.read']);
    await ipc.invoke('plugins:grants-revoke', { sender: host }, { id: PLUGIN_ID, permission: 'chat.agents.read' });
    expect(harness.permissions.check(PLUGIN_ID, 'chat.agents.read')).toBe(false);

    await expect(ipc.invoke('plugins:grants-restore', { sender: host }, { id: PLUGIN_ID, permission: 'chat.results.read' }))
      .rejects.toMatchObject({ code: 'permission_denied' });
    const grants = await ipc.invoke('plugins:grants-restore', { sender: host }, { id: PLUGIN_ID, permission: 'chat.agents.read' }) as any;
    expect(grants.permissions).toEqual(['chat.agents.read']);
    expect(grants.consentedPermissions).toEqual(['chat.agents.read']);
    expect(grants).toEqual(await ipc.invoke('plugins:grants-get', { sender: host }, { id: PLUGIN_ID }));
    expect(harness.permissions.check(PLUGIN_ID, 'chat.agents.read')).toBe(true);

    await ipc.invoke('plugins:set-enabled', { sender: host }, { id: PLUGIN_ID, enabled: false });
    await expect(ipc.invoke('plugins:grants-restore', { sender: host }, { id: PLUGIN_ID, permission: 'chat.agents.read' }))
      .rejects.toMatchObject({ code: 'permission_denied' });
  });

  // risk: irreversible side effects — uninstall stops the plugin, closes views, removes its files and storage
  it('uninstall closes views, denies further calls and deletes the plugin folder including storage', async() => {
    const { ipc, host } = await setup();
    await ipc.invoke('plugins:bind-view', { sender: host }, bindPayload);
    await harness.storage.set(PLUGIN_ID, 'k', 1);
    await ipc.invoke('plugins:uninstall', { sender: host }, { id: PLUGIN_ID });
    expect(harness.registry.closed).toEqual([{ pluginId: PLUGIN_ID, status: 'disabled' }]);
    expect(harness.permissions.isActive(PLUGIN_ID)).toBe(false);
    expect(fs.existsSync(path.join(harness.root, PLUGIN_ID))).toBe(false);
    expect(await ipc.invoke('plugins:list', { sender: host }, undefined)).toEqual([]);
  });

  // risk: data accuracy — icon is returned only from an allowed, small file in the installed version
  it('lists the plugin icon as a data URL and refuses oversized icons', async() => {
    const { ipc, host } = await setup();
    const [item] = await ipc.invoke('plugins:list', { sender: host }, undefined) as any[];
    expect(item.iconDataUrl).toBe(`data:image/svg+xml;base64,${ Buffer.from('<svg/>').toString('base64') }`);
    harness.cleanup();

    const big = await setup({ 'icon.svg': `<svg>${ 'x'.repeat(64 * 1024) }</svg>` });
    const [bigItem] = await big.ipc.invoke('plugins:list', { sender: big.host }, undefined) as any[];
    expect(bigItem.iconDataUrl).toBeNull();
  });
});
