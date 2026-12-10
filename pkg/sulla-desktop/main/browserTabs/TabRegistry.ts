// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

// TabRegistry.ts — Single source of truth for browser tabs.
//
// Owns the Map<assetId, WebContentsView> and all lifecycle. Agent tools
// resolve tabs by assetId here and get a GuestBridge back. The renderer UI
// subscribes to change events via IPC and renders a plain reflection of
// this state — it owns no tab state of its own.
//
// Previously this role was split across:
//   - BrowserTabViewManager (main, Map<tabId, WebContentsView>)
//   - HostBridgeRegistry (renderer, Map<assetId, bridge>)
//   - useBrowserTabs (renderer, reactive tabs list)
//   - AgentPersonaModel.activeAssets (renderer, second list synced via watcher)
//
// Four sources of truth kept diverging. One source eliminates whole classes
// of bugs: ghost tabs, stale bridges, infinite eviction loops.

import { EventEmitter } from 'node:events';

import type { AgentViewport } from './AgentViewportPolicy';
import type { TabCaller } from './TabCaller';
import { GuestBridge } from './GuestBridge';

import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';

export interface TabRecord {
  assetId:        string;
  title:          string;
  url:            string;
  isLoading:      boolean;
  origin:         'user' | 'agent';
  /** ms since epoch — used for tab ordering, including agent-cap eviction; no idle sweep. */
  createdAt:      number;
  lastAccessedAt: number;
}

type TabsListener = (tabs: TabRecord[]) => void;

/**
 * Hard cap on concurrent agent-origin tabs. A runaway agent won't saturate
 * RAM by opening hundreds of pages; the oldest agent tab gets evicted when a
 * new one would push count over this limit. User-opened tabs are never
 * evicted by this.
 */
const MAX_AGENT_TABS = 10;

export class TabRegistry {
  private readonly records = new Map<string, TabRecord>();
  private readonly emitter = new EventEmitter();
  private activeAssetId: string | null = null;
  /** TabCaller.key -> the tab that caller most recently opened or navigated. */
  private readonly callerTabs = new Map<string, string>();

  /** Remember a convenient default tab without restricting access to other tabs. */
  private rememberCallerTab(caller: TabCaller | undefined, assetId: string): void {
    if (!caller) return;
    if (!caller.anonymous) this.callerTabs.set(caller.key, assetId);
  }

  private mostRecentUserTab(): string | null {
    let best: TabRecord | null = null;
    for (const record of this.records.values()) {
      if (record.origin === 'user' && (!best || record.lastAccessedAt >= best.lastAccessedAt)) best = record;
    }
    return best?.assetId ?? null;
  }

  /** Plan oldest agent-tab evictions before creating a tab that exceeds the resource cap. */
  private planAgentTabEvictions(): TabRecord[] {
    const agentTabs = [...this.records.values()]
      .filter(tab => tab.origin === 'agent')
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt || a.createdAt - b.createdAt);
    const overflow = agentTabs.length + 1 - MAX_AGENT_TABS;
    return overflow > 0 ? agentTabs.slice(0, overflow) : [];
  }

  private enforceCap(evictions: TabRecord[]): void {
    for (const tab of evictions) {
      console.log(`[TabRegistry] evicting agent tab ${ tab.assetId } (oldest, over cap ${ MAX_AGENT_TABS })`);
      this.close(tab.assetId);
    }
  }

  /**
   * Open or update a tab. Re-entrant: same assetId + URL is a no-op.
   * `active: false` opens or navigates the tab in the background: the
   * current active tab is left untouched. Omitted means active (unchanged
   * behaviour for user-opened tabs). `caller` remembers the tab as that
   * caller's own, so its later tool calls without an assetId land here.
   */
  open(input: { viewport?: AgentViewport; assetId: string; url: string; title?: string; origin?: 'user' | 'agent'; ownerWindow?: Electron.BrowserWindow; bounds?: Electron.Rectangle; active?: boolean; caller?: TabCaller }): TabRecord {
    const activate = input.active !== false;

    const existing = this.records.get(input.assetId);
    if (existing) {
      if (input.viewport !== undefined) BrowserTabViewManager.getInstance().setAgentViewport(input.assetId, input.viewport);
      const sameUrl = existing.url === input.url;
      existing.title = input.title ?? existing.title;
      existing.url = input.url;
      existing.lastAccessedAt = Date.now();
      if (!sameUrl) {
        // Navigate the existing tab.
        const manager = BrowserTabViewManager.getInstance();
        manager.wakeView(input.assetId);
        manager.getWebContents(input.assetId)?.loadURL(input.url).catch(() => {});
      }
      if (activate) this.activeAssetId = input.assetId;
      this.rememberCallerTab(input.caller, input.assetId);
      this.notify();
      return existing;
    }

    const evictions = (input.origin ?? 'agent') === 'agent' ? this.planAgentTabEvictions() : [];

    // Create a new WebContentsView keyed by the SAME assetId as the map.
    // Human renderer callers can supply their current pane bounds; agent opens
    // still omit them and remain parked at their own viewport until activation.
    BrowserTabViewManager.getInstance().createView(
      input.assetId,
      input.url,
      input.bounds ?? { x: 0, y: 0, width: 0, height: 0 },
      input.ownerWindow,
      input.viewport,
    );

    const record: TabRecord = {
      assetId:        input.assetId,
      title:          input.title ?? input.url,
      url:            input.url,
      isLoading:      true,
      origin:         input.origin ?? 'agent',
      createdAt:      Date.now(),
      lastAccessedAt: Date.now(),
    };

    this.records.set(input.assetId, record);
    if (activate) this.activeAssetId = input.assetId;
    this.rememberCallerTab(input.caller, input.assetId);
    if (record.origin === 'agent') this.enforceCap(evictions);
    this.notify();
    return record;
  }

  /** Route explicit activation through the owning shell, never native focus gates. */
  requestActivation(assetId: string, caller: TabCaller): void {
    const record = this.records.get(assetId);
    if (!record) return;
    void caller;
    const window = BrowserTabViewManager.getInstance().getOwnerWindow(assetId);
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
    // Carry the record with the request: the coalesced tabs:change broadcast
    // may not have run yet, so the renderer must mirror before navigating.
    window.webContents.send('tabs:request-activation', { ...record });
  }

  close(assetId: string, _caller?: TabCaller): boolean {
    const record = this.records.get(assetId);
    if (!record) return false;
    BrowserTabViewManager.getInstance().destroyView(assetId);
    this.records.delete(assetId);
    for (const [key, remembered] of this.callerTabs) {
      if (remembered === assetId) this.callerTabs.delete(key);
    }
    if (this.activeAssetId === assetId) {
      // Hand the human's screen back to their own most recent tab; a
      // background agent tab is never promoted to active.
      this.activeAssetId = this.mostRecentUserTab();
    }
    this.notify();
    return true;
  }

  /** Returns a GuestBridge for the given assetId, or null if the tab doesn't exist. */
  bridge(assetId: string, _caller?: TabCaller): GuestBridge | null {
    const record = this.records.get(assetId);
    if (!record) return null;
    const manager = BrowserTabViewManager.getInstance();
    const wc = manager.getWebContents(assetId);
    if (!wc) return null;
    // A bridge means an agent is about to drive this tab: make sure a slept
    // background tab is awake (compositor + timers) before it does.
    manager.wakeView(assetId);
    return new GuestBridge(wc, assetId, manager.agentScreenshots, once => manager.beginTabCapture(assetId, wc, once));
  }

  get(assetId: string): TabRecord | null {
    return this.records.get(assetId) ?? null;
  }

  list(caller?: TabCaller): TabRecord[] {
    void caller;
    return [...this.records.values()];
  }

  getActiveAssetId(): string | null {
    return this.activeAssetId;
  }

  /**
   * The tab a browser tool acts on when the caller omits assetId: the tab
   * this caller most recently opened or navigated, while it is still open;
   * otherwise the active tab, or the only open tab. Caller identity never
   * restricts which browser tabs an agent can see or drive.
   */
  defaultTabFor(caller: TabCaller): string | null {
    const own = caller.anonymous ? undefined : this.callerTabs.get(caller.key);
    if (own) {
      if (this.records.has(own)) return own;
      this.callerTabs.delete(caller.key);
    }
    if (this.activeAssetId && this.records.has(this.activeAssetId)) return this.activeAssetId;
    const all = this.list();
    if (all.length === 1) {
      return all[0].assetId;
    }
    return null;
  }

  setActive(assetId: string, _caller?: TabCaller): void {
    const record = this.records.get(assetId);
    if (!record) return;
    this.activeAssetId = assetId;
    record.lastAccessedAt = Date.now();
    this.notify();
  }

  /** Update reactive title/url/loading fields from webContents navigation events. */
  updateMeta(assetId: string, patch: Partial<Pick<TabRecord, 'title' | 'url' | 'isLoading'>>): void {
    const rec = this.records.get(assetId);
    if (!rec) return;
    let changed = false;
    if (patch.title !== undefined && patch.title !== rec.title) { rec.title = patch.title; changed = true }
    if (patch.url !== undefined && patch.url !== rec.url) { rec.url = patch.url; changed = true }
    if (patch.isLoading !== undefined && patch.isLoading !== rec.isLoading) { rec.isLoading = patch.isLoading; changed = true }
    if (changed) this.notify();
  }

  onChange(listener: TabsListener): () => void {
    this.emitter.on('change', listener);
    return () => this.emitter.off('change', listener);
  }

  private notifyScheduled = false;

  /**
   * Coalesce change events to one per macrotask. A single page load fires
   * start/navigate/title/stop updates back to back, and each emit is
   * serialized and sent to every app window; subscribers only need the
   * latest list.
   */
  private notify(): void {
    if (this.notifyScheduled) return;
    this.notifyScheduled = true;
    setTimeout(() => {
      this.notifyScheduled = false;
      this.emitter.emit('change', this.list());
    }, 0);
  }
}

export const tabRegistry = new TabRegistry();
