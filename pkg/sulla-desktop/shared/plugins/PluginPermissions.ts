// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Plugin permission catalog (contract v1). Deny by default: a plugin may only use a
 * permission it declared in its manifest AND the user granted. Nothing else exists.
 */
export const PLUGIN_PERMISSIONS = [
  'chat.agents.read',
  'chat.results.read',
  'chat.decisions.read',
  'chat.files.read',
  'chat.artifacts.read',
  'chat.navigate',
  'storage',
  'network',
] as const;

export type PluginPermission = typeof PLUGIN_PERMISSIONS[number];

/** Capabilities every plugin has without a grant. They are never declared in a manifest. */
export const PLUGIN_UNGATED_CAPABILITIES = ['theme.read', 'host.info'] as const;

export type PluginUngatedCapability = typeof PLUGIN_UNGATED_CAPABILITIES[number];

/** Plugin-local key/value storage cap for the `storage` permission. */
export const PLUGIN_STORAGE_MAX_BYTES = 1024 * 1024;

export class PluginPermissionCatalog {
  private static readonly KNOWN: ReadonlySet<string> = new Set<string>(PLUGIN_PERMISSIONS);

  static isPermission(value: unknown): value is PluginPermission {
    return typeof value === 'string' && PluginPermissionCatalog.KNOWN.has(value);
  }

  /** Sorted, de-duplicated copy; the canonical order used for hashing and storage. */
  static normalize(permissions: readonly PluginPermission[]): PluginPermission[] {
    return [...new Set(permissions)].sort();
  }
}
