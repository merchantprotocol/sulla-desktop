// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/** The trusted app page that embeds a plugin view (the `plugins:bind-view` sender). */
export interface PluginHostPage {
  isDestroyed(): boolean;
  send(channel: string, payload: unknown): void;
}

/**
 * Remembers which trusted host page bound each view, so main can send `plugin-host:navigate`
 * only to that view's own host and accept `plugins:unbind-view` only from it.
 */
export class PluginViewHosts {
  private readonly hosts = new Map<string, PluginHostPage>();

  set(viewId: string, host: PluginHostPage): void {
    this.hosts.set(viewId, host);
  }

  get(viewId: string): PluginHostPage | null {
    const host = this.hosts.get(viewId);
    if (!host) return null;
    if (host.isDestroyed()) {
      this.hosts.delete(viewId);
      return null;
    }
    return host;
  }

  delete(viewId: string): void {
    this.hosts.delete(viewId);
  }

  /** Views bound by a host page (used when that page goes away). */
  viewsOf(host: PluginHostPage): string[] {
    return [...this.hosts.entries()].filter(([, page]) => page === host).map(([viewId]) => viewId);
  }

  retain(liveViewIds: ReadonlySet<string>): void {
    for (const viewId of [...this.hosts.keys()]) if (!liveViewIds.has(viewId)) this.hosts.delete(viewId);
  }
}
