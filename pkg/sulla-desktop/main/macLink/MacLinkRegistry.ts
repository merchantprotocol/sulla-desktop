// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { MacLink } from './MacLinkContract';
import type { LinkUpgradeEndpoint } from './link/LinkRoute';
import { LoopbackMacLink } from './LoopbackMacLink';

export type MacLinkInstallListener = (link: MacLink) => void;

/** Process-wide access point. Epic A swaps the stub for the real link at startup. */
export class MacLinkRegistry {
  private static current: MacLink | undefined;
  private static installed: MacLink | undefined;
  private static upgradeEndpoint: LinkUpgradeEndpoint | undefined;
  private static readonly installListeners = new Set<MacLinkInstallListener>();

  static instance(): MacLink {
    if (!MacLinkRegistry.current) MacLinkRegistry.current = new LoopbackMacLink('local');
    return MacLinkRegistry.current;
  }

  /** Installs the real link and notifies every rebind hook so idle consumers pick it up immediately. */
  static install(link: MacLink): void {
    MacLinkRegistry.current = link;
    MacLinkRegistry.installed = link;
    for (const listener of [...MacLinkRegistry.installListeners]) MacLinkRegistry.notify(listener, link);
  }

  /**
   * Registers a rebind hook called on every install(). If a link was already
   * installed, the hook runs once right away, so registration order vs. startup
   * order never matters. Returns an unsubscribe function.
   */
  static onInstall(listener: MacLinkInstallListener): () => void {
    MacLinkRegistry.installListeners.add(listener);
    if (MacLinkRegistry.installed) MacLinkRegistry.notify(listener, MacLinkRegistry.installed);
    return () => { MacLinkRegistry.installListeners.delete(listener) };
  }

  /** Internal seam consumed by the dedicated MacLink WebSocket listener. */
  static installUpgradeEndpoint(endpoint: LinkUpgradeEndpoint | undefined): void {
    MacLinkRegistry.upgradeEndpoint = endpoint;
  }

  static linkUpgradeEndpoint(): LinkUpgradeEndpoint | undefined {
    return MacLinkRegistry.upgradeEndpoint;
  }

  private static notify(listener: MacLinkInstallListener, link: MacLink): void {
    try { listener(link) }
    catch (error) {
      console.warn('[MacLink] install listener failed:', error instanceof Error ? error.message : 'unknown error');
    }
  }
}
