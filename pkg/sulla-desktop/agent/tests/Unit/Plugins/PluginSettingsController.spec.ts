/*
 * Sulla Desktop · https://sulladesktop.com
 * Copyright (c) 2025-2026 Merchant Protocol LLC.
 * SPDX-License-Identifier: GPL-2.0-or-later
 * "Sulla" is a trademark. See TRADEMARK.md.
 */
import { describe, expect, it } from 'vitest';

import { PluginSettingsController, type PluginSettingsIpc } from '@pkg/components/plugins/settings/PluginSettingsController';
import type { PluginGrantRestorePayload, PluginGrantRevokePayload, PluginGrants, PluginListItem, PluginSetEnabledPayload, PluginViewStatusEvent } from '@pkg/shared/plugins/PluginHostIpc';
import type { PluginPermission } from '@pkg/shared/plugins/PluginPermissions';

class PluginSettingsIpcProbe implements PluginSettingsIpc {
  rows: PluginListItem[] = [plugin()];
  readonly calls: { channel: string; input?: unknown }[] = [];
  private readonly statusListeners = new Set<(_event: unknown, status: PluginViewStatusEvent) => void>();

  on(channel: string, listener: (...args: any[]) => void): void {
    if (channel === 'plugins:view-status') this.statusListeners.add(listener as (_event: unknown, status: PluginViewStatusEvent) => void);
  }

  removeListener(channel: string, listener: (...args: any[]) => void): void {
    if (channel === 'plugins:view-status') this.statusListeners.delete(listener as (_event: unknown, status: PluginViewStatusEvent) => void);
  }

  emitStatus(status: PluginViewStatusEvent): void {
    for (const listener of [...this.statusListeners]) listener({}, status);
  }

  async invoke(channel: 'plugins:list'): Promise<PluginListItem[]>;
  async invoke(channel: 'plugins:set-enabled', input: PluginSetEnabledPayload): Promise<PluginListItem>;
  async invoke(channel: 'plugins:uninstall', input: { id: string }): Promise<void>;
  async invoke(channel: 'plugins:grants-get', input: { id: string }): Promise<PluginGrants | null>;
  async invoke(channel: 'plugins:grants-revoke', input: PluginGrantRevokePayload): Promise<PluginGrants | null>;
  async invoke(channel: 'plugins:grants-restore', input: PluginGrantRestorePayload): Promise<PluginGrants>;
  async invoke(channel: string, input?: any): Promise<any> {
    this.calls.push({ channel, input });
    const item = this.rows.find(row => row.id === input?.id);
    switch (channel) {
    case 'plugins:list': return [...this.rows];
    case 'plugins:set-enabled':
      if (!item) throw new Error('not found');
      item.enabled = input.enabled;
      return item;
    case 'plugins:uninstall':
      this.rows = this.rows.filter(row => row.id !== input.id);
      return;
    case 'plugins:grants-get': return item?.grants ?? null;
    case 'plugins:grants-revoke': {
      if (!item?.grants) return null;
      item.grants = { ...item.grants, permissions: item.grants.permissions.filter(permission => permission !== input.permission) };
      return item.grants;
    }
    case 'plugins:grants-restore': {
      if (!item?.grants || !item.manifest.permissions.includes(input.permission)) throw new Error('permission_denied');
      item.grants = { ...item.grants, permissions: [...item.grants.permissions, input.permission] };
      return item.grants;
    }
    default: throw new Error(`Unexpected channel ${ channel }`);
    }
  }
}

function plugin(): PluginListItem {
  return {
    id: 'com.example.plugin', name: 'Example plugin', version: '1.0.0', enabled: true, installedAt: '2026-12-01T00:00:00Z',
    previousVersion: null,
    manifest: {
      apiVersion: 'sulla-plugin/v1', id: 'com.example.plugin', name: 'Example plugin', version: '1.0.0',
      author: { name: 'Example publisher' }, sullaApi: '^1.0.0', permissions: ['chat.agents.read'], network: { origins: [] },
      contributions: { sidebar_entry: { title: 'Example', entry: 'index.html' } },
    },
    grants: { permHash: 'sha256:consented', permissions: ['chat.agents.read'] }, integrityError: null,
  };
}

describe('PluginSettingsController', () => {
  // risk: CRUD — uninstall must remove the plugin from the visible list and selection.
  it('removes an uninstalled plugin from the Settings list', async() => {
    const ipc = new PluginSettingsIpcProbe();
    const controller = new PluginSettingsController(ipc);
    await controller.refresh();
    controller.select('com.example.plugin');

    expect(await controller.uninstall('com.example.plugin')).toBe(true);
    expect(controller.plugins.value).toEqual([]);
    expect(controller.selectedPluginId.value).toBeNull();
    expect(ipc.calls.map(call => call.channel)).toContain('plugins:uninstall');
  });

  // risk: CRUD — disabling must hide the plugin immediately while main closes its running views.
  it('updates the enabled state optimistically and commits through the main lifecycle channel', async() => {
    const ipc = new PluginSettingsIpcProbe();
    const controller = new PluginSettingsController(ipc);
    await controller.refresh();
    let finish!: (value: PluginListItem) => void;
    const original = ipc.invoke.bind(ipc);
    ipc.invoke = ((channel: any, input: any) => {
      if (channel === 'plugins:set-enabled') {
        ipc.calls.push({ channel, input });
        return new Promise<PluginListItem>(resolve => { finish = resolve });
      }
      return original(channel, input);
    }) as PluginSettingsIpc['invoke'];

    const pending = controller.setEnabled('com.example.plugin', false);
    expect(controller.plugins.value[0].enabled).toBe(false);
    ipc.rows[0].enabled = false;
    finish(ipc.rows[0]);

    expect(await pending).toBe(true);
    expect(ipc.calls.some(call => call.channel === 'plugins:set-enabled')).toBe(true);
    expect(controller.plugins.value[0].enabled).toBe(false);
  });

  // risk: permissions — revocation is reflected immediately before the main-process roundtrip completes.
  it('reflects a per-permission revoke immediately and calls the main grant channel', async() => {
    const ipc = new PluginSettingsIpcProbe();
    const controller = new PluginSettingsController(ipc);
    await controller.refresh();
    let finish!: (value: PluginGrants) => void;
    const original = ipc.invoke.bind(ipc);
    ipc.invoke = ((channel: any, input: any) => {
      if (channel === 'plugins:grants-revoke') {
        ipc.calls.push({ channel, input });
        return new Promise(resolve => { finish = resolve });
      }
      return original(channel, input);
    }) as PluginSettingsIpc['invoke'];

    const pending = controller.revoke('com.example.plugin', 'chat.agents.read');
    expect(controller.isGranted(controller.plugins.value[0], 'chat.agents.read')).toBe(false);
    finish({ permHash: 'sha256:consented', permissions: [] });
    expect(await pending).toBe(true);
    expect(ipc.calls.some(call => call.channel === 'plugins:grants-revoke')).toBe(true);
  });

  // risk: permissions — the renderer cannot restore a permission absent from the installed manifest.
  it('refuses a restore request for a permission the active manifest does not declare', async() => {
    const ipc = new PluginSettingsIpcProbe();
    const controller = new PluginSettingsController(ipc);
    await controller.refresh();
    controller.plugins.value[0].grants = { permHash: 'sha256:consented', permissions: [] };

    expect(await controller.restore('com.example.plugin', 'network' as PluginPermission)).toBe(false);
    expect(ipc.calls.some(call => call.channel === 'plugins:grants-restore')).toBe(false);
  });

  // risk: permissions — a main-process rejection must not make a revoked permission look granted.
  it('keeps a permission revoked when the main restore channel rejects it', async() => {
    const ipc = new PluginSettingsIpcProbe();
    const controller = new PluginSettingsController(ipc);
    await controller.refresh();
    await controller.revoke('com.example.plugin', 'chat.agents.read');
    const original = ipc.invoke.bind(ipc);
    ipc.invoke = ((channel: any, input: any) => {
      if (channel === 'plugins:grants-restore') {
        ipc.calls.push({ channel, input });
        return Promise.reject(new Error('permission_denied'));
      }
      return original(channel, input);
    }) as PluginSettingsIpc['invoke'];

    expect(await controller.restore('com.example.plugin', 'chat.agents.read')).toBe(false);
    expect(controller.isGranted(controller.plugins.value[0], 'chat.agents.read')).toBe(false);
    expect(controller.error.value).toBe('permission_denied');
  });

  it('routes view-status events to visible failure state and clears recovered views', () => {
    const ipc = new PluginSettingsIpcProbe();
    const controller = new PluginSettingsController(ipc);
    controller.start();
    const failed = { viewId: 'view-1', pluginId: 'com.example.plugin', status: 'unresponsive' } as PluginViewStatusEvent;
    ipc.emitStatus(failed);
    expect(controller.statusFor('com.example.plugin')).toBe('unresponsive');
    ipc.emitStatus({ ...failed, status: 'ok' });
    expect(controller.statusFor('com.example.plugin')).toBeNull();
    controller.stop();
  });
});
