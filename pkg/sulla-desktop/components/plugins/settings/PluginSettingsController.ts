// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ref } from 'vue';

import type {
  PluginGrantRevokePayload, PluginGrants, PluginListItem, PluginSetEnabledPayload, PluginViewStatusEvent,
} from '@pkg/shared/plugins/PluginHostIpc';
import type { PluginPermission } from '@pkg/shared/plugins/PluginPermissions';

export type PluginListItemWithIcon = PluginListItem & { iconDataUrl?: string | null };

/** Narrow host-IPC port; the restore channel is supplied by the PR3 Amendment 4 fix round. */
export interface PluginSettingsIpc {
  invoke(channel: 'plugins:list'): Promise<PluginListItemWithIcon[]>;
  invoke(channel: 'plugins:set-enabled', input: PluginSetEnabledPayload): Promise<PluginListItemWithIcon>;
  invoke(channel: 'plugins:uninstall', input: { id: string }): Promise<void>;
  invoke(channel: 'plugins:grants-get', input: { id: string }): Promise<PluginGrants | null>;
  invoke(channel: 'plugins:grants-revoke', input: PluginGrantRevokePayload): Promise<PluginGrants | null>;
  invoke(channel: 'plugins:grants-restore', input: PluginGrantRevokePayload): Promise<PluginGrants | null>;
  on(channel: 'plugins:changed', listener: () => void): unknown;
  on(channel: 'plugins:view-status', listener: (event: unknown, status: PluginViewStatusEvent) => void): unknown;
  removeListener(channel: 'plugins:changed', listener: () => void): unknown;
  removeListener(channel: 'plugins:view-status', listener: (event: unknown, status: PluginViewStatusEvent) => void): unknown;
}

/** Settings view model for plugin lifecycle and permission controls. Main remains authoritative. */
export class PluginSettingsController {
  readonly plugins = ref<PluginListItemWithIcon[]>([]);
  readonly selectedPluginId = ref<string | null>(null);
  readonly viewStatuses = ref<PluginViewStatusEvent[]>([]);
  readonly busyPluginIds = ref<Set<string>>(new Set());
  readonly loading = ref(false);
  readonly error = ref('');

  private started = false;
  private generation = 0;

  constructor(private readonly ipc: PluginSettingsIpc) {}

  start(): void {
    if (this.started) return;
    this.started = true;
    this.ipc.on('plugins:changed', this.onPluginsChanged);
    this.ipc.on('plugins:view-status', this.onViewStatus);
    void this.refresh();
  }

  stop(): void {
    if (!this.started) return;
    this.started = false;
    this.generation++;
    this.ipc.removeListener('plugins:changed', this.onPluginsChanged);
    this.ipc.removeListener('plugins:view-status', this.onViewStatus);
  }

  async refresh(): Promise<void> {
    const generation = ++this.generation;
    this.loading.value = true;
    try {
      const rows = await this.ipc.invoke('plugins:list');
      if (generation !== this.generation) return;
      this.plugins.value = Array.isArray(rows) ? rows : [];
      if (this.selectedPluginId.value && !this.plugins.value.some(plugin => plugin.id === this.selectedPluginId.value)) {
        this.selectedPluginId.value = null;
      }
      this.error.value = '';
    } catch (error) {
      if (generation !== this.generation) return;
      this.plugins.value = [];
      this.error.value = this.message(error, 'Could not load installed plugins.');
    } finally {
      if (generation === this.generation) this.loading.value = false;
    }
  }

  select(pluginId: string | null): void {
    this.selectedPluginId.value = pluginId && this.plugins.value.some(plugin => plugin.id === pluginId) ? pluginId : null;
    this.error.value = '';
  }

  isBusy(pluginId: string): boolean {
    return this.busyPluginIds.value.has(pluginId);
  }

  isGranted(plugin: PluginListItem, permission: PluginPermission): boolean {
    return plugin.grants?.permissions.includes(permission) === true;
  }

  canRestore(plugin: PluginListItem, permission: PluginPermission): boolean {
    // The active hash and original consent set are verified in main before restoration.
    return Boolean(plugin.grants?.permHash && plugin.manifest.permissions.includes(permission) && !this.isGranted(plugin, permission));
  }

  statusFor(pluginId: string): PluginViewStatusEvent['status'] | null {
    const current = [...this.viewStatuses.value].reverse().find(item => item.pluginId === pluginId && item.status !== 'ok' && item.status !== 'disabled');
    return current?.status ?? null;
  }

  async setEnabled(pluginId: string, enabled: boolean): Promise<boolean> {
    const plugin = this.plugins.value.find(item => item.id === pluginId);
    if (!plugin || typeof enabled !== 'boolean') return false;
    this.patch(pluginId, item => ({ ...item, enabled }));
    return this.run(pluginId, async() => {
      await this.ipc.invoke('plugins:set-enabled', { id: pluginId, enabled });
      await this.refresh();
    });
  }

  async loadGrants(pluginId: string): Promise<PluginGrants | null> {
    const grants = await this.ipc.invoke('plugins:grants-get', { id: pluginId });
    this.patch(pluginId, item => ({ ...item, grants }));
    return grants;
  }

  async revoke(pluginId: string, permission: PluginPermission): Promise<boolean> {
    const plugin = this.plugins.value.find(item => item.id === pluginId);
    if (!plugin?.manifest.permissions.includes(permission) || !this.isGranted(plugin, permission)) return false;
    // Reflect the revocation immediately in Settings while main closes subscriptions and
    // persists the change; main has already made the next plugin call fail closed.
    this.patch(pluginId, item => ({
      ...item,
      grants: item.grants ? { ...item.grants, permissions: item.grants.permissions.filter(value => value !== permission) } : null,
    }));
    return this.run(pluginId, async() => {
      const grants = await this.ipc.invoke('plugins:grants-revoke', { id: pluginId, permission });
      this.patch(pluginId, item => ({ ...item, grants }));
    });
  }

  async restore(pluginId: string, permission: PluginPermission): Promise<boolean> {
    const plugin = this.plugins.value.find(item => item.id === pluginId);
    if (!plugin || !this.canRestore(plugin, permission)) return false;
    return this.run(pluginId, async() => {
      const grants = await this.ipc.invoke('plugins:grants-restore', { id: pluginId, permission });
      this.patch(pluginId, item => ({ ...item, grants }));
    });
  }

  async uninstall(pluginId: string): Promise<boolean> {
    if (!this.plugins.value.some(item => item.id === pluginId)) return false;
    const completed = await this.run(pluginId, async() => {
      await this.ipc.invoke('plugins:uninstall', { id: pluginId });
      this.plugins.value = this.plugins.value.filter(item => item.id !== pluginId);
      if (this.selectedPluginId.value === pluginId) this.selectedPluginId.value = null;
    });
    if (completed) await this.refresh();
    return completed;
  }

  private async run(pluginId: string, work: () => Promise<void>): Promise<boolean> {
    this.setBusy(pluginId, true);
    this.error.value = '';
    try { await work(); return true }
    catch (error) {
      await this.refresh();
      this.error.value = this.message(error, 'Plugin settings could not be saved.');
      return false;
    }
    finally { this.setBusy(pluginId, false) }
  }

  private patch(pluginId: string, update: (plugin: PluginListItemWithIcon) => PluginListItemWithIcon): void {
    this.plugins.value = this.plugins.value.map(plugin => plugin.id === pluginId ? update(plugin) : plugin);
  }

  private setBusy(pluginId: string, busy: boolean): void {
    const next = new Set(this.busyPluginIds.value);
    if (busy) next.add(pluginId); else next.delete(pluginId);
    this.busyPluginIds.value = next;
  }

  private message(error: unknown, fallback: string): string {
    return error instanceof Error && error.message ? error.message : fallback;
  }

  private readonly onPluginsChanged = (): void => { void this.refresh() };

  private readonly onViewStatus = (_event: unknown, status: PluginViewStatusEvent): void => {
    if (!status || typeof status.pluginId !== 'string' || typeof status.viewId !== 'string') return;
    const others = this.viewStatuses.value.filter(item => item.viewId !== status.viewId);
    if (status.status !== 'ok' && status.status !== 'disabled') others.push(status);
    this.viewStatuses.value = others;
  };
}
