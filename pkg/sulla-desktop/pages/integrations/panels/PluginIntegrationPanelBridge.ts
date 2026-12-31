// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { IntegrationPanelSettingsRef } from '@pkg/agent/extensions/IntegrationPanelSettingsStore';

export interface PanelBridgeIpc { invoke(channel: string, ...args: any[]): Promise<any> }
export interface PanelBridgeTarget { postMessage(message: unknown, targetOrigin: string): void }
export interface PluginIntegrationPanelBridgeMessage {
  source: unknown;
  data:   unknown;
}

export interface PluginIntegrationPanelBridgeOptions {
  /** The panel's registered identity, from the page, never from the frame. */
  ref:         () => IntegrationPanelSettingsRef;
  /** The sandboxed frame's transport target; messages from anything else are ignored. */
  frameWindow: () => (PanelBridgeTarget & object) | null | undefined;
  ipc:         PanelBridgeIpc;
  onResize:    (height: number) => void;
}

/**
 * The only channel between a sandboxed plugin panel and Sulla. It accepts messages from this
 * panel's own sandboxed iframe, relayed by its isolated webview shell, and offers exactly three things: resize, read this panel's settings, and
 * write this panel's settings. The storage key is fixed by the main process from `ref`, so the
 * plugin can't name another key, reach the vault or call any other IPC.
 *
 * Frame -> parent: `{type:'sulla-integration-panel:get-settings'}`,
 *                  `{type:'sulla-integration-panel:set-settings', values:{...}}`,
 *                  `{type:'sulla-integration-panel:resize', height}`.
 * Parent -> frame: `{type:'sulla-integration-panel:settings', values}` on success, or
 *                  `{type:'sulla-integration-panel:settings-error', error}`.
 */
export class PluginIntegrationPanelBridge {
  static readonly PREFIX = 'sulla-integration-panel:';

  constructor(private readonly options: PluginIntegrationPanelBridgeOptions) {}

  /** Returns a promise only for settings requests, so callers and tests can await the reply. */
  handle(event: PluginIntegrationPanelBridgeMessage): Promise<void> | void {
    const target = this.options.frameWindow();
    if (!target || event.source !== target) return;
    const data = event.data as { type?: unknown; height?: unknown; values?: unknown } | null;
    const type = typeof data?.type === 'string' ? data.type : '';
    if (type === `${ PluginIntegrationPanelBridge.PREFIX }resize`) {
      if (typeof data?.height === 'number' && Number.isFinite(data.height)) this.options.onResize(Math.min(Math.max(Math.round(data.height), 120), 4000));
      return;
    }
    if (type === `${ PluginIntegrationPanelBridge.PREFIX }get-settings`) return this.relay(target, 'extensions-ui:panel-settings-get', [this.options.ref()]);
    if (type === `${ PluginIntegrationPanelBridge.PREFIX }set-settings`) return this.relay(target, 'extensions-ui:panel-settings-set', [this.options.ref(), data?.values]);
  }

  private async relay(target: PanelBridgeTarget, channel: string, args: unknown[]): Promise<void> {
    let reply: unknown;
    try {
      const result = await this.options.ipc.invoke(channel, ...args);
      reply = result?.ok
        ? { type: `${ PluginIntegrationPanelBridge.PREFIX }settings`, values: result.values }
        : { type: `${ PluginIntegrationPanelBridge.PREFIX }settings-error`, error: String(result?.error || 'Settings could not be saved.') };
    } catch {
      reply = { type: `${ PluginIntegrationPanelBridge.PREFIX }settings-error`, error: 'Settings could not be saved.' };
    }
    // Opaque-origin frame: '*' is the only usable target, and this target relays only to its own panel iframe.
    target.postMessage(reply, '*');
  }
}
