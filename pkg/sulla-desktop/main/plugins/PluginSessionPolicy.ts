// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Session } from 'electron';

import { PluginNetworkPolicy, type PluginNetworkGrants } from './PluginNetworkPolicy';
import { PLUGIN_SCHEME } from './PluginPartition';
import { PluginProtocolHandler, type PluginVersionDirectory, type PluginVersionIntegrity } from './PluginProtocolHandler';
import { PrivateNetworkGuard } from './PrivateNetworkGuard';

export interface PluginSessionPolicyLogger {
  warn(message: string): void;
}

/** The slice of an Electron Session this policy configures (kept narrow so tests can fake it). */
export type PluginSessionLike = Pick<Session,
  'setPermissionRequestHandler' | 'setPermissionCheckHandler' | 'setDevicePermissionHandler'
  | 'on' | 'webRequest' | 'protocol' | 'resolveHost' | 'clearStorageData' | 'setSpellCheckerEnabled'>;

/**
 * Locks down one plugin's persistent session (`persist:sulla-plugin-<id>`):
 * - `sulla-plugin://` is registered on this session only and serves only this
 *   plugin's active version directory (other plugins' files are unreachable);
 * - every request is default-deny (own origin, data:/blob:, granted public https);
 * - every permission request and check is refused, downloads are cancelled.
 * Navigation, popups and webview preferences are pinned per guest by PluginWebviewGuard.
 */
export class PluginSessionPolicy {
  private installed = false;
  readonly network: PluginNetworkPolicy;
  readonly protocolHandler: PluginProtocolHandler;

  constructor(
    readonly pluginId: string,
    readonly session: PluginSessionLike,
    versions: PluginVersionDirectory,
    grants: PluginNetworkGrants,
    integrity: PluginVersionIntegrity,
    private readonly logger: PluginSessionPolicyLogger,
  ) {
    this.network = new PluginNetworkPolicy(pluginId, grants, new PrivateNetworkGuard(session));
    this.protocolHandler = new PluginProtocolHandler(pluginId, versions, grants, integrity);
  }

  install(): void {
    if (this.installed) return;
    this.installed = true;

    this.session.setPermissionRequestHandler((_contents, permission, callback) => {
      this.logger.warn(`[PluginSession:${ this.pluginId }] denied permission request "${ permission }"`);
      callback(false);
    });
    this.session.setPermissionCheckHandler(() => false);
    this.session.setDevicePermissionHandler?.(() => false);
    this.session.setSpellCheckerEnabled?.(false);
    this.session.on('will-download', (event) => {
      event.preventDefault();
      this.logger.warn(`[PluginSession:${ this.pluginId }] blocked a download`);
    });
    this.session.webRequest.onBeforeRequest({ urls: ['<all_urls>'] }, (details, callback) => {
      void this.network.shouldBlock(details.url)
        .then((cancel) => {
          if (cancel) this.logger.warn(`[PluginSession:${ this.pluginId }] blocked request to ${ this.describe(details.url) }`);
          callback({ cancel });
        })
        .catch(() => callback({ cancel: true }));
    });

    if (this.session.protocol.isProtocolHandled?.(PLUGIN_SCHEME)) this.session.protocol.unhandle(PLUGIN_SCHEME);
    this.session.protocol.handle(PLUGIN_SCHEME, request => this.protocolHandler.handle(request));
  }

  /** Origin only: never log paths or query strings a plugin might have put secrets in. */
  private describe(candidate: string): string {
    try {
      const url = new URL(candidate);

      return url.origin !== 'null' ? url.origin : `${ url.protocol }`;
    } catch {
      return '(invalid url)';
    }
  }
}
