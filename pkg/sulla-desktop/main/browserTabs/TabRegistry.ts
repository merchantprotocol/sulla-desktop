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
import { TabAccessPolicy } from './TabAccessPolicy';
import { GuestBridge } from './GuestBridge';

import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';

export interface TabRecord {
  assetId:        string;
  title:          string;
  url:            string;
  isLoading:      boolean;
  origin:         'user' | 'agent';
  /** Agent requested a human click; cleared on selection. */
  agentSuggestion?: boolean;
  /** Agent-requested navigation held until the human selects this tab. */
  suggestedUrl?: string;
  suggestedTitle?: string;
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

export class TabRegistry {
  private readonly records = new Map<string, TabRecord>();
  /** Includes pre-open reservations so ownership checks remain atomic across delegation. */
  private readonly owners = new Map<string, TabOwner>();
  private readonly emitter = new EventEmitter();
  private activeAssetId: string | null = null;
  /** TabCaller.key -> the tab that caller most recently opened or navigated. */
  private readonly callerTabs = new Map<string, string>();
  /** assetId -> every TabCaller.key that opened or navigated that tab while it has been open. */
  private readonly tabOpeners = new Map<string, Set<string>>();

  constructor(private readonly accessPolicy: TabAccessPolicy = new TabAccessPolicy()) {}

  /** Remember stable callers across calls, and every caller for this call's open bridge. */
  private rememberCallerTab(caller: TabCaller | undefined, assetId: string): void {
    if (!caller) return;
    if (!caller.anonymous) this.callerTabs.set(caller.key, assetId);
    const openers = this.tabOpeners.get(assetId) ?? new Set<string>();
    openers.add(caller.key);
    this.tabOpeners.set(assetId, openers);
  }

  /** A fallback may never land on another graph's tab or any tab another caller opened. */
  private usableAsFallback(assetId: string, caller: TabCaller): boolean {
    const record = this.records.get(assetId);
    return this.accessPolicy.canAccess(record, caller, this.tabOpeners.get(assetId) ?? new Set<string>());
  }

  private mostRecentUserTab(): string | null {
    let best: TabRecord | null = null;
    for (const record of this.records.values()) {
      if (record.origin === 'user' && (!best || record.lastAccessedAt >= best.lastAccessedAt)) best = record;
    }
    return best?.assetId ?? null;
  }

  private wouldDisplaceSelection(assetId: string, caller?: TabCaller): boolean {
    if (!caller) return false;
    return this.isHumanVisible(assetId);
  }

  private isHumanVisible(assetId: string): boolean {
    if (this.activeAssetId === assetId) return true;
    const manager = BrowserTabViewManager.getInstance();
    const owner = manager.getOwnerWindow(assetId);
    return !!owner && manager.getFocusedTab(owner) === assetId;
  }

  /** Plan safe evictions before creating a tab so a refused open has no side effects. */
  private planAgentTabEvictions(caller?: TabCaller): TabRecord[] {
    const agentTabs = [...this.records.values()]
      .filter(t => t.origin === 'agent')
      .sort((a, b) => a.lastAccessedAt - b.lastAccessedAt || a.createdAt - b.createdAt);
    const overflow = agentTabs.length + 1 - MAX_AGENT_TABS;
    if (overflow <= 0) return [];

    const accessible = agentTabs.filter(tab =>
      this.accessPolicy.canAccess(tab, caller, this.tabOpeners.get(tab.assetId) ?? new Set<string>()) &&
      !this.wouldDisplaceSelection(tab.assetId, caller),
    );
    if (accessible.length < overflow) {
      throw new Error('Cannot open another browser tab: no tab owned by this caller can be safely evicted. Close one of your tabs and retry.');
    }
    return accessible.slice(0, overflow);
  }

  private enforceCap(evictions: TabRecord[], caller?: TabCaller): void {
    for (const t of evictions) {
      console.log(`[TabRegistry] evicting agent tab ${ t.assetId } (oldest, over cap ${ MAX_AGENT_TABS })`);
      this.close(t.assetId, caller);
    }
  }

  private sameOwner(left?: TabOwner, right?: TabOwner): boolean {
    return left?.kind === right?.kind && left?.sessionId === right?.sessionId;
  }

  private ownershipError(): Error {
    return new Error(TabAccessPolicy.refusalMessage);
  }

  private navigateRecord(record: TabRecord, url: string, title?: string): void {
    const changedUrl = record.url !== url;
    record.url = url;
    record.title = title ?? record.title;
    delete record.suggestedUrl;
    delete record.suggestedTitle;
    if (!changedUrl) return;
    const manager = BrowserTabViewManager.getInstance();
    manager.wakeView(record.assetId);
    manager.getWebContents(record.assetId)?.loadURL(url).catch(() => {});
  }

  private updateAgentNavigation(record: TabRecord, url: string, title?: string): void {
    if (record.url !== url && this.isHumanVisible(record.assetId)) {
      record.suggestedUrl = url;
      if (title !== undefined) record.suggestedTitle = title;
      record.agentSuggestion = true;
      return;
    }
    this.navigateRecord(record, url, title);
  }

  /** Agent navigation may update a parked tab immediately, but a human-visible tab requires acceptance. */
  updateAgentUrl(assetId: string, url: string, caller: TabCaller): void {
    const record = this.records.get(assetId);
    this.accessPolicy.assertCanAccess(record, caller, this.tabOpeners.get(assetId) ?? new Set<string>());
    this.updateAgentNavigation(record!, url);
    record!.lastAccessedAt = Date.now();
    this.notify();
  }

  /**
   * Atomically reserve an asset ID for a scheduled graph before its browser
   * worker is loaded. Existing user/unowned tabs and other graph sessions fail
   * closed, so delegation can never navigate a colliding tab.
   */
  claimOwner(assetId: string, owner: TabOwner): void {
    const existing = this.records.get(assetId);
    if (existing && !this.sameOwner(existing.owner, owner)) {
      throw this.ownershipError();
    }

    const reserved = this.owners.get(assetId);
    if (reserved && !this.sameOwner(reserved, owner)) {
      throw this.ownershipError();
    }

    this.owners.set(assetId, { ...owner });
  }

  /** Verify a tab belongs to this exact graph session before any delegation. */
  assertOwner(assetId: string, owner: TabOwner): void {
    const existing = this.records.get(assetId);
    const reserved = this.owners.get(assetId);
    if (!existing || !this.sameOwner(existing.owner, owner) || !this.sameOwner(reserved, owner)) {
      throw this.ownershipError();
    }
  }

  /** Release a failed pre-open reservation; live tab ownership is never released here. */
  releaseOwnerReservation(assetId: string, owner: TabOwner): void {
    if (this.records.has(assetId)) return;
    const reserved = this.owners.get(assetId);
    if (this.sameOwner(reserved, owner)) this.owners.delete(assetId);
  }

  /**
   * Re-entrant by assetId + URL; active:false leaves selection untouched.
   * Agent active:true only adds a click-to-open suggestion; caller identity
   * scopes omitted-asset calls. Callerless opens are trusted UI actions.
   */
  open(input: { viewport?: AgentViewport; assetId: string; url: string; title?: string; origin?: 'user' | 'agent'; owner?: TabOwner; ownerWindow?: Electron.BrowserWindow; bounds?: Electron.Rectangle; active?: boolean; caller?: TabCaller; agentControlled?: boolean }): TabRecord {
    // All agent tools (including top-level chats) carry a TabCaller.
    const isAgentRequest = !!input.caller || !!input.owner;
    const activate = !isAgentRequest && input.active !== false;
    const agentSuggestion = isAgentRequest && input.active === true;
    const reserved = this.owners.get(input.assetId);
    if (reserved && !this.sameOwner(reserved, input.owner)) {
      throw this.ownershipError();
    }

    const existing = this.records.get(input.assetId);
    if (existing) {
      if (input.caller) {
        this.accessPolicy.assertCanAccess(existing, input.caller, this.tabOpeners.get(input.assetId) ?? new Set<string>());
      } else if (existing.origin === 'agent') {
        // A registry caller without an agent identity is not an authorization
        // context. Trusted UI opens are marked origin='user' and remain unchanged.
        throw new Error(TabAccessPolicy.refusalMessage);
      }
      if (!this.sameOwner(existing.owner, input.owner)) {
        throw this.ownershipError();
      }
      if (input.viewport !== undefined) BrowserTabViewManager.getInstance().setAgentViewport(input.assetId, input.viewport);
      const sameUrl = existing.url === input.url;
      const deferNavigation = isAgentRequest && !sameUrl && this.isHumanVisible(input.assetId);
      if (deferNavigation) {
        existing.suggestedUrl = input.url;
        existing.suggestedTitle = input.title;
        existing.agentSuggestion = true;
      } else {
        existing.title = input.title ?? existing.title;
        existing.url = input.url;
        delete existing.suggestedUrl;
        delete existing.suggestedTitle;
      }
      existing.lastAccessedAt = Date.now();
      if (agentSuggestion) existing.agentSuggestion = true;
      if (!sameUrl && !deferNavigation) {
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

    const evictions = (input.origin ?? 'agent') === 'agent' ? this.planAgentTabEvictions(input.caller) : [];

    // Create a new WebContentsView keyed by the SAME assetId as the map.
    // Human renderer callers can supply their current pane bounds; agent opens
    // still omit them and remain parked at their own viewport until activation.
    BrowserTabViewManager.getInstance().createView(
      input.assetId,
      input.url,
      input.bounds ?? { x: 0, y: 0, width: 0, height: 0 },
      input.ownerWindow,
      input.viewport,
      isAgentRequest || input.agentControlled === true,
    );

    const record: TabRecord = {
      assetId:        input.assetId,
      title:          input.title ?? input.url,
      url:            input.url,
      isLoading:      true,
      origin:         input.origin ?? 'agent',
      agentSuggestion,
      ...(input.owner ? { owner: { ...input.owner } } : {}),
      createdAt:      Date.now(),
      lastAccessedAt: Date.now(),
    };

    if (input.owner) this.owners.set(input.assetId, { ...input.owner });
    this.records.set(input.assetId, record);
    if (activate) this.activeAssetId = input.assetId;
    this.rememberCallerTab(input.caller, input.assetId);
    if (record.origin === 'agent') this.enforceCap(evictions, input.caller);
    this.notify();
    return record;
  }

  /** Compatibility entry point: agent activation requests are suggestions only. */
  requestActivation(assetId: string, caller: TabCaller): void {
    this.markAgentSuggestion(assetId, caller);
  }

  /** Store an agent's request without changing renderer mode or native focus. */
  markAgentSuggestion(assetId: string, caller: TabCaller): void {
    const record = this.records.get(assetId);
    if (!record) return;
    this.accessPolicy.assertCanAccess(record, caller, this.tabOpeners.get(assetId) ?? new Set<string>());
    if (record.agentSuggestion) return;
    record.agentSuggestion = true;
    this.notify();
  }

  close(assetId: string, caller?: TabCaller): boolean {
    const record = this.records.get(assetId);
    if (!record) return false;
    if (caller) this.accessPolicy.assertCanAccess(record, caller, this.tabOpeners.get(assetId) ?? new Set<string>());
    if (this.wouldDisplaceSelection(assetId, caller)) {
      throw new Error('Cannot close the selected browser tab from a background agent.');
    }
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
  bridge(assetId: string, caller: TabCaller): GuestBridge | null {
    const record = this.records.get(assetId);
    if (!record) return null;
    this.accessPolicy.assertCanAccess(record, caller, this.tabOpeners.get(assetId) ?? new Set<string>());
    const manager = BrowserTabViewManager.getInstance();
    const wc = manager.getWebContents(assetId);
    if (!wc) return null;
    // A bridge means an agent is about to drive this tab: make sure a slept
    // background tab is awake (compositor + timers) before it does.
    manager.wakeView(assetId);
    return new GuestBridge(wc, assetId, manager.agentScreenshots, once => manager.beginTabCapture(assetId, wc, once));
  }

  /** Guard registry-owned tabs before an agent reaches a secondary browser API path. */
  assertCanAccess(assetId: string, caller: TabCaller): void {
    this.accessPolicy.assertCanAccess(
      this.records.get(assetId),
      caller,
      this.tabOpeners.get(assetId) ?? new Set<string>(),
    );
  }

  get(assetId: string): TabRecord | null {
    return this.records.get(assetId) ?? null;
  }

  list(caller?: TabCaller): TabRecord[] {
    const all = [...this.records.values()];
    if (!caller) return all;
    return all.filter(record => this.accessPolicy.canAccess(record, caller, this.tabOpeners.get(record.assetId) ?? new Set<string>()));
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
      if (this.accessPolicy.canAccess(record, caller, this.tabOpeners.get(own) ?? new Set<string>())) return own;
      this.callerTabs.delete(caller.key);
    }
    if (this.activeAssetId && this.usableAsFallback(this.activeAssetId, caller)) return this.activeAssetId;
    const accessible = this.list(caller);
    if (accessible.length === 1) {
      return accessible[0].assetId;
    }
    return null;
  }

  setActive(assetId: string, caller?: TabCaller): void {
    const record = this.records.get(assetId);
    if (!record) return;
    if (caller) {
      this.accessPolicy.assertCanAccess(record, caller, this.tabOpeners.get(assetId) ?? new Set<string>());
      this.markAgentSuggestion(assetId, caller);
      return;
    }
    this.activeAssetId = assetId;
    if (record.suggestedUrl) this.navigateRecord(record, record.suggestedUrl, record.suggestedTitle);
    record.agentSuggestion = false;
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

export const tabRegistry = new TabRegistry(new TabAccessPolicy());
