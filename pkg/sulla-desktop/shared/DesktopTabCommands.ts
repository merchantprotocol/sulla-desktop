// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * Wire contract between the main-process desktop tab tools and the renderer
 * that owns the tab strip (pages/AgentRouter.vue). Main sends one of these
 * commands on `agent-command` with a `requestId`; the renderer answers on
 * `agent-command-result:<requestId>`.
 */

export const DESKTOP_TAB_COMMANDS = Object.freeze({
  list:  'desktop-tabs:list',
  focus: 'desktop-tabs:focus',
  close: 'desktop-tabs:close',
});

export type DesktopTabCommand = typeof DESKTOP_TAB_COMMANDS[keyof typeof DESKTOP_TAB_COMMANDS];

export type DesktopTabKind = 'chat' | 'browser' | 'files' | 'app';

export interface DesktopTabSnapshot {
  id:            string;
  kind:          DesktopTabKind;
  /** Renderer view mode (chat, browser, vault, routines, ...). */
  mode:          string;
  title:         string;
  /** Browser tabs only. */
  url?:          string;
  active:        boolean;
  openedByAgent: boolean;
  /** Job (contract) that opened an agent chat tab. */
  agentJobId?:   string;
  /** Exact contract id of an agent chat tab (jobId, or jobId#taskIndex for a promoted task). */
  agentContractId?: string;
  /** Per-task caller (jobId#taskIndex, else thread) whose files/open created a Files tab; only it may close that tab. */
  openedByCallerId?: string;
  /** Agent running in an agent chat tab. Agent browser tabs don't record their opener. */
  agentId?:      string;
  /** ms since epoch; null when the renderer never recorded a use. */
  lastUsedAt:    number | null;
}

export interface DesktopTabListReply {
  tabs:        DesktopTabSnapshot[];
  activeTabId: string | null;
}

export interface DesktopTabActionReply {
  ok:     boolean;
  error?: string;
}

/** The renderer tab fields the classifier reads (a subset of useBrowserTabs' BrowserTab). */
export interface DesktopTabDescriptor {
  id:              string;
  mode:            string;
  title?:          string;
  customTitle?:    string;
  url?:            string;
  assetId?:        string;
  lastAccessedAt?: number;
  agentChat?:      { contractId?: string; agentId?: string; openedByAgent?: boolean };
  agentOpener?:    { callerId?: string };
}

/** Turns a renderer tab into the snapshot agents see. Pure; no Vue or Electron. */
export class DesktopTabDescriptorClassifier {
  private static readonly FILE_MODES = new Set(['files', 'paper', 'document', 'file-editor']);

  kindOf(mode: string): DesktopTabKind {
    if (mode === 'chat') return 'chat';
    if (mode === 'browser') return 'browser';
    if (DesktopTabDescriptorClassifier.FILE_MODES.has(mode)) return 'files';
    return 'app';
  }

  snapshot(tab: DesktopTabDescriptor, activeTabId: string | null): DesktopTabSnapshot {
    const kind = this.kindOf(tab.mode);
    const agentBrowser = kind === 'browser' && !!tab.assetId;
    const contractId = tab.agentChat?.contractId?.trim() || '';
    // A human "Open in tab" click sets openedByAgent: false while keeping contractId bound to the thread.
    const agentChat = kind === 'chat' && !!contractId && tab.agentChat?.openedByAgent !== false;
    const filesOpener = kind === 'files' ? tab.agentOpener?.callerId?.trim() || '' : '';
    return {
      id:            tab.id,
      kind,
      mode:          tab.mode,
      title:         String(tab.customTitle || tab.title || ''),
      ...(kind === 'browser' && tab.url ? { url: tab.url } : {}),
      active:        tab.id === activeTabId,
      openedByAgent: agentBrowser || agentChat || !!filesOpener,
      ...(filesOpener ? { openedByCallerId: filesOpener } : {}),
      ...(agentChat ? { agentJobId: contractId.split('#')[0], agentContractId: contractId, agentId: tab.agentChat?.agentId || undefined } : {}),
      lastUsedAt:    typeof tab.lastAccessedAt === 'number' ? tab.lastAccessedAt : null,
    };
  }
}
