// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { Event as ElectronEvent, WebContents, WebPreferences } from 'electron';

import { PLUGIN_SCHEME, PluginPartition } from './PluginPartition';
import type { PluginVersionDirectory } from './PluginProtocolHandler';
import type { PluginSessionPolicyLogger } from './PluginSessionPolicy';

/** Pinned for every plugin guest, whatever the embedding page asked for. */
export const PLUGIN_GUEST_WEB_PREFERENCES = Object.freeze({
  nodeIntegration:             false,
  nodeIntegrationInSubFrames:  false,
  nodeIntegrationInWorker:     false,
  contextIsolation:            true,
  sandbox:                     true,
  webSecurity:                 true,
  allowRunningInsecureContent: false,
  experimentalFeatures:        false,
  enableBlinkFeatures:         '',
  plugins:                     false,
  webviewTag:                  false,
  devTools:                    false,
  disableDialogs:              true,
  disablePopups:               true,
  navigateOnDragDrop:          false,
  safeDialogs:                 true,
  spellcheck:                  false,
});
const WEB_PREFERENCES_ATTRIBUTE = 'nodeIntegration=no,nodeIntegrationInSubFrames=no,nodeIntegrationInWorker=no,contextIsolation=yes,sandbox=yes,webSecurity=yes,disableDialogs=yes,disablePopups=yes,experimentalFeatures=no,plugins=no,webviewTag=no,devTools=no,navigateOnDragDrop=no';
/** Renderer-supplied webview attributes that are refused outright on a plugin guest. */
const FORBIDDEN_ATTRIBUTES = ['preload', 'nodeintegration', 'nodeintegrationinsubframes', 'allowpopups', 'disablewebsecurity', 'plugins', 'webpreferences'] as const;

/** Embedders and guests as this guard sees them (narrow so tests can fake them). */
export interface GuardedContents {
  readonly session: unknown;
  getType(): string;
  getURL(): string;
  on(event: string, listener: (...args: any[]) => void): unknown;
  setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' }): void;
  setWebRTCIPHandlingPolicy?(policy: 'disable_non_proxied_udp'): void;
  stop?(): void;
}

export interface PluginWebviewApp {
  on(event: 'web-contents-created', listener: (event: ElectronEvent, contents: GuardedContents) => void): unknown;
}

/** Plugin sessions, secured on demand; maps a guest session back to its plugin. */
export interface PluginSessionDirectory {
  policyFor(pluginId: string): { protocolHandler: { beginViewStart(): void } };
  pluginIdForSession(session: unknown): string | null;
}

/**
 * Pins every `<webview>` that targets a plugin (a `persist:sulla-plugin-*`
 * partition or a `sulla-plugin:` src). It must be embedded by Sulla's own
 * app page, load its own plugin's origin, and is forced to sandboxed,
 * context-isolated, node-free preferences with the main-chosen preload.
 * Renderer-supplied preload/nodeintegration/allowpopups reject the attach.
 * Webviews that have nothing to do with plugins are left alone.
 */
export class PluginWebviewGuard {
  private installed = false;
  private readonly protectedGuests = new WeakSet<object>();

  constructor(
    private readonly app: PluginWebviewApp,
    private readonly sessions: PluginSessionDirectory,
    private readonly versions: PluginVersionDirectory,
    private readonly preloadPath: string,
    private readonly logger: PluginSessionPolicyLogger,
  ) {}

  install(): void {
    if (this.installed) return;
    this.installed = true;
    this.app.on('web-contents-created', (_event, contents) => {
      contents.on('will-attach-webview', (event: ElectronEvent, preferences: WebPreferences, params: Record<string, string>) => {
        this.onWillAttachWebview(contents, event, preferences, params);
      });
      contents.on('did-attach-webview', (_event: ElectronEvent, guest: GuardedContents) => this.protectIfPluginGuest(guest));
      this.protectIfPluginGuest(contents);
    });
  }

  onWillAttachWebview(embedder: GuardedContents, event: ElectronEvent, preferences: WebPreferences, params: Record<string, string>): void {
    const requestedPartition = params.partition || (preferences as { partition?: string }).partition;
    const source = params.src || '';
    if (!PluginPartition.looksLikePluginPartition(requestedPartition) && !PluginPartition.isPluginUrl(source)) return;

    const pluginId = PluginPartition.pluginIdOf(requestedPartition);
    const failed = this.failedChecks(embedder, pluginId, source, preferences, params);
    if (failed.length > 0) {
      event.preventDefault();
      this.logger.warn(`[PluginWebviewGuard] rejected plugin webview; failed checks=${ JSON.stringify(failed) }`);
    }

    // Pin even when rejecting: nothing renderer-supplied survives.
    for (const attribute of FORBIDDEN_ATTRIBUTES) delete params[attribute];
    delete (preferences as { preload?: string }).preload;
    Object.assign(preferences, PLUGIN_GUEST_WEB_PREFERENCES);
    params.webpreferences = WEB_PREFERENCES_ATTRIBUTE;
    if (failed.length > 0 || !pluginId) return;

    this.sessions.policyFor(pluginId).protocolHandler.beginViewStart();
    Object.assign(preferences, { partition: PluginPartition.forPlugin(pluginId), preload: this.preloadPath });
    params.partition = PluginPartition.forPlugin(pluginId);
  }

  private failedChecks(embedder: GuardedContents, pluginId: string | null, source: string, preferences: WebPreferences, params: Record<string, string>): string[] {
    const failed: string[] = [];
    if (!this.isTrustedEmbedder(embedder)) failed.push('embedder');
    if (!pluginId) failed.push('partition');
    if (!pluginId || !this.isOwnPluginUrl(source, pluginId)) failed.push('source');
    else if (!this.versions.activeVersionDir(pluginId)) failed.push('inactive');
    for (const attribute of FORBIDDEN_ATTRIBUTES) {
      if (attribute !== 'webpreferences' && attribute in params) failed.push(attribute);
    }
    if (preferences.preload) failed.push('preload');
    if (preferences.nodeIntegration === true) failed.push('nodeIntegration');
    if (preferences.nodeIntegrationInSubFrames === true) failed.push('nodeIntegrationInSubFrames');
    if (preferences.contextIsolation === false) failed.push('contextIsolation');
    if (preferences.sandbox === false) failed.push('sandbox');
    if (preferences.webSecurity === false) failed.push('webSecurity');

    return failed;
  }

  /** Only Sulla's own top-level app page may embed a plugin; never a guest or another plugin. */
  private isTrustedEmbedder(embedder: GuardedContents): boolean {
    if (embedder.getType() !== 'window' || this.sessions.pluginIdForSession(embedder.session)) return false;
    try {
      const protocol = new URL(embedder.getURL()).protocol;

      return protocol === 'app:' || protocol === 'file:';
    } catch {
      return false;
    }
  }

  private isOwnPluginUrl(candidate: string, pluginId: string): boolean {
    try {
      const url = new URL(candidate);

      return url.protocol === `${ PLUGIN_SCHEME }:` && url.hostname === pluginId && !url.username && !url.password && !url.port;
    } catch {
      return false;
    }
  }

  /** Locks popups and navigation on a guest that runs in a plugin session. */
  private protectIfPluginGuest(contents: GuardedContents): void {
    if (this.protectedGuests.has(contents)) return;
    const pluginId = this.sessions.pluginIdForSession(contents.session);
    if (!pluginId) return;
    this.protectedGuests.add(contents);

    contents.setWebRTCIPHandlingPolicy?.('disable_non_proxied_udp');
    contents.setWindowOpenHandler(() => ({ action: 'deny' }));
    const keepOnOwnOrigin = (event: ElectronEvent, url: string) => {
      if (!this.isOwnPluginUrl(url, pluginId)) event.preventDefault();
    };
    contents.on('will-navigate', keepOnOwnOrigin);
    contents.on('will-redirect', keepOnOwnOrigin);
    contents.on('will-frame-navigate', (event: ElectronEvent & { url?: string }) => {
      if (!this.isOwnPluginUrl(String(event.url ?? ''), pluginId)) event.preventDefault();
    });
    contents.on('did-start-navigation', (details: { url?: string; isMainFrame?: boolean }, legacyUrl?: string, _inPlace?: boolean, legacyMainFrame?: boolean) => {
      const url = details?.url ?? legacyUrl ?? '';
      const isMainFrame = details?.isMainFrame ?? legacyMainFrame;
      if (isMainFrame && this.isOwnPluginUrl(url, pluginId)) this.sessions.policyFor(pluginId).protocolHandler.beginViewStart();
      else if (isMainFrame) contents.stop?.();
    });
    contents.on('will-attach-webview', (event: ElectronEvent) => event.preventDefault());
  }
}
