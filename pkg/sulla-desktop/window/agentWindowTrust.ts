// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import Electron from 'electron';

import { windowMapping } from '@pkg/window';
import { InternalTabViewManager } from './internalTabViewManager';

/** True only for a live renderer registered as an agent window. */
export function isAgentWindowSender(sender: Electron.WebContents): boolean {
  if (InternalTabViewManager.getInstance().resolveOwner(sender)) return true;
  try {
    const window = Electron.BrowserWindow.fromWebContents(sender);
    if (!window || window.isDestroyed() || window.webContents !== sender) return false;
    return Object.entries(windowMapping).some(([name, id]) => id === window.id && (name === 'main-agent' || name.startsWith('agent:')));
  } catch { return false }
}

/** Resolve a trusted agent window from its renderer. */
export function agentWindowFromSender(sender: Electron.WebContents): Electron.BrowserWindow | null {
  const tabOwner = InternalTabViewManager.getInstance().resolveOwner(sender);
  if (tabOwner) return tabOwner;
  if (!isAgentWindowSender(sender)) return null;
  try { return Electron.BrowserWindow.fromWebContents(sender) ?? null } catch { return null }
}

/**
 * True only for the top-level page of Sulla's own UI: a Desktop window's own renderer or a
 * registered chat tab view, showing a local app page. Web pages, <webview> guests (which resolve
 * to their embedding window), sub-frames and tabs that navigated away are refused.
 */
export function isDesktopUiFrame(sender: Electron.WebContents, senderFrame: Electron.WebFrameMain | null | undefined): boolean {
  if (!senderFrame || senderFrame !== sender.mainFrame || !/^(file:|app:)/.test(senderFrame.url || '')) return false;
  if (InternalTabViewManager.getInstance().resolveOwner(sender)) return true;
  try {
    const window = Electron.BrowserWindow.fromWebContents(sender);
    return !!window && !window.isDestroyed() && window.webContents === sender;
  } catch { return false }
}

/** Validate the renderer identity and boot tuple used by startup-only IPC. */
export function isTrustedStartupSender(sender: Electron.WebContents, windowKey: string | undefined, startupId: string, browserSession: Electron.Session): boolean {
  if (!windowKey || !/^[a-zA-Z0-9_:-]{1,100}$/.test(windowKey)) return false;
  const owner = agentWindowFromSender(sender);
  if (!owner || sender.session === browserSession) return false;
  try {
    const url = new URL(sender.getURL());
    const query = url.searchParams;
    return url.protocol === 'app:' && url.host === '.' && query.get('windowKey') === windowKey
      && query.get('startupId') === startupId && (query.get('tabHost') !== '1' || owner.webContents !== sender);
  } catch { return false }
}
