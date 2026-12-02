// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PluginIconReader } from './PluginIconReader';
import type { PluginPermissionService } from './PluginPermissionService';

import type {
  PluginGrants, PluginInstallPreview, PluginInstallResult, PluginListItem, PluginViewStatus,
} from '@pkg/shared/plugins/PluginHostIpc';
import { PluginPermissionCatalog, type PluginPermission } from '@pkg/shared/plugins/PluginPermissions';

/** The slice of PluginStore lifecycle actions use. */
export interface PluginLifecycleStore {
  list(): Promise<PluginListItem[]>;
  get(id: string): Promise<PluginListItem | null>;
  setEnabled(id: string, enabled: boolean): Promise<PluginListItem>;
  uninstall(id: string): Promise<void>;
  grants(id: string): Promise<PluginGrants | null>;
  versionDir(id: string, version: string): string;
}

export interface PluginInstallPort {
  preview(templateId: string): Promise<PluginInstallPreview>;
  install(ticketId: string, beforeVersionChange?: (pluginId: string) => void): Promise<PluginInstallResult>;
}

/** Closes every open view of a plugin (PR2 PluginViewRegistry.closePlugin). */
export interface PluginViewCloser {
  closePlugin(pluginId: string, status?: PluginViewStatus): void;
}

/** Tells trusted host pages that the installed plugin set changed (`plugins:changed`). */
export interface PluginChangeNotifier {
  changed(): void;
}

/**
 * Install, enable/disable, uninstall and revoke, in the order that keeps a plugin from running
 * a moment longer than allowed: stop it in memory and close its views first, then persist.
 */
export class PluginLifecycleService {
  constructor(
    private readonly store: PluginLifecycleStore,
    private readonly installer: PluginInstallPort,
    private readonly permissions: PluginPermissionService,
    private readonly views: PluginViewCloser,
    private readonly notifier: PluginChangeNotifier,
    private readonly icons: PluginIconReader = new PluginIconReader(),
  ) {}

  async list(): Promise<PluginListItem[]> {
    const items = await this.store.list();
    return Promise.all(items.map(async item => ({ ...item, iconDataUrl: await this.icon(item) })));
  }

  async setEnabled(id: string, enabled: boolean): Promise<PluginListItem> {
    if (typeof enabled !== 'boolean') throw new Error('enabled must be true or false.');
    if (!enabled) this.stop(id);
    try {
      return await this.store.setEnabled(id, enabled);
    } finally {
      await this.permissions.refresh(id).catch(() => this.permissions.deactivate(id));
      this.notifier.changed();
    }
  }

  async uninstall(id: string): Promise<void> {
    this.stop(id);
    try {
      await this.store.uninstall(id);
    } finally {
      await this.permissions.refresh(id).catch(() => this.permissions.deactivate(id));
      this.notifier.changed();
    }
  }

  /** Closes and disables a plugin after its fresh integrity check fails. */
  async reportIntegrityFailure(id: string): Promise<void> {
    this.stop(id);
    await this.store.setEnabled(id, false).catch(() => undefined);
    await this.permissions.refresh(id).catch(() => this.permissions.deactivate(id));
    this.notifier.changed();
  }

  grants(id: string): Promise<PluginGrants | null> {
    return this.store.grants(id);
  }

  async revoke(id: string, permission: PluginPermission): Promise<PluginGrants | null> {
    if (!PluginPermissionCatalog.isPermission(permission)) throw new Error('Unknown plugin permission.');
    try {
      return await this.permissions.revoke(id, permission);
    } finally {
      this.notifier.changed();
    }
  }

  async restore(id: string, permission: PluginPermission): Promise<PluginGrants> {
    try {
      return await this.permissions.restore(id, permission);
    } finally {
      this.notifier.changed();
    }
  }

  preview(templateId: string): Promise<PluginInstallPreview> {
    return this.installer.preview(templateId);
  }

  async install(ticketId: string): Promise<PluginInstallResult> {
    let stoppedId: string | null = null;
    try {
      const result = await this.installer.install(ticketId, id => { stoppedId = id; this.stop(id) });
      await this.permissions.refresh(result.id);
      this.notifier.changed();
      return result;
    } catch (error) {
      if (stoppedId) {
        await this.permissions.refresh(stoppedId).catch(() => this.permissions.deactivate(stoppedId!));
        this.notifier.changed();
      }
      throw error;
    }
  }

  private stop(id: string): void {
    this.views.closePlugin(id, 'disabled');
    this.permissions.deactivate(id);
  }

  private async icon(item: PluginListItem): Promise<string | null> {
    if (item.integrityError || !item.manifest) return null;
    try {
      return await this.icons.read(this.store.versionDir(item.id, item.version), this.icons.iconPath(item.manifest));
    } catch { return null }
  }
}
