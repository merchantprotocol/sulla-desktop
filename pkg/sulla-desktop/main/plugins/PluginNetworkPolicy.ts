// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { PLUGIN_SCHEME } from './PluginPartition';
import type { PrivateNetworkGuard } from './PrivateNetworkGuard';

/**
 * The https origins a plugin may reach right now: those its installed manifest
 * declares under `network.origins` AND the user granted (the `network`
 * permission). Implemented by the permission service; read on every request so
 * a revoke applies to the very next request.
 */
export interface PluginNetworkGrants {
  allowedOrigins(pluginId: string): readonly string[];
}

/**
 * Default-deny request filter for one plugin's session. Allowed: its own
 * `sulla-plugin://<id>/` files, in-document `data:`/`blob:` URLs, and https
 * requests to a granted origin that does not resolve to a private network.
 * Everything else (http, ws, file, app, other plugins, private hosts) is refused.
 */
export class PluginNetworkPolicy {
  constructor(
    private readonly pluginId: string,
    private readonly grants: PluginNetworkGrants,
    private readonly privateNetworks: PrivateNetworkGuard,
  ) {}

  async shouldBlock(candidate: string): Promise<boolean> {
    let url: URL;
    try {
      url = new URL(candidate);
    } catch {
      return true;
    }

    if (url.protocol === `${ PLUGIN_SCHEME }:`) return url.hostname !== this.pluginId;
    if (url.protocol === 'data:' || url.protocol === 'blob:') return false;
    if (url.protocol !== 'https:' || url.username || url.password) return true;
    if (!this.isGrantedOrigin(url.origin)) return true;

    return this.privateNetworks.isPrivateHost(url.hostname);
  }

  private isGrantedOrigin(origin: string): boolean {
    let granted: readonly string[];
    try {
      granted = this.grants.allowedOrigins(this.pluginId);
    } catch {
      return false;
    }

    return granted.some(entry => this.normalizeOrigin(entry) === origin);
  }

  private normalizeOrigin(entry: string): string | null {
    try {
      const url = new URL(entry);
      if (url.protocol !== 'https:' || url.username || url.password) return null;

      return url.origin;
    } catch {
      return null;
    }
  }
}
