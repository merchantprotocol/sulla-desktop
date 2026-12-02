// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PluginPermissionHasher } from './PluginPermissionHasher';
import { PluginError } from './PluginErrors';
import type { PluginBindingSnapshot, PluginViewBindingState } from './PluginViewRegistry';

import type { PluginGrants, PluginListItem } from '@pkg/shared/plugins/PluginHostIpc';
import type { PluginManifest } from '@pkg/shared/plugins/PluginManifest';
import { PluginPermissionCatalog, type PluginPermission } from '@pkg/shared/plugins/PluginPermissions';

/** The slice of PluginStore the permission service reads and writes. */
export interface PluginGrantStore {
  list(): Promise<PluginListItem[]>;
  get(id: string): Promise<PluginListItem | null>;
  /** Re-hashes the active version; disables the plugin (and returns null) on an integrity mismatch. */
  load(id: string): Promise<unknown>;
  revokePermission(id: string, permission: PluginPermission): Promise<PluginGrants | null>;
  restorePermission(id: string, permission: PluginPermission): Promise<PluginGrants>;
  versionDir(id: string, version: string): string;
}

/** What the rest of main may know about one runnable plugin. */
export interface PluginActiveEntry {
  readonly id:          string;
  readonly version:     string;
  readonly manifest:    PluginManifest;
  readonly dir:         string;
  /** Effective grants: consented for THIS version's permission hash AND declared by its manifest. */
  readonly permissions: ReadonlySet<PluginPermission>;
}

export type PluginRevokeListener = (pluginId: string, permission: PluginPermission) => void;
export type PluginStateListener = (pluginId: string) => void;

/**
 * Deny-by-default permission checks for plugins, enforced in main on every bridge call and push.
 * Grants are read from the plugin store for the ACTIVE version only and count only while the
 * stored consent hash equals that version's permission-set hash. A disabled, integrity-failed or
 * unknown plugin has no permissions at all.
 *
 * Checks are synchronous (the sandbox's network filter and protocol handler call them per request),
 * so the service keeps an in-memory view of the store. Every narrowing (revoke, disable, uninstall)
 * updates that view BEFORE persisting, so it applies immediately and fails closed if the write fails.
 */
export class PluginPermissionService implements PluginViewBindingState {
  private readonly active = new Map<string, PluginActiveEntry>();
  private readonly generations = new Map<string, number>();
  private readonly revokeListeners = new Set<PluginRevokeListener>();
  private readonly stateListeners = new Set<PluginStateListener>();

  constructor(
    private readonly store: PluginGrantStore,
    private readonly hasher: PluginPermissionHasher = new PluginPermissionHasher(),
  ) {}

  /** Reloads every plugin from the store (startup). Enabled plugins are integrity-checked first. */
  async refreshAll(): Promise<void> {
    const items = await this.store.list();
    const seen = new Set<string>();
    for (const item of items) {
      seen.add(item.id);
      await this.refresh(item.id);
    }
    for (const id of [...this.active.keys()]) {
      if (seen.has(id)) continue;
      this.bumpGeneration(id);
      if (this.active.delete(id)) this.emitState(id);
    }
  }

  /** Reloads one plugin (after install, enable or an integrity failure). */
  async refresh(id: string): Promise<void> {
    const generation = this.bumpGeneration(id);
    let item = await this.store.get(id);
    if (this.generation(id) !== generation) return;
    if (item?.enabled) {
      await this.store.load(id);
      if (this.generation(id) !== generation) return;
      item = await this.store.get(id);
      if (this.generation(id) !== generation) return;
    }
    const entry = item ? this.toEntry(item) : null;
    if (entry) this.active.set(id, entry);
    else this.active.delete(id);
    this.emitState(id);
  }

  /** Stops a plugin in memory right away (disable / uninstall), before the store is touched. */
  deactivate(id: string): void {
    this.bumpGeneration(id);
    if (this.active.delete(id)) this.emitState(id);
  }

  isActive(pluginId: string): boolean {
    return this.active.has(pluginId);
  }

  entry(pluginId: string): PluginActiveEntry | null {
    return this.active.get(pluginId) ?? null;
  }

  check(pluginId: string, permission: PluginPermission): boolean {
    return this.active.get(pluginId)?.permissions.has(permission) === true;
  }

  /** Changes whenever a plugin's effective permission state may have changed. */
  generation(pluginId: string): number {
    return this.generations.get(pluginId) ?? 0;
  }

  permissions(pluginId: string): PluginPermission[] {
    return PluginPermissionCatalog.normalize([...(this.active.get(pluginId)?.permissions ?? [])]);
  }

  /** Synchronous main-process binding fingerprint over the active version and effective grants. */
  current(pluginId: string): PluginBindingSnapshot | null {
    const entry = this.active.get(pluginId);
    if (!entry) return null;
    const permissions = this.permissions(pluginId);
    const origins = permissions.includes('network') ? entry.manifest.network.origins : [];
    return {
      activeVersion: entry.version,
      permissionHash: this.hasher.hash({ permissions, network: { origins } }),
    };
  }

  /** PR2 PluginNetworkGrants: declared https origins, only while `network` is granted. */
  allowedOrigins(pluginId: string): readonly string[] {
    const entry = this.active.get(pluginId);
    return entry?.permissions.has('network') ? [...entry.manifest.network.origins] : [];
  }

  /** PR2 PluginVersionDirectory: the active version dir of a runnable plugin, else null. */
  activeVersionDir(pluginId: string): string | null {
    return this.active.get(pluginId)?.dir ?? null;
  }

  /** Revokes one permission. Applies in memory first (next call denied), then persists. */
  async revoke(pluginId: string, permission: PluginPermission): Promise<PluginGrants | null> {
    if (!PluginPermissionCatalog.isPermission(permission)) throw new Error(`Unknown plugin permission "${ String(permission) }"`);
    this.bumpGeneration(pluginId);
    const entry = this.active.get(pluginId);
    if (entry?.permissions.has(permission)) {
      const permissions = new Set(entry.permissions);
      permissions.delete(permission);
      this.active.set(pluginId, { ...entry, permissions });
      this.emitRevoked(pluginId, permission);
    }
    return this.store.revokePermission(pluginId, permission);
  }

  /** Restores only a permission still declared and covered by this active version's stored consent. */
  async restore(pluginId: string, permission: PluginPermission): Promise<PluginGrants> {
    if (!PluginPermissionCatalog.isPermission(permission)) throw new PluginError('permission_denied', 'Permission restore refused.');
    const entry = this.active.get(pluginId);
    if (!entry || !entry.manifest.permissions.includes(permission)) {
      throw new PluginError('permission_denied', 'Permission restore refused: it is not declared by the active plugin version.');
    }
    const generation = this.bumpGeneration(pluginId);
    const grants = await this.store.restorePermission(pluginId, permission);
    const current = this.active.get(pluginId);
    if (this.generation(pluginId) !== generation || !current || current.version !== entry.version
      || !current.manifest.permissions.includes(permission)) {
      throw new PluginError('permission_denied', 'Permission restore refused: the active plugin version changed.');
    }
    const permissions = new Set(current.permissions);
    permissions.add(permission);
    this.active.set(pluginId, { ...current, permissions });
    this.emitState(pluginId);
    return grants;
  }

  onRevoked(listener: PluginRevokeListener): () => void {
    this.revokeListeners.add(listener);
    return () => { this.revokeListeners.delete(listener) };
  }

  /** Fires when a plugin was (re)loaded, deactivated or removed. */
  onStateChanged(listener: PluginStateListener): () => void {
    this.stateListeners.add(listener);
    return () => { this.stateListeners.delete(listener) };
  }

  private toEntry(item: PluginListItem): PluginActiveEntry | null {
    const { manifest, grants } = item;
    if (!item.enabled || item.integrityError || !manifest || manifest.version !== item.version) return null;
    const declared = new Set(manifest.permissions);
    const consented = grants && grants.permHash === this.hasher.hash(manifest) ? grants.permissions : [];
    const permissions = new Set(consented.filter(permission => PluginPermissionCatalog.isPermission(permission) && declared.has(permission)));
    return { id: item.id, version: item.version, manifest, dir: this.store.versionDir(item.id, item.version), permissions };
  }

  private bumpGeneration(id: string): number {
    const next = this.generation(id) + 1;
    this.generations.set(id, next);
    return next;
  }

  private emitRevoked(pluginId: string, permission: PluginPermission): void {
    for (const listener of [...this.revokeListeners]) listener(pluginId, permission);
  }

  private emitState(pluginId: string): void {
    for (const listener of [...this.stateListeners]) listener(pluginId);
  }
}
