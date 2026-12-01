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
  /** Scheduled-graph session that exclusively owns this tab, when applicable. */
  owner?:         TabOwner;
  /** ms since epoch — used only for sorting display. No eviction, no idle sweep. */
  createdAt:      number;
  lastAccessedAt: number;
}

export interface TabOwner {
  kind:      'graph';
  sessionId: string;
}

type TabsListener = (tabs: TabRecord[]) => void;

/**
 * Hard cap on concurrent agent-origin tabs. A runaway agent won't saturate
 * RAM by opening hundreds of pages; the oldest agent tab gets evicted when a
 * new one would push count over this limit. User-opened tabs are never
 * evicted by this.
 */
const MAX_AGENT_TABS = 10;

class TabRegistryImpl {
  private readonly records = new Map<string, TabRecord>();
  /** Includes pre-open reservations so ownership checks remain atomic across delegation. */
  private readonly owners = new Map<string, TabOwner>();
  private readonly emitter = new EventEmitter();
  private activeAssetId: string | null = null;
  /** TabCaller.key -> the tab that caller most recently opened or navigated. */
  private readonly callerTabs = new Map<string, string>();
  /** assetId -> every TabCaller.key that opened or navigated that tab while it has been open. */
  private readonly tabOpeners = new Map<string, Set<string>>();

  /** Anonymous (sessionless) callers share one key, so they are never remembered. */
  private rememberCallerTab(caller: TabCaller | undefined, assetId: string): void {
    if (!caller || caller.anonymous) return;
    this.callerTabs.set(caller.key, assetId);
    const openers = this.tabOpeners.get(assetId) ?? new Set<string>();
    openers.add(caller.key);
    this.tabOpeners.set(assetId, openers);
  }

  /** A fallback may never land on another graph's tab or any tab another caller opened. */
  private usableAsFallback(assetId: string, caller: TabCaller): boolean {
    const record = this.records.get(assetId);
    if (!record) return false;
    if (record.owner && !this.sameOwner(record.owner, caller.owner)) return false;
    for (const key of this.tabOpeners.get(assetId) ?? []) {
      if (key !== caller.key) return false;
    }
    return true;
  }

  private mostRecentUserTab(): string | null {
    let best: TabRecord | null = null;
    for (const record of this.records.values()) {
      if (record.origin === 'user' && (!best || record.lastAccessedAt >= best.lastAccessedAt)) best = record;
    }
    return best?.assetId ?? null;
  }

  /** Close oldest agent tabs until we're under the cap. No-op if under. */
  private enforceCap(): void {
    const agentTabs = [...this.records.values()]
      .filter(t => t.origin === 'agent')
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt);
    const overflow = agentTabs.length - MAX_AGENT_TABS;
    if (overflow <= 0) return;
    for (const t of agentTabs.slice(0, overflow)) {
      console.log(`[TabRegistry] evicting agent tab ${ t.assetId } (oldest, over cap ${ MAX_AGENT_TABS })`);
      this.close(t.assetId);
    }
  }

  private sameOwner(left?: TabOwner, right?: TabOwner): boolean {
    return left?.kind === right?.kind && left?.sessionId === right?.sessionId;
  }

  private ownershipError(assetId: string): Error {
    return new Error(`Browser tab "${ assetId }" is owned by a different browser session.`);
  }

  /**
   * Atomically reserve an asset ID for a scheduled graph before its browser
   * worker is loaded. Existing user/unowned tabs and other graph sessions fail
   * closed, so delegation can never navigate a colliding tab.
   */
  claimOwner(assetId: string, owner: TabOwner): void {
    const existing = this.records.get(assetId);
    if (existing && !this.sameOwner(existing.owner, owner)) {
      throw this.ownershipError(assetId);
    }

    const reserved = this.owners.get(assetId);
    if (reserved && !this.sameOwner(reserved, owner)) {
      throw this.ownershipError(assetId);
    }

    this.owners.set(assetId, { ...owner });
  }

  /** Verify a tab belongs to this exact graph session before any delegation. */
  assertOwner(assetId: string, owner: TabOwner): void {
    const existing = this.records.get(assetId);
    const reserved = this.owners.get(assetId);
    if (!existing || !this.sameOwner(existing.owner, owner) || !this.sameOwner(reserved, owner)) {
      throw this.ownershipError(assetId);
    }
  }

  /** Release a failed pre-open reservation; live tab ownership is never released here. */
  releaseOwnerReservation(assetId: string, owner: TabOwner): void {
    if (this.records.has(assetId)) return;
    const reserved = this.owners.get(assetId);
    if (this.sameOwner(reserved, owner)) this.owners.delete(assetId);
  }

  /**
   * Open or update a tab. Re-entrant: same assetId + URL is a no-op.
   * `active: false` opens or navigates the tab in the background: the
   * current active tab is left untouched. Omitted means active (unchanged
   * behaviour for user-opened tabs). `caller` remembers the tab as that
   * caller's own, so its later tool calls without an assetId land here.
   */
  open(input: { viewport?: AgentViewport; assetId: string; url: string; title?: string; origin?: 'user' | 'agent'; owner?: TabOwner; ownerWindow?: Electron.BrowserWindow; active?: boolean; caller?: TabCaller }): TabRecord {
    const activate = input.active !== false;
    const reserved = this.owners.get(input.assetId);
    if (reserved && !this.sameOwner(reserved, input.owner)) {
      throw this.ownershipError(input.assetId);
    }

    const existing = this.records.get(input.assetId);
    if (existing) {
      if (!this.sameOwner(existing.owner, input.owner)) {
        throw this.ownershipError(input.assetId);
      }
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

    // Create a new WebContentsView keyed by the SAME assetId as the map.
    // No human-pane layout exists yet: pass an empty rectangle and let the
    // manager fall back to this tab's agent viewport. Until focused, the
    // native view is parked at that viewport, including during navigation.
    BrowserTabViewManager.getInstance().createView(input.assetId, input.url, { x: 0, y: 0, width: 0, height: 0 }, input.ownerWindow, input.viewport);

    const record: TabRecord = {
      assetId:        input.assetId,
      title:          input.title ?? input.url,
      url:            input.url,
      isLoading:      true,
      origin:         input.origin ?? 'agent',
      ...(input.owner ? { owner: { ...input.owner } } : {}),
      createdAt:      Date.now(),
      lastAccessedAt: Date.now(),
    };
    if (input.owner) this.owners.set(input.assetId, { ...input.owner });
    this.records.set(input.assetId, record);
    if (activate) this.activeAssetId = input.assetId;
    this.rememberCallerTab(input.caller, input.assetId);
    if (record.origin === 'agent') this.enforceCap();
    this.notify();
    return record;
  }

  /** Route explicit activation through the owning shell, never native focus gates. */
  requestActivation(assetId: string, owner?: TabOwner): void {
    const record = this.records.get(assetId);
    if (!record) return;
    if (!this.sameOwner(record.owner, owner)) throw this.ownershipError(assetId);
    const window = BrowserTabViewManager.getInstance().getOwnerWindow(assetId);
    if (!window || window.isDestroyed() || window.webContents.isDestroyed()) return;
    // Carry the record with the request: the coalesced tabs:change broadcast
    // may not have run yet, so the renderer must mirror before navigating.
    window.webContents.send('tabs:request-activation', { ...record });
  }

  close(assetId: string): boolean {
    if (!this.records.has(assetId)) return false;
    BrowserTabViewManager.getInstance().destroyView(assetId);
    this.records.delete(assetId);
    this.owners.delete(assetId);
    this.tabOpeners.delete(assetId);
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
  bridge(assetId: string): GuestBridge | null {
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

  list(): TabRecord[] {
    return [...this.records.values()];
  }

  getActiveAssetId(): string | null {
    return this.activeAssetId;
  }

  /**
   * The tab a browser tool acts on when the caller omits assetId: the tab
   * this caller most recently opened or navigated, while it is still open;
   * otherwise the active tab, or the only open tab, as long as neither
   * belongs to another graph session or was opened by another caller.
   * Sessionless callers skip the own-tab lookup.
   */
  defaultTabFor(caller: TabCaller): string | null {
    const own = caller.anonymous ? undefined : this.callerTabs.get(caller.key);
    if (own) {
      const record = this.records.get(own);
      if (record && this.sameOwner(record.owner, caller.owner)) return own;
      this.callerTabs.delete(caller.key);
    }
    if (this.activeAssetId && this.usableAsFallback(this.activeAssetId, caller)) return this.activeAssetId;
    if (this.records.size === 1) {
      const [only] = this.records.keys();
      if (this.usableAsFallback(only, caller)) return only;
    }
    return null;
  }

  setActive(assetId: string): void {
    if (!this.records.has(assetId)) return;
    this.activeAssetId = assetId;
    const rec = this.records.get(assetId)!;
    rec.lastAccessedAt = Date.now();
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

export const tabRegistry = new TabRegistryImpl();
