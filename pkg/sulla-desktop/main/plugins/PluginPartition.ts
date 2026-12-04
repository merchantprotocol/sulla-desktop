// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'node:path';

import { PLUGIN_ID_PATTERN } from '@pkg/shared/plugins/PluginManifest';

/** The `sulla-plugin://` scheme plugin documents load from. */
export const PLUGIN_SCHEME = 'sulla-plugin';

/**
 * Naming rules for a plugin's persistent session partition. Pure and
 * stateless: the partition name is the only plugin identity main trusts, and
 * it is derived from the installed plugin id, never from anything a plugin sends.
 *
 * `persist:sulla-plugin-<id>` stores its data under `<userData>/Partitions/sulla-plugin-<id>`.
 */
export class PluginPartition {
  static readonly PREFIX = 'persist:sulla-plugin-';
  static readonly DIR_PREFIX = 'sulla-plugin-';

  /** `persist:sulla-plugin-<id>`; throws for an invalid id so a bad id can never name a shared partition. */
  static forPlugin(pluginId: string): string {
    if (!PluginPartition.isValidId(pluginId)) throw new Error(`invalid plugin id: ${ JSON.stringify(pluginId) }`);

    return `${ PluginPartition.PREFIX }${ pluginId }`;
  }

  /** The plugin id a partition name belongs to, or null when it isn't a plugin partition. */
  static pluginIdOf(partition: unknown): string | null {
    if (typeof partition !== 'string' || !partition.startsWith(PluginPartition.PREFIX)) return null;
    const id = partition.slice(PluginPartition.PREFIX.length);

    return PluginPartition.isValidId(id) ? id : null;
  }

  /** True for anything that names (or tries to name) a plugin partition, valid id or not. */
  static looksLikePluginPartition(partition: unknown): boolean {
    return typeof partition === 'string' && partition.toLowerCase().includes('sulla-plugin');
  }

  static isValidId(pluginId: unknown): pluginId is string {
    return typeof pluginId === 'string' && PLUGIN_ID_PATTERN.test(pluginId);
  }

  /** On-disk partition directory for a plugin. */
  static directory(userDataDir: string, pluginId: string): string {
    if (!PluginPartition.isValidId(pluginId)) throw new Error(`invalid plugin id: ${ JSON.stringify(pluginId) }`);

    return path.join(userDataDir, 'Partitions', `${ PluginPartition.DIR_PREFIX }${ pluginId }`);
  }

  /**
   * True when an IPC sender belongs to a plugin: its session persists under a
   * `Partitions/sulla-plugin-*` directory, or its document is a `sulla-plugin:` page.
   * Stateless so the IPC guard can use it before any plugin service exists.
   */
  static isPluginSender(event: unknown): boolean {
    const sender = (event as { sender?: { session?: { storagePath?: unknown }, getURL?: () => unknown } } | null)?.sender;
    if (!sender) return false;
    try {
      if (PluginPartition.isPluginStoragePath(sender.session?.storagePath)) return true;
      const frameUrl = (event as { senderFrame?: { url?: unknown } | null }).senderFrame?.url;

      return PluginPartition.isPluginUrl(frameUrl) || PluginPartition.isPluginUrl(sender.getURL?.());
    } catch {
      // A destroyed frame/contents: fall back to the session check alone.
      return PluginPartition.isPluginStoragePath(sender.session?.storagePath);
    }
  }

  static isPluginStoragePath(storagePath: unknown): boolean {
    if (typeof storagePath !== 'string' || !storagePath) return false;
    const base = path.basename(storagePath.replace(/[\\/]+$/, '')).toLowerCase();
    const parent = path.basename(path.dirname(storagePath.replace(/[\\/]+$/, '')));

    return parent === 'Partitions' && base.startsWith(PluginPartition.DIR_PREFIX);
  }

  static isPluginUrl(candidate: unknown): boolean {
    return typeof candidate === 'string' && candidate.toLowerCase().startsWith(`${ PLUGIN_SCHEME }:`);
  }
}
