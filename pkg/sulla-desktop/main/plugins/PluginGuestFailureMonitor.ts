// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PluginSessionPolicyLogger } from './PluginSessionPolicy';

type Listener = (...args: any[]) => void;

interface PluginGuestEventSource {
  on(event: string, listener: Listener): unknown;
  removeListener(event: string, listener: Listener): unknown;
}

/** Reports ordinary plugin failures once while keeping the isolated guest alive. */
export class PluginGuestFailureMonitor {
  private reported = false;

  constructor(
    private readonly guest: PluginGuestEventSource,
    private readonly pluginId: string,
    private readonly viewId: string,
    private readonly logger: PluginSessionPolicyLogger,
    private readonly report: () => void,
  ) {}

  attach(): () => void {
    const onLoadFailure: Listener = (...args) => this.onLoadFailure(...args);
    const onPreloadError: Listener = () => this.onPreloadError();
    const onConsoleMessage: Listener = (...args) => this.onConsoleMessage(...args);
    this.guest.on('did-fail-load', onLoadFailure);
    this.guest.on('preload-error', onPreloadError);
    this.guest.on('console-message', onConsoleMessage);

    return () => {
      this.guest.removeListener('did-fail-load', onLoadFailure);
      this.guest.removeListener('preload-error', onPreloadError);
      this.guest.removeListener('console-message', onConsoleMessage);
    };
  }

  private onLoadFailure(...args: unknown[]): void {
    if (args[1] === -3 || args[4] !== true) return;
    this.reportOnce('main-frame load failure');
  }

  private onPreloadError(): void {
    this.reportOnce('preload error');
  }
  private onConsoleMessage(...args: unknown[]): void {
    const details = typeof args[1] === 'object' && args[1] !== null
      ? args[1] as { level?: unknown; message?: unknown }
      : null;
    const level = details?.level ?? args[1];
    const message = details?.message ?? args[2];
    if ((level !== 'error' && level !== 3) || typeof message !== 'string' || !message.startsWith('Uncaught')) return;
    this.reportOnce('uncaught guest exception');
  }
  private reportOnce(source: string): void {
    if (this.reported) return;
    this.reported = true;
    this.logger.warn(`[PluginViewRegistry] ${ this.pluginId } ${ source }; marking view ${ this.viewId } errored`);
    this.report();
  }
}
