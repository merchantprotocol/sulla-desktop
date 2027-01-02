// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import Electron from 'electron';

import { windowMapping } from '@pkg/window';
import { InternalTabViewManager } from './internalTabViewManager';

/** Narrow set of Files data channels required by the real document/spreadsheet editors. */
export class AgentFilesSurfaceChannelPolicy {
  private static readonly allowedChannels: readonly string[] = Object.freeze([
    'files:preview:open',
    'files:preview:revoke',
    'files-preferences:list-roots',
    'files-ui:capabilities',
    'files-ui:cloud-backup-status',
    'files-ui:media-url',
    'files-ui:native-runtime',
    'files-ui:status',
    'files-ui:watch',
    'sheetdb:page:close',
    'sheetdb:page:open',
    'sheetdb:page:request',
    'sulla-files:collections',
    'sulla-files:folder-summary',
    'sulla-files:folders',
    'sulla-files:history',
    'sulla-files:list-page',
    'sulla-files:live-join',
    'sulla-files:live-leave',
    'sulla-files:live-start',
    'sulla-files:live-sync',
    'sulla-files:metadata',
    'sulla-files:operation-capabilities',
    'sulla-files:preview',
    'sulla-files:preview-read',
    'sulla-files:preview-read-cancel',
    'sulla-files:restore-version',
    'sulla-files:save-content',
    'sulla-files:spreadsheet-save-bytes',
    'sulla-files:spreadsheet-watch-start',
    'sulla-files:spreadsheet-watch-stop',
    'sulla-files:stats',
    'sulla-files:trash-list',
  ]);

  static allows(channel: string): boolean { return this.allowedChannels.includes(channel) }
}

/** True only for an agent-owned Files surface renderer, never its shell owner. */
export function isAgentFilesSurfaceSender(sender: Electron.WebContents): boolean {
  return InternalTabViewManager.getInstance().isAgentFilesSurface(sender);
}

/** Only the document/spreadsheet data IPC above is trusted from a hidden Files surface. */
export function isAgentWindowSenderForChannel(sender: Electron.WebContents, channel: string): boolean {
  if (isAgentFilesSurfaceSender(sender)) return AgentFilesSurfaceChannelPolicy.allows(channel);
  return isAgentWindowSender(sender);
}

/** True only for a live renderer registered as an agent window. */
export function isAgentWindowSender(sender: Electron.WebContents): boolean {
  if (isAgentFilesSurfaceSender(sender)) return false;
  if (InternalTabViewManager.getInstance().resolveOwner(sender)) return true;
  try {
    const window = Electron.BrowserWindow.fromWebContents(sender);
    if (!window || window.isDestroyed() || window.webContents !== sender) return false;
    return Object.entries(windowMapping).some(([name, id]) => id === window.id && (name === 'main-agent' || name.startsWith('agent:')));
  } catch { return false }
}

/** Resolve a trusted agent window from its renderer. */
export function agentWindowFromSender(sender: Electron.WebContents): Electron.BrowserWindow | null {
  if (isAgentFilesSurfaceSender(sender)) return null;
  const tabOwner = InternalTabViewManager.getInstance().resolveOwner(sender);
  if (tabOwner) return tabOwner;
  if (!isAgentWindowSender(sender)) return null;
  try { return Electron.BrowserWindow.fromWebContents(sender) ?? null } catch { return null }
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
