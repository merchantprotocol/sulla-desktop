// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import type { PanelBridgeTarget } from './PluginIntegrationPanelBridge';

import { INTEGRATION_PANEL_DATA_URL_MARKER } from '@pkg/shared/integrationPanelGuest';

export interface PluginIntegrationPanelWebview extends HTMLElement {
  executeJavaScript(code: string, userGesture?: boolean): Promise<unknown>;
}

/**
 * Builds an isolated guest shell around the CSP-wrapped panel document. Electron webviews do not
 * expose an iframe WindowProxy to the embedder, so the shell preserves that boundary: it forwards
 * host messages to its one sandboxed child and queues only messages whose source is that child.
 */
export class PluginIntegrationPanelGuestDocument {
  static readonly BRIDGE_GLOBAL = '__sullaIntegrationPanelGuestBridge';

  toDataUrl(panelHtml: string): string {
    const panelHtmlLiteral = JSON.stringify(panelHtml).replace(/<\//gi, '<\\/');
    const shell = `<!doctype html><html><head><meta charset="utf-8"><style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}</style></head><body><iframe id="sulla-integration-panel-document" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe><script>
      (() => {
        const panel = document.getElementById('sulla-integration-panel-document');
        const pending = [];
        const messages = [];
        let panelReady = false;
        const allowedTypes = new Set([
          'sulla-integration-panel:resize',
          'sulla-integration-panel:get-settings',
          'sulla-integration-panel:set-settings',
        ]);
        const bridge = {
          receive(message) {
            if (!panelReady || !panel.contentWindow) { pending.push(message); return; }
            panel.contentWindow.postMessage(message, '*');
          },
          drain() {
            return messages.splice(0, 100);
          },
        };
        Object.defineProperty(window, ${JSON.stringify(PluginIntegrationPanelGuestDocument.BRIDGE_GLOBAL)}, {
          value: bridge,
          configurable: false,
          enumerable: false,
          writable: false,
        });
        panel.addEventListener('load', () => {
          panelReady = true;
          while (pending.length) panel.contentWindow.postMessage(pending.shift(), '*');
        });
        window.addEventListener('message', event => {
          if (event.source !== panel.contentWindow) return;
          const data = event.data;
          if (!data || typeof data.type !== 'string' || !allowedTypes.has(data.type) || messages.length >= 100) return;
          messages.push(data);
        });
        panel.srcdoc = ${ panelHtmlLiteral };
      })();
    </script></body></html>`;

    return `data:text/html;charset=utf-8,${ encodeURIComponent(shell) }${ INTEGRATION_PANEL_DATA_URL_MARKER }`;
  }
}

/** Per-webview transport; the shell checks the nested panel frame's WindowProxy before enqueueing. */
export class PluginIntegrationPanelGuestTransport implements PanelBridgeTarget {
  constructor(private readonly guest: () => PluginIntegrationPanelWebview | null) {}

  postMessage(message: unknown, _targetOrigin: string): void {
    const source = JSON.stringify(message);
    void this.execute(`window[${ JSON.stringify(PluginIntegrationPanelGuestDocument.BRIDGE_GLOBAL) }]?.receive(${ source })`);
  }

  async drain(): Promise<unknown[]> {
    const messages = await this.execute(`window[${ JSON.stringify(PluginIntegrationPanelGuestDocument.BRIDGE_GLOBAL) }]?.drain() ?? []`);
    return Array.isArray(messages) ? messages : [];
  }

  private async execute(source: string): Promise<unknown> {
    try {
      return await this.guest()?.executeJavaScript(source);
    } catch {
      return undefined;
    }
  }
}
