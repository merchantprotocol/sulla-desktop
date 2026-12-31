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
 * Builds one isolated shell per webview around the CSP-wrapped panel document. Its transport can
 * execute only in the owning guest, and the shell queues bounded messages only from its child frame.
 */
export class PluginIntegrationPanelGuestDocument {
  static readonly BRIDGE_GLOBAL = '__sullaIntegrationPanelGuestBridge';
  static readonly MAX_MESSAGE_JSON_LENGTH = 70_000;
  static readonly MAX_MESSAGE_BYTES = 64 * 1024;
  static readonly MAX_QUEUE_LENGTH = 100;
  static readonly MAX_MESSAGES_PER_DRAIN = 10;

  static isWithinMessageSizeLimit(message: unknown): boolean {
    try {
      const serialized = JSON.stringify(message);
      return typeof serialized === 'string' && serialized.length <= PluginIntegrationPanelGuestDocument.MAX_MESSAGE_JSON_LENGTH;
    } catch {
      return false;
    }
  }

  static isWithinMessageByteLimit(message: unknown): boolean {
    try {
      const serialized = JSON.stringify(message);
      return typeof serialized === 'string'
        && new Blob([serialized]).size <= PluginIntegrationPanelGuestDocument.MAX_MESSAGE_BYTES;
    } catch {
      return false;
    }
  }

  toDataUrl(panelHtml: string): string {
    const panelHtmlLiteral = JSON.stringify(panelHtml).replace(/<\//gi, '<\\/');
    const shell = `<!doctype html><html><head><meta charset="utf-8"><style>html,body,iframe{width:100%;height:100%;margin:0;border:0;display:block}</style></head><body><iframe id="sulla-integration-panel-document" sandbox="allow-scripts" referrerpolicy="no-referrer"></iframe><script>
      (() => {
        const panel = document.getElementById('sulla-integration-panel-document');
        const pending = [];
        const messages = [];
        let panelReady = false;
        const maxQueueLength = ${ JSON.stringify(PluginIntegrationPanelGuestDocument.MAX_QUEUE_LENGTH) };
        class PluginIntegrationPanelGuestMessagePolicy {
          static rebuild(data) {
            if (!data || typeof data.type !== 'string') return null;
            switch (data.type) {
              case 'sulla-integration-panel:resize':
                return typeof data.height === 'number' && Number.isFinite(data.height)
                  ? { type: data.type, height: data.height }
                  : null;
              case 'sulla-integration-panel:get-settings':
                return { type: data.type };
              case 'sulla-integration-panel:set-settings':
                return { type: data.type, values: data.values };
              default:
                return null;
            }
          }

          static isKnownHostMessage(data) {
            return !!data && typeof data.type === 'string' && [
              'sulla-integration-panel:init',
              'sulla-integration-panel:settings',
              'sulla-integration-panel:settings-error',
            ].includes(data.type);
          }

          static isWithinSizeLimit(message) {
            try {
              const serialized = JSON.stringify(message);
              return typeof serialized === 'string' && serialized.length <= ${ JSON.stringify(PluginIntegrationPanelGuestDocument.MAX_MESSAGE_JSON_LENGTH) };
            } catch {
              return false;
            }
          }

          static isWithinByteLimit(message) {
            try {
              const serialized = JSON.stringify(message);
              return typeof serialized === 'string'
                && new Blob([serialized]).size <= ${ JSON.stringify(PluginIntegrationPanelGuestDocument.MAX_MESSAGE_BYTES) };
            } catch {
              return false;
            }
          }
        }
        const bridge = {
          receive(message) {
            if (!PluginIntegrationPanelGuestMessagePolicy.isKnownHostMessage(message)) { console.warn('[IntegrationPanelGuest] dropped bridge message: unknown host message type'); return; }
            if (!PluginIntegrationPanelGuestMessagePolicy.isWithinSizeLimit(message) || !PluginIntegrationPanelGuestMessagePolicy.isWithinByteLimit(message)) { console.warn('[IntegrationPanelGuest] dropped bridge message: host message exceeded size limit'); return; }
            if (!panelReady || !panel.contentWindow) {
              if (pending.length >= maxQueueLength) { console.warn('[IntegrationPanelGuest] dropped bridge message: host message queue is full'); return; }
              pending.push(message);
              return;
            }
            panel.contentWindow.postMessage(message, '*');
          },
          drain() {
            return messages.splice(0, ${ JSON.stringify(PluginIntegrationPanelGuestDocument.MAX_MESSAGES_PER_DRAIN) });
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
          if (event.source !== panel.contentWindow) { console.warn('[IntegrationPanelGuest] dropped bridge message: unverified message source'); return; }
          if (!PluginIntegrationPanelGuestMessagePolicy.isWithinSizeLimit(event.data) || !PluginIntegrationPanelGuestMessagePolicy.isWithinByteLimit(event.data)) { console.warn('[IntegrationPanelGuest] dropped bridge message: panel message exceeded size limit'); return; }
          const message = PluginIntegrationPanelGuestMessagePolicy.rebuild(event.data);
          if (!message) { console.warn('[IntegrationPanelGuest] dropped bridge message: unknown or invalid panel message'); return; }
          if (!PluginIntegrationPanelGuestMessagePolicy.isWithinSizeLimit(message) || !PluginIntegrationPanelGuestMessagePolicy.isWithinByteLimit(message)) { console.warn('[IntegrationPanelGuest] dropped bridge message: panel message exceeded size limit'); return; }
          if (messages.length >= maxQueueLength) { console.warn('[IntegrationPanelGuest] dropped bridge message: panel message queue is full'); return; }
          messages.push(message);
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
    if (!PluginIntegrationPanelGuestDocument.isWithinMessageSizeLimit(message)
      || !PluginIntegrationPanelGuestDocument.isWithinMessageByteLimit(message)) {
      console.warn('[IntegrationPanelGuest] dropped bridge message: host message exceeded size limit');
      return;
    }
    const source = JSON.stringify(message);
    if (typeof source !== 'string') {
      console.warn('[IntegrationPanelGuest] dropped bridge message: invalid host message');
      return;
    }
    void this.execute(`window[${ JSON.stringify(PluginIntegrationPanelGuestDocument.BRIDGE_GLOBAL) }]?.receive(${ source })`);
  }

  async drain(): Promise<unknown[]> {
    const messages = await this.execute(`window[${ JSON.stringify(PluginIntegrationPanelGuestDocument.BRIDGE_GLOBAL) }]?.drain() ?? []`);
    return Array.isArray(messages)
      ? messages.slice(0, PluginIntegrationPanelGuestDocument.MAX_MESSAGES_PER_DRAIN)
        .filter(message => PluginIntegrationPanelGuestDocument.isWithinMessageSizeLimit(message)
          && PluginIntegrationPanelGuestDocument.isWithinMessageByteLimit(message))
      : [];
  }

  private async execute(source: string): Promise<unknown> {
    try {
      return await this.guest()?.executeJavaScript(source);
    } catch {
      return undefined;
    }
  }
}
