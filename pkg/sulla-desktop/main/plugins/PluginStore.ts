// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

import semver from 'semver';

import { PluginError } from './PluginErrors';
import { PluginPackageTree } from './PluginPackageTree';
import { PluginPermissionHasher } from './PluginPermissionHasher';
import { PluginStateRepository, type PluginStateRecord } from './PluginStateRepository';

import type { PluginGrants, PluginInstallResult, PluginListItem } from '@pkg/shared/plugins/PluginHostIpc';
import { PLUGIN_ID_PATTERN, type PluginManifest } from '@pkg/shared/plugins/PluginManifest';
import type { PluginPermission } from '@pkg/shared/plugins/PluginPermissions';

/** Clears a plugin's `persist:sulla-plugin-<id>` session data and partition dir. Implemented by the sandbox PR. */
export interface PluginPartitionCleaner {
  clean(pluginId: string): Promise<void>;
}

export interface PluginStoreClock { now(): Date }

export interface PluginStoreInstallInput {
  manifest:  PluginManifest;
  /** Validated, extracted package directory. It is copied, never moved. */
  sourceDir: string;
  /** The consent recorded for this manifest's permission set. */
  grants:    PluginGrants;
}

export interface PluginLoadResult {
  manifest: PluginManifest;
  version:  string;
  dir:      string;
}

/**
 * Installed plugins on disk: `<root>/<id>/<version>/` (read-only), plus `state.json` through
 * PluginStateRepository. Keeps the previous version for rollback; mutations are serialized.
 */
export class PluginStore {
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly rootDir: string,
    private readonly partitions: PluginPartitionCleaner,
    private readonly state: PluginStateRepository = new PluginStateRepository(path.join(rootDir, 'state.json')),
    private readonly tree: PluginPackageTree = new PluginPackageTree(),
    private readonly hasher: PluginPermissionHasher = new PluginPermissionHasher(),
    private readonly clock: PluginStoreClock = { now: () => new Date() },
  ) {}

  versionDir(id: string, version: string): string {
    this.assertId(id);
    if (semver.valid(version) !== version) throw new PluginError('invalid_state', `Invalid plugin version "${ version }"`);
    return path.join(this.rootDir, id, version);
  }

  install(input: PluginStoreInstallInput): Promise<PluginInstallResult> {
    return this.exclusive(() => this.installNow(input));
  }

  async list(): Promise<PluginListItem[]> {
    const records = await this.state.all();
    return Object.entries(records).sort(([a], [b]) => a.localeCompare(b)).map(([id, record]) => this.toItem(id, record));
  }

  async get(id: string): Promise<PluginListItem | null> {
    const record = await this.state.get(id);
    return record ? this.toItem(id, record) : null;
  }

  setEnabled(id: string, enabled: boolean): Promise<PluginListItem> {
    return this.exclusive(async() => {
      const record = await this.require(id);
      if (enabled) {
        const failure = await this.integrityFailure(id, record);
        if (failure) {
          await this.state.put(id, { ...record, enabled: false, integrityError: failure });
          throw new PluginError('integrity_mismatch', failure);
        }
      }
      const next = { ...record, enabled, integrityError: enabled ? null : record.integrityError };
      await this.state.put(id, next);
      return this.toItem(id, next);
    });
  }

  /** Re-hashes the active version. A mismatch disables the plugin and records why; returns null then. */
  load(id: string): Promise<PluginLoadResult | null> {
    return this.exclusive(async() => {
      const record = await this.require(id);
      if (!record.enabled) return null;
      const failure = await this.integrityFailure(id, record);
      if (failure) {
        await this.state.put(id, { ...record, enabled: false, integrityError: failure });
        return null;
      }
      const version = record.versions[record.activeVersion];
      return { manifest: version.manifest, version: record.activeVersion, dir: this.versionDir(id, record.activeVersion) };
    });
  }

  async grants(id: string): Promise<PluginGrants | null> {
    return (await this.require(id)).grants;
  }

  revokePermission(id: string, permission: PluginPermission): Promise<PluginGrants | null> {
    return this.exclusive(async() => {
      const record = await this.require(id);
      if (!record.grants) return null;
      const grants = {
        ...record.grants,
        consentedPermissions: record.grants.consentedPermissions ?? [...record.grants.permissions],
        permissions: record.grants.permissions.filter(item => item !== permission),
      };
      await this.state.put(id, { ...record, grants });
      return grants;
    });
  }

  /** Restores only a grant that remains covered by the active version's original consent. */
  restorePermission(id: string, permission: PluginPermission): Promise<PluginGrants> {
    return this.exclusive(async() => {
      const record = await this.require(id);
      const active = record.versions[record.activeVersion];
      const grants = record.grants;
      const declared = active?.manifest.permissions.includes(permission) === true;
      const consented = grants?.consentedPermissions?.includes(permission) === true;
      if (!record.enabled || record.integrityError || !active || !grants || !declared || !consented
        || grants.permHash !== active.permHash || grants.permHash !== this.hasher.hash(active.manifest)) {
        throw new PluginError('permission_denied', 'Permission restore refused: this permission is not part of the active version’s stored consent.');
      }
      if (grants.permissions.includes(permission)) return grants;
      const restored = { ...grants, permissions: [...grants.permissions, permission] };
      await this.state.put(id, { ...record, grants: restored });
      return restored;
    });
  }

  /** Removes every installed version, the state entry (with its grants) and the session partition. */
  uninstall(id: string): Promise<void> {
    return this.exclusive(async() => {
      this.assertId(id);
      await this.require(id);
      await this.removeTree(path.join(this.rootDir, id));
      await this.state.remove(id);
      await this.partitions.clean(id);
    });
  }

  private async installNow({ manifest, sourceDir, grants }: PluginStoreInstallInput): Promise<PluginInstallResult> {
    const { id, version } = manifest;
    const target = this.versionDir(id, version);
    const existing = await this.state.get(id);
    if (existing?.activeVersion === version && existing.versions[version]) {
      return { id, version, alreadyInstalled: true, previousVersion: existing.previousVersion };
    }
    const permHash = this.hasher.hash(manifest);
    if (grants.permHash !== permHash) throw new PluginError('consent_mismatch', 'Plugin install refused: the consent does not match the manifest permissions.');

    const retained = existing?.versions[version];
    const treeHash = retained ? retained.treeHash : await this.copyReadOnly(sourceDir, target);
    if (retained && await this.tree.hash(target).catch(() => null) !== treeHash) {
      throw new PluginError('integrity_mismatch', `Plugin ${ id }@${ version } files changed since install.`);
    }

    const now = this.clock.now().toISOString();
    const previousVersion = existing ? existing.activeVersion : null;
    const versions: PluginStateRecord['versions'] = {
      [version]: retained ?? { manifest, treeHash, permHash, installedAt: now },
    };
    if (previousVersion && existing) versions[previousVersion] = existing.versions[previousVersion];
    await this.state.put(id, {
      enabled:        existing ? existing.enabled : true,
      activeVersion:  version,
      previousVersion,
      installedAt:    existing?.installedAt ?? now,
      grants:         {
        permHash,
        permissions: [...grants.permissions],
        consentedPermissions: [...(grants.consentedPermissions ?? grants.permissions)],
      },
      integrityError: null,
      versions,
    });
    for (const old of Object.keys(existing?.versions ?? {})) {
      if (!Object.hasOwn(versions, old)) await this.removeTree(this.versionDir(id, old));
    }
    return { id, version, alreadyInstalled: false, previousVersion };
  }

  /** Copies into a staging dir, hashes, marks read-only, then renames into place. Returns the tree hash. */
  private async copyReadOnly(sourceDir: string, target: string): Promise<string> {
    const { files } = await this.tree.list(sourceDir);
    const staging = path.join(path.dirname(target), `.staging-${ randomUUID() }`);
    try {
      for (const file of files) {
        const destination = path.join(staging, ...file.split('/'));
        await fs.promises.mkdir(path.dirname(destination), { recursive: true });
        await fs.promises.copyFile(path.join(sourceDir, ...file.split('/')), destination, fs.constants.COPYFILE_EXCL);
      }
      await fs.promises.mkdir(staging, { recursive: true });
      const treeHash = await this.tree.hash(staging);
      await this.removeTree(target);
      await this.setMode(staging, false);
      await fs.promises.rename(staging, target);
      return treeHash;
    } catch (error) {
      await this.removeTree(staging);
      throw error;
    }
  }

  private async integrityFailure(id: string, record: PluginStateRecord): Promise<string | null> {
    const version = record.versions[record.activeVersion];
    if (!version) return `Plugin ${ id } has no record of version ${ record.activeVersion }.`;
    const actual = await this.tree.hash(this.versionDir(id, record.activeVersion)).catch(() => null);
    return actual === version.treeHash ? null : `Plugin ${ id }@${ record.activeVersion } files were changed or removed after install; it was disabled.`;
  }

  /** Read-only: files 0444, dirs 0555. Writable (for deletion): dirs 0755, files 0644. */
  private async setMode(dir: string, writable: boolean): Promise<void> {
    if (writable) await fs.promises.chmod(dir, 0o755);
    for (const entry of await fs.promises.readdir(dir, { withFileTypes: true })) {
      const target = path.join(dir, entry.name);
      if (entry.isDirectory()) await this.setMode(target, writable);
      else if (entry.isFile()) await fs.promises.chmod(target, writable ? 0o644 : 0o444);
    }
    if (!writable) await fs.promises.chmod(dir, 0o555);
  }

  private async removeTree(dir: string): Promise<void> {
    const stat = await fs.promises.lstat(dir).catch(() => null);
    if (!stat) return;
    if (stat.isDirectory()) await this.setMode(dir, true);
    await fs.promises.rm(dir, { recursive: true, force: true });
  }

  private async require(id: string): Promise<PluginStateRecord> {
    this.assertId(id);
    const record = await this.state.get(id);
    if (!record) throw new PluginError('not_installed', `Plugin "${ id }" is not installed.`);
    return record;
  }

  private assertId(id: string): void {
    if (typeof id !== 'string' || !PLUGIN_ID_PATTERN.test(id)) throw new PluginError('invalid_state', `Invalid plugin id "${ String(id) }"`);
  }

  private toItem(id: string, record: PluginStateRecord): PluginListItem {
    const manifest = record.versions[record.activeVersion]?.manifest as PluginManifest;
    return {
      id,
      name:            manifest?.name ?? id,
      version:         record.activeVersion,
      enabled:         record.enabled,
      installedAt:     record.installedAt,
      previousVersion: record.previousVersion,
      manifest,
      grants:          record.grants,
      integrityError:  record.integrityError,
    };
  }

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.queue.then(work, work);
    this.queue = run.catch(() => undefined);
    return run;
  }
}
