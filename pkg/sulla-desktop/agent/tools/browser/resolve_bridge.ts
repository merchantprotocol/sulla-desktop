// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// resolve_bridge.ts — Resolve an inline browser session for agent browser tools.

import { inlineBrowserSessionService, type InlineBrowserSessionServicePort } from '@pkg/main/browserTabs/InlineBrowserSessionService';
import { BrowserTabIdleReaperRegistry, type BrowserTabIdleReaper } from '@pkg/agent/services/BrowserTabIdleReaper';

import type { GuestBridge } from '@pkg/main/browserTabs/GuestBridge';
import type { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import type { ToolResponse } from '../base';

export interface BridgeResolution {
  bridge: GuestBridge;
  assetId: string;
  sessionId: string;
}

/** Keeps activity/status updates around every bridge call without reaching a visible tab. */
class InlineBrowserBridgeInstrumenter {
  constructor(private readonly sessions: Pick<InlineBrowserSessionServicePort, 'runAction'>) {}

  instrument(bridge: GuestBridge, sessionId: string, activity?: string): GuestBridge {
    return new Proxy(bridge, {
      get: (target, property) => {
        const value = Reflect.get(target, property, target);
        if (typeof property !== 'string' || typeof value !== 'function') return value;
        return (...args: unknown[]) => {
          const description = activity || this.actionDescription(property, args);
          if (!description) return value.apply(target, args);
          return this.sessions.runAction(sessionId, description, () => Promise.resolve(value.apply(target, args)));
        };
      },
    });
  }

  private actionDescription(method: string, args: unknown[]): string | null {
    const label = typeof args[0] === 'string' ? args[0].trim() : '';
    switch (method) {
    case 'click': return `Clicked “${ label || 'element' }”`;
    case 'setValue': return `Typed into “${ label || 'field' }”`;
    case 'getFormValues': return 'Read form values';
    case 'getReaderContent':
    case 'getPageText': return 'Read page text';
    case 'getPageHtml': return 'Read page content';
    case 'getDehydratedSnapshot':
    case 'getActionableMarkdown': return 'Captured page snapshot';
    case 'getScrollInfo': return 'Read page position';
    case 'waitForSelector': return `Waited for “${ label || 'page content' }”`;
    case 'annotateElements':
    case 'captureScreenshot': return 'Captured a screenshot';
    case 'scrollTo': return `Scrolled to “${ label || 'element' }”`;
    case 'moveMouse': return 'Hovered over the page';
    case 'clickAtCoordinate': return 'Clicked the page';
    case 'dragFromTo': return 'Dragged on the page';
    case 'scrollAndCapture': return 'Scrolled the page';
    case 'scrollToTop': return 'Scrolled to the top';
    case 'scrollAtCoordinate': return 'Scrolled the page';
    case 'pressKey': return `Pressed “${ label || 'key' }”`;
    case 'typeText': return 'Typed on the page';
    case 'execInPage':
    case 'execInPageStrict': return 'Ran JavaScript on the page';
    default: return null;
    }
  }
}

/** Resolves an agent-accessible bridge and instruments its activity/status updates. */
export class InlineBrowserBridgeResolver {
  constructor(
    private readonly sessions: Pick<InlineBrowserSessionServicePort, 'bridgeForAgent' | 'runAction'>,
    private readonly idleReaper: () => BrowserTabIdleReaper = () => BrowserTabIdleReaperRegistry.get(),
  ) {}

  async resolveBridge(assetId: string | undefined, _caller: TabCaller, activity?: string): Promise<BridgeResolution | ToolResponse> {
    const resolved = await this.sessions.bridgeForAgent(assetId);
    if ('error' in resolved) {
      return { successBoolean: false, responseString: resolved.error };
    }
    // Every browser tool call against a session counts as use for the idle reaper.
    this.idleReaper().touch(resolved.sessionId);
    return {
      bridge: new InlineBrowserBridgeInstrumenter(this.sessions).instrument(resolved.bridge, resolved.sessionId, activity),
      assetId: resolved.assetId,
      sessionId: resolved.sessionId,
    };
  }

  isBridgeResolved(result: BridgeResolution | ToolResponse): result is BridgeResolution {
    return 'bridge' in result;
  }
}

const inlineBrowserBridgeResolver = new InlineBrowserBridgeResolver(inlineBrowserSessionService);

export const resolveBridge = (assetId: string | undefined, caller: TabCaller, activity?: string): Promise<BridgeResolution | ToolResponse> =>
  inlineBrowserBridgeResolver.resolveBridge(assetId, caller, activity);

export const isBridgeResolved = (result: BridgeResolution | ToolResponse): result is BridgeResolution =>
  inlineBrowserBridgeResolver.isBridgeResolved(result);
