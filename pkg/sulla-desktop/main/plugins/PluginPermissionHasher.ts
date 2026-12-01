// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { createHash } from 'node:crypto';

import type { PluginManifest } from '@pkg/shared/plugins/PluginManifest';
import { PluginPermissionCatalog } from '@pkg/shared/plugins/PluginPermissions';

/**
 * Permission-set hash a user consents to. It covers the permissions AND the declared network
 * origins (both widen what a plugin can reach), order-insensitive. An update that changes
 * either produces a new hash, so it needs a fresh consent.
 */
export class PluginPermissionHasher {
  hash(manifest: Pick<PluginManifest, 'permissions' | 'network'>): string {
    const canonical = JSON.stringify({
      network:     [...new Set(manifest.network?.origins ?? [])].sort(),
      permissions: PluginPermissionCatalog.normalize(manifest.permissions),
    });
    return `sha256:${ createHash('sha256').update(canonical).digest('hex') }`;
  }
}
