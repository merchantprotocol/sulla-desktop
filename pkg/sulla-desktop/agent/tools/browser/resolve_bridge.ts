// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// resolve_bridge.ts — Resolve only the caller's chat-owned inline browser session.

import { inlineBrowserSessionService } from '@pkg/main/browserTabs/InlineBrowserSessionService';

import type { GuestBridge } from '@pkg/main/browserTabs/GuestBridge';
import type { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import type { ToolResponse } from '../base';

export interface BridgeResolution {
  bridge: GuestBridge;
  assetId: string;
  sessionId: string;
}

function actionDescription(method: string, args: unknown[]): string | null {
  const label = typeof args[0] === 'string' ? args[0].trim() : '';
  switch (method) {
  case 'click': return `Clicked “${ label || 'element' }”`;
  case 'setValue': return `Typed into “${ label || 'field' }”`;
  case 'scrollTo': return `Scrolled to “${ label || 'element' }”`;
  case 'captureScreenshot': return 'Captured a screenshot';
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

function instrumentBridge(bridge: GuestBridge, sessionId: string): GuestBridge {
  return new Proxy(bridge, {
    get(target, property) {
      const value = Reflect.get(target, property, target);
      if (typeof property !== 'string' || typeof value !== 'function') return value;
      return (...args: unknown[]) => {
        const description = actionDescription(property, args);
        if (!description) return value.apply(target, args);
        return inlineBrowserSessionService.runAction(sessionId, description, () => value.apply(target, args));
      };
    },
  });
}

export async function resolveBridge(assetId: string | undefined, caller: TabCaller): Promise<BridgeResolution | ToolResponse> {
  const resolved = await inlineBrowserSessionService.bridgeForCaller(caller, assetId);
  if ('error' in resolved) {
    return { successBoolean: false, responseString: resolved.error };
  }
  return {
    bridge: instrumentBridge(resolved.bridge, resolved.sessionId),
    assetId: resolved.assetId,
    sessionId: resolved.sessionId,
  };
}

export function isBridgeResolved(result: BridgeResolution | ToolResponse): result is BridgeResolution {
  return 'bridge' in result;
}
