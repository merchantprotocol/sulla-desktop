// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { ipcMain, powerMonitor } from 'electron';

import { AgentForegroundTabLeaseRegistry, type AgentForegroundTabLease, type ForegroundLease, type ForegroundLeaseDecision, type ForegroundLeaseRequest } from '@pkg/agent/services/AgentForegroundTabLease';
import { saveScreenshot } from '@pkg/agent/tools/browser/screenshot_store';
import type { CapturedScreenshot } from '@pkg/main/browserTabs/AgentScreenshotCapture';
import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { getActiveAgentWindow } from '@pkg/window/agentWindows';
import { InternalTabViewManager } from '@pkg/window/internalTabViewManager';

import { DesktopTabContentReader, type DesktopBrowserTabBridge, type DesktopBrowserTabPort, type ScreenLockProbe } from './DesktopTabContentReader';
import { DesktopTabRendererBridge, type DesktopTabRendererContents, type DesktopTabReplyListener, type DesktopTabReplyPort, type DesktopTabWindowPort } from './DesktopTabRendererBridge';
import { DesktopTabScreenshotStore } from './DesktopTabScreenshotStore';
import { DesktopTabService, type DesktopAgentBrowserTabCloser } from './DesktopTabService';
import { InternalTabViewCapture, type InternalTabSurface, type InternalTabSurfacePort } from './InternalTabViewCapture';

/** Electron adapters for the desktop tab tools. Each is a thin pass-through. */
class ActiveAgentWindowTabStrip implements DesktopTabWindowPort {
  tabStripContents(): DesktopTabRendererContents | null {
    const window = getActiveAgentWindow();
    return window && !window.isDestroyed() ? window.webContents : null;
  }
}

class IpcMainReplyPort implements DesktopTabReplyPort {
  once(channel: string, listener: DesktopTabReplyListener): void { ipcMain.once(channel, listener as never); }
  removeListener(channel: string, listener: DesktopTabReplyListener): void { ipcMain.removeListener(channel, listener as never); }
}

class InternalTabViewSurfaces implements InternalTabSurfacePort {
  captureSurface(tabId: string): InternalTabSurface | null {
    return InternalTabViewManager.getInstance().captureSurface(tabId) as unknown as InternalTabSurface | null;
  }
}

class TabRegistryBrowserTabs implements DesktopBrowserTabPort, DesktopAgentBrowserTabCloser {
  bridge(tabId: string): DesktopBrowserTabBridge | null {
    return tabRegistry.get(tabId) ? tabRegistry.bridge(tabId) : null;
  }

  saveBrowserScreenshot(captured: unknown) {
    return saveScreenshot(captured as CapturedScreenshot);
  }

  close(assetId: string): boolean {
    return tabRegistry.close(assetId);
  }
}

/** Resolves the shared lease on every call, so a lease installed later (tests) is honoured. */
class SharedForegroundLease implements Pick<AgentForegroundTabLease, 'request' | 'release' | 'releaseHolder' | 'active'> {
  request(input: ForegroundLeaseRequest): ForegroundLeaseDecision { return AgentForegroundTabLeaseRegistry.get().request(input); }
  release(tabId: string): boolean { return AgentForegroundTabLeaseRegistry.get().release(tabId); }
  releaseHolder(holderId: string): boolean { return AgentForegroundTabLeaseRegistry.get().releaseHolder(holderId); }
  active(): ForegroundLease | null { return AgentForegroundTabLeaseRegistry.get().active(); }
}

class PowerMonitorLockProbe implements ScreenLockProbe {
  isLocked(): boolean {
    try {
      return powerMonitor.getSystemIdleState(1) === 'locked';
    } catch {
      return false;
    }
  }
}

/** Process-wide DesktopTabService wired to Electron. Tests install their own. */
export class DesktopTabServiceRegistry {
  private static instance: DesktopTabService | null = null;

  static get(): DesktopTabService {
    if (!this.instance) {
      const surfaces = new InternalTabViewSurfaces();
      const browserTabs = new TabRegistryBrowserTabs();
      this.instance = new DesktopTabService(
        new DesktopTabRendererBridge(new ActiveAgentWindowTabStrip(), new IpcMainReplyPort()),
        new SharedForegroundLease(),
        new DesktopTabContentReader(surfaces, new InternalTabViewCapture(surfaces), browserTabs, new DesktopTabScreenshotStore(), new PowerMonitorLockProbe()),
        browserTabs,
      );
    }
    return this.instance;
  }

  /** Test seam: install a service built from fakes, or null to rebuild from Electron. */
  static install(service: DesktopTabService | null): void {
    this.instance = service;
  }
}
