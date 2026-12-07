// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

/**
 * ChromeApiService — chrome.* API layer for Sulla Desktop.
 *
 * Wraps existing BrowserTabViewManager, HostBridgeProxy, and Electron session
 * APIs behind a Chrome Extensions-compatible interface.  This lets AI agents
 * and (eventually) real Chrome extensions use the same API surface.
 *
 * Architecture:
 * - chrome.tabs    → BrowserTabViewManager + HostBridgeProxy
 * - chrome.scripting → BrowserTabViewManager.executeJavaScript / HostBridgeProxy.execInPage
 * - chrome.cookies → Electron session.cookies
 * - chrome.storage → JSON file on disk (persisted per-partition)
 * - chrome.windows → WebContentsView lifecycle (hidden or attached)
 * - chrome.runtime → EventEmitter-based message bus
 */

import { EventEmitter } from 'events';

import Electron, { WebContentsView } from 'electron';

import { HiddenTabLayout } from './HiddenTabLayout';
import { createChromeBookmarks } from './chromeBookmarks';
import { ChromeEventImpl } from './chromeEvent';

import type { SullaWebRequestFixer } from '@pkg/SullaWebRequestFixer';
import type { CaptureOptions } from '@pkg/main/browserTabs/AgentScreenshotCapture';
import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { TabAccessPolicy } from '@pkg/main/browserTabs/TabAccessPolicy';
import type { TabCaller } from '@pkg/main/browserTabs/TabCaller';
import { getBrowserSession } from '@pkg/main/browserTabs/browserSession';
import Logging from '@pkg/utils/logging';
import { BrowserTabViewManager } from '@pkg/window/browserTabViewManager';

import type {
  ChromeApi,
  ChromeTab,
  TabQueryInfo,
  TabCreateProperties,
  TabUpdateProperties,
  TabChangeInfo,
  ScriptInjection,
  CSSInjection,
  InjectionResult,
  ChromeCookie,
  CookieGetDetails,
  CookieGetAllDetails,
  CookieSetDetails,
  CookieRemoveDetails,
  StorageArea,
  ChromeWindow,
  WindowCreateProperties,
  AlarmCreateInfo,
  ChromeAlarm,
  WebRequestDetails,
  WebRequestHeadersDetails,
  WebRequestResponseDetails,
  ContextMenuCreateProperties,
  ContextMenuUpdateProperties,
  ContextMenuClickInfo,
  NotificationOptions,
  WebNavigationDetails,
  WebNavigationErrorDetails,
  ChromeCommand,
  TtsOptions,
  TtsVoice,
  ActionSetIconDetails,
  ActionSetBadgeDetails,
  ActionSetTitleDetails,
  DownloadOptions,
  DownloadItem,
  DownloadQuery,
  HistoryItem,
  HistoryQuery,
  SidePanelOptions,
  SidePanelPromptPayload,
  RuntimeMessage,
  ChromeEvent,
  EventListener,
} from './types';

const console = Logging.sulla;

// ---------------------------------------------------------------------------
// Storage implementation (backed by SullaSettingsModel)
// ---------------------------------------------------------------------------

class SullaStorageArea implements StorageArea {
  private prefix: string;

  constructor(prefix: string) {
    this.prefix = `chrome.storage.${ prefix }.`;
  }

  async get(keys: string | string[] | null): Promise<Record<string, unknown>> {
    const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');

    if (keys === null) {
      // Return all keys under this prefix
      return SullaSettingsModel.getByPattern(`${ this.prefix }*`);
    }

    const keyList = typeof keys === 'string' ? [keys] : keys;
    const result: Record<string, unknown> = {};

    for (const key of keyList) {
      const value = await SullaSettingsModel.get(`${ this.prefix }${ key }`);

      if (value !== null) {
        result[key] = value;
      }
    }

    return result;
  }

  async set(items: Record<string, unknown>): Promise<void> {
    const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');

    for (const [key, value] of Object.entries(items)) {
      await SullaSettingsModel.set(`${ this.prefix }${ key }`, value, 'json');
    }
  }

  async remove(keys: string | string[]): Promise<void> {
    const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');
    const keyList = typeof keys === 'string' ? [keys] : keys;

    for (const key of keyList) {
      await SullaSettingsModel.delete(`${ this.prefix }${ key }`);
    }
  }
}

// ---------------------------------------------------------------------------
// ChromeApiService
// ---------------------------------------------------------------------------

export class ChromeApiService implements ChromeApi {
  private static instance: ChromeApiService | undefined;

  private tabViewManager: BrowserTabViewManager;

  // Hidden views are not registry tabs and can never be selected in the tab strip.
  private hiddenViews = new Map<string, WebContentsView>();
  /** Per-caller grants for hidden tabs created through agent browser tools. */
  private readonly hiddenTabOpeners = new Map<string, Set<string>>();
  private readonly tabAccessPolicy: TabAccessPolicy;
  /** Serializes capture and destruction for each service-owned hidden tab. */
  private hiddenTabOperationTails = new Map<string, Promise<void>>();
  // Window abstractions (windowId → tab mapping)
  private windowRegistry = new Map<string, { state: 'normal' | 'hidden'; tabId: string }>();

  private windowCounter = 0;
  private tabCounter = 0;

  // Events
  private tabCreatedEvent = new ChromeEventImpl<[ChromeTab]>();
  private tabRemovedEvent = new ChromeEventImpl<[string]>();
  private tabUpdatedEvent = new ChromeEventImpl<[string, TabChangeInfo, ChromeTab]>();
  private alarmEvent = new ChromeEventImpl<[ChromeAlarm]>();
  private webReqBeforeRequest = new ChromeEventImpl<[WebRequestDetails]>();
  private webReqBeforeSendHeaders = new ChromeEventImpl<[WebRequestHeadersDetails]>();
  private webReqHeadersReceived = new ChromeEventImpl<[WebRequestResponseDetails]>();
  private webReqCompleted = new ChromeEventImpl<[WebRequestResponseDetails]>();
  private webReqErrorOccurred = new ChromeEventImpl<[WebRequestDetails & { error: string }]>();
  private contextMenuClickedEvent = new ChromeEventImpl<[ContextMenuClickInfo, ChromeTab | null]>();
  private notificationClickedEvent = new ChromeEventImpl<[string]>();
  private notificationClosedEvent = new ChromeEventImpl<[string, boolean]>();
  private webNavBeforeNavigate = new ChromeEventImpl<[WebNavigationDetails]>();
  private webNavCommitted = new ChromeEventImpl<[WebNavigationDetails]>();
  private webNavCompleted = new ChromeEventImpl<[WebNavigationDetails]>();
  private webNavErrorOccurred = new ChromeEventImpl<[WebNavigationErrorDetails]>();
  private commandEvent = new ChromeEventImpl<[string]>();
  private ttsEvent = new ChromeEventImpl<[{ type: 'start' | 'end' | 'error'; charIndex?: number }]>();
  private actionClickedEvent = new ChromeEventImpl<[ChromeTab]>();
  private downloadCreatedEvent = new ChromeEventImpl<[DownloadItem]>();
  private downloadChangedEvent = new ChromeEventImpl<[{ id: string; state?: { current: string } }]>();
  private historyVisitedEvent = new ChromeEventImpl<[HistoryItem]>();
  private runtimeMessageEvent = new ChromeEventImpl<[RuntimeMessage, { id: string }, (response: unknown) => void]>();

  // Alarm timers
  private alarmTimers = new Map<string, { timer: ReturnType<typeof setTimeout>; alarm: ChromeAlarm }>();

  // Context menu items
  private contextMenuItems = new Map<string, ContextMenuCreateProperties>();
  private contextMenuCounter = 0;

  // Notifications
  private activeNotifications = new Map<string, Electron.Notification>();

  // Commands
  private registeredCommands = new Map<string, ChromeCommand>();

  // Downloads
  private activeDownloads = new Map<string, DownloadItem>();
  /** Live Electron items behind chrome.downloads ids, for cancel/pause/resume. */
  private electronDownloads = new Map<string, Electron.DownloadItem>();
  private downloadCounter = 0;

  // History (in-memory + SullaSettingsModel persistence)
  private historyItems: HistoryItem[] = [];
  private historyLoaded = false;
  private historyCounter = 0;

  // Side panel — per-tab views so each tab gets its own sidebar
  private sidePanelViews = new Map<string, WebContentsView>();
  private sidePanelOwners = new Map<string, Electron.BrowserWindow>();
  private sidePanelActiveTabId: string | null = null;
  private sidePanelActiveByWindow = new Map<number, string>();
  private sidePanelOptions:     SidePanelOptions = { path: '', enabled: false };

  // Action state
  private actionState = { icon: '', badgeText: '', badgeColor: '#000', title: '' };

  // Message bus for runtime.sendMessage
  private messageBus = new EventEmitter();

  // Storage
  private localStorage = new SullaStorageArea('local');

  private constructor(tabViewManager: BrowserTabViewManager, private readonly hiddenLayout: HiddenTabLayout, tabAccessPolicy = new TabAccessPolicy()) {
    this.tabViewManager = tabViewManager;
    this.tabAccessPolicy = tabAccessPolicy;
    this.bindWebRequestFixer();
    // chrome.webNavigation events and chrome.history recording were defined
    // but never attached to any tab, so neither ever fired (search_history
    // always came back empty). Hook every tab view as it is created.
    tabViewManager.onViewCreated?.((tabId, wc) => this.attachWebNavigationListeners(tabId, wc));
  }

  /** Target the native owner of a browser tab, or the focused agent window for global requests. */
  private ownerWindow(tabId?: string): Electron.BrowserWindow | null {
    if (tabId) {
      const owner = this.tabViewManager.getOwnerWindow(tabId);
      if (owner && !owner.isDestroyed()) return owner;
    }
    const focused = Electron.BrowserWindow.getFocusedWindow();
    const { windowMapping, getWindow } = require('@pkg/window');
    if (focused && Object.entries(windowMapping as Record<string, number>).some(([name, id]) => id === focused.id && (name === 'main-agent' || name.startsWith('agent:')))) return focused;
    return getWindow('main-agent') ?? null;
  }

  private activeSidePanel(window = this.ownerWindow()): string | null {
    return window ? this.sidePanelActiveByWindow.get(window.id) ?? null : null;
  }

  /**
   * Subscribe to SullaWebRequestFixer's EventEmitter events and forward them
   * into the chrome.webRequest event system.  The fixer may not be initialised
   * yet (it's lazy), so we poll until it's available.
   */
  private bindWebRequestFixer(): void {
    const fixer = this.tabViewManager.getWebRequestFixer();

    if (fixer) {
      this.attachFixerListeners(fixer);
    } else {
      // Fixer is created lazily on first tab — poll until ready
      const poll = setInterval(() => {
        const f = this.tabViewManager.getWebRequestFixer();

        if (f) {
          clearInterval(poll);
          this.attachFixerListeners(f);
        }
      }, 1_000);
      poll.unref?.();
    }
  }

  private attachFixerListeners(fixer: SullaWebRequestFixer): void {
    fixer.on('beforeSendHeaders', (details: any) => {
      this.webReqBeforeSendHeaders.emit({
        requestId:      String(details.id || ''),
        url:            details.url || '',
        method:         details.method || '',
        webContentsId:  details.webContentsId,
        type:           details.resourceType,
        timeStamp:      Date.now(),
        requestHeaders: Object.entries(details.requestHeaders || {}).map(
          ([name, value]) => ({ name, value: String(value) }),
        ),
      });
    });

    fixer.on('headersReceived', (details: any) => {
      this.webReqHeadersReceived.emit({
        requestId:       String(details.id || ''),
        url:             details.url || '',
        method:          details.method || '',
        webContentsId:   details.webContentsId,
        statusCode:      details.statusCode || 0,
        type:            details.resourceType,
        timeStamp:       Date.now(),
        responseHeaders: Object.entries(details.responseHeaders || {}).map(
          ([name, value]) => ({ name, value: Array.isArray(value) ? value.join(', ') : String(value) }),
        ),
      });
    });

    fixer.on('completed', (details: any) => {
      this.webReqCompleted.emit({
        requestId:  String(details.id || ''),
        url:        details.url || '',
        method:     details.method || '',
        webContentsId: details.webContentsId,
        statusCode: details.statusCode || 0,
        type:       details.resourceType,
        timeStamp:  Date.now(),
      });
    });

    fixer.on('errorOccurred', (details: any) => {
      this.webReqErrorOccurred.emit({
        requestId: String(details.id || ''),
        url:       details.url || '',
        method:    details.method || '',
        webContentsId: details.webContentsId,
        type:      details.resourceType,
        timeStamp: Date.now(),
        error:     details.error || '',
      });
    });

    console.log('[ChromeApi] webRequest bridge attached to SullaWebRequestFixer');
  }

  static getInstance(tabViewManager?: BrowserTabViewManager): ChromeApiService {
    if (!ChromeApiService.instance) {
      if (!tabViewManager) {
        throw new Error('[ChromeApiService] First call must provide tabViewManager');
      }
      ChromeApiService.instance = new ChromeApiService(
        tabViewManager,
        new HiddenTabLayout(tabViewManager.agentViewports, tabViewManager.parkedEmulation),
        new TabAccessPolicy(),
      );
    }

    return ChromeApiService.instance;
  }

  /**
   * Run one lifecycle-sensitive operation per hidden tab at a time. Keeping the
   * queue entry until the newest waiter finishes prevents an earlier capture
   * from deleting a later operation's tail during cleanup.
   */
  private async withHiddenTabOperation<T>(tabId: string, operation: () => Promise<T> | T): Promise<T> {
    const previous = this.hiddenTabOperationTails.get(tabId) ?? Promise.resolve();
    let release!: () => void;
    const current = new Promise<void>((resolve) => {
      release = resolve;
    });
    const tail = previous.catch(() => {}).then(() => current);

    this.hiddenTabOperationTails.set(tabId, tail);
    await previous.catch(() => {});

    try {
      return await operation();
    } finally {
      release();
      if (this.hiddenTabOperationTails.get(tabId) === tail) {
        this.hiddenTabOperationTails.delete(tabId);
      }
    }
  }

  // =========================================================================
  // chrome.tabs
  // =========================================================================

  private rememberHiddenTabCaller(tabId: string, caller?: TabCaller): void {
    if (!caller) return;
    const callers = this.hiddenTabOpeners.get(tabId) ?? new Set<string>();
    callers.add(caller.key);
    this.hiddenTabOpeners.set(tabId, callers);
  }

  private assertTabAccess(tabId: string, caller: TabCaller): void {
    if (tabRegistry.get(tabId)) {
      tabRegistry.assertCanAccess(tabId, caller);
      return;
    }
    if (this.hiddenViews.has(tabId)) {
      this.tabAccessPolicy.assertCanAccess(
        { origin: 'agent' }, caller, this.hiddenTabOpeners.get(tabId) ?? new Set<string>(),
      );
      return;
    }
    throw new Error(TabAccessPolicy.refusalMessage);
  }

  private canCallerAccessHiddenTab(tabId: string, caller: TabCaller): boolean {
    return this.tabAccessPolicy.canAccess(
      { origin: 'agent' }, caller, this.hiddenTabOpeners.get(tabId) ?? new Set<string>(),
    );
  }

  tabs = {
    get: async(tabId: string, caller?: TabCaller): Promise<ChromeTab | null> => {
      if (caller) this.assertTabAccess(tabId, caller);
      return this.buildTabInfo(tabId, caller);
    },

    query: async(queryInfo: TabQueryInfo, caller?: TabCaller): Promise<ChromeTab[]> => {
      const assets = (caller ? tabRegistry.list(caller) : tabRegistry.list())
        .map(t => ({ assetId: t.assetId, title: t.title, url: t.url, isInjected: !t.isLoading }));
      const hiddenIds = [...this.hiddenViews.keys()].filter(id => !caller || this.canCallerAccessHiddenTab(id, caller));
      const allTabIds = [
        ...assets.map((a) => a.assetId),
        ...hiddenIds.filter((id) => !assets.some((a) => a.assetId === id)),
      ];

      const tabs: ChromeTab[] = [];

      for (const tabId of allTabIds) {
        const tab = await this.buildTabInfo(tabId, caller);

        if (!tab) continue;

        if (queryInfo.active !== undefined && tab.active !== queryInfo.active) continue;
        if (queryInfo.hidden !== undefined && tab.hidden !== queryInfo.hidden) continue;
        if (queryInfo.url !== undefined && !tab.url.includes(queryInfo.url)) continue;
        if (queryInfo.title !== undefined && !tab.title.includes(queryInfo.title)) continue;

        tabs.push(tab);
      }

      return tabs;
    },

    create: async(props: TabCreateProperties, caller?: TabCaller): Promise<ChromeTab> => {
      const tabId = `chrome-tab-${ ++this.tabCounter }-${ Date.now() }`;

      if (props.hidden) {
        if (props.viewport !== undefined) this.tabViewManager.agentViewports.validate(props.viewport);
        // Guarded function tabs get a private session so their blocking
        // webRequest handler cannot affect ordinary hidden or visible tabs.
        const browserSession = props.requestGuard
          ? Electron.session.fromPartition(`function-browser-${ tabId }`)
          : getBrowserSession();
        if (props.requestGuard) {
          const pendingChecks = new Map<string, Promise<void>>();
          browserSession.webRequest.onBeforeRequest((details, callback) => {
            // Coalesce concurrent requests for the same URL, but discard the
            // result afterward so later connections resolve DNS again. Electron
            // has no post-DNS/pre-connect hook, so this is the narrowest
            // available DNS-rebinding window.
            let check = pendingChecks.get(details.url);
            if (!check) {
              check = props.requestGuard!(details.url);
              pendingChecks.set(details.url, check);
              void check.then(
                () => pendingChecks.delete(details.url),
                () => pendingChecks.delete(details.url),
              );
            }
            void check.then(() => callback({ cancel: false }), () => callback({ cancel: true }));
          });
        }
        const view = new WebContentsView({
          webPreferences: {
            // Same-origin policy on, like every other browser-session view.
            webSecurity:      true,
            contextIsolation: false,
            nodeIntegration:  false,
            session:          browserSession,
          },
        });

        if (view.webContents.session !== browserSession) {
          throw new Error('[ChromeApi] Hidden WebContentsView did not adopt the shared browser session');
        }

        try {
          // Capability-owned functions must also work without any UI window.
          this.hiddenLayout.prepare(view, props.requestGuard ? null : this.ownerWindow(), props.viewport);
        } catch (error) {
          view.webContents.close();
          throw error;
        }
        this.hiddenViews.set(tabId, view);
        this.rememberHiddenTabCaller(tabId, caller);
        view.webContents.once('destroyed', () => {
          this.hiddenViews.delete(tabId);
          this.hiddenTabOpeners.delete(tabId);
        });
        this.attachWebNavigationListeners(tabId, view.webContents);
        if (props.denyPopups) view.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));

        view.webContents.loadURL(props.url).catch((err) => {
          console.error(`[ChromeApi] Hidden tab load failed tabId=${ tabId }:`, err);
        });

        console.log(`[ChromeApi] Created hidden tab tabId=${ tabId } url=${ props.url }`);
      } else {
        // Go through the registry (not the view manager directly) so the tab
        // shows up in the tab strip, can be closed from the UI, and is
        // covered by the agent-tab cap. The registry creates the view.
        tabRegistry.open({ assetId: tabId, url: props.url, origin: caller ? 'agent' : 'user', ownerWindow: this.ownerWindow() ?? undefined, viewport: props.viewport, active: caller ? false : props.active, caller });

        if (!caller && tabRegistry.getActiveAssetId() === tabId) {
          this.tabViewManager.setFocusedTab(tabId, undefined, undefined, this.tabViewManager.getOwnerWindow(tabId));
        }
      }

      const tab = await this.buildTabInfo(tabId, caller) ?? {
        id: tabId, url: props.url, title: '', active: !caller && !!props.active, status: 'loading' as const, hidden: !!props.hidden,
      };

      this.tabCreatedEvent.emit(tab);

      return tab;
    },

    remove: async(tabId: string, caller?: TabCaller): Promise<void> => {
      if (caller) this.assertTabAccess(tabId, caller);
      if (this.hiddenViews.has(tabId)) {
        await this.withHiddenTabOperation(tabId, () => {
          const view = this.hiddenViews.get(tabId);

          if (!view) return;
          try { this.hiddenLayout.detach(view) } finally { view.webContents.close() }
          if (this.hiddenViews.get(tabId) === view) {
            this.hiddenViews.delete(tabId);
            this.hiddenTabOpeners.delete(tabId);
          }
          console.log(`[ChromeApi] Removed hidden tab tabId=${ tabId }`);
        });
      } else if (!tabRegistry.close(tabId, caller)) {
        // Not registry-owned (legacy view) — tear the view down directly.
        this.tabViewManager.destroyView(tabId);
      }

      this.tabRemovedEvent.emit(tabId);
    },

    update: async(tabId: string, props: TabUpdateProperties, caller?: TabCaller): Promise<ChromeTab | null> => {
      const currentRecord = tabRegistry.get(tabId);
      const currentOwner = this.tabViewManager.getOwnerWindow(tabId);
      const humanViewingUserTab = !!caller && !!props.url && currentRecord?.origin === 'user' && !!currentOwner &&
        !currentOwner.isDestroyed() && currentOwner.isFocused() && this.tabViewManager.getFocusedTab(currentOwner) === tabId;
      // A URL update may safely clone a selected user tab, but all actual tab
      // access (including graph-owned tabs) remains subject to the access policy.
      if (caller && !humanViewingUserTab) this.assertTabAccess(tabId, caller);
      let actualTabId = tabId;
      if (props.url) {
        const hiddenView = this.hiddenViews.get(tabId);

        if (hiddenView) {
          hiddenView.webContents.loadURL(props.url).catch((err) => {
            console.error(`[ChromeApi] Hidden tab navigate failed tabId=${ tabId }:`, err);
          });
        } else if (caller && currentRecord) {
          actualTabId = tabRegistry.open({
            assetId: tabId,
            url: props.url,
            title: props.url,
            origin: 'agent',
            owner: currentRecord.owner,
            ownerWindow: currentOwner ?? this.ownerWindow() ?? undefined,
            active: false,
            caller,
          }).assetId;
        } else {
          this.tabViewManager.navigateTo(tabId, props.url);
        }
      }

      if (!caller && !this.hiddenViews.has(actualTabId)) {
        const owner = this.tabViewManager.getOwnerWindow(actualTabId);
        if (props.active === true) {
          tabRegistry.setActive(actualTabId);
          if (tabRegistry.getActiveAssetId() === actualTabId) {
            this.tabViewManager.setFocusedTab(actualTabId, undefined, undefined, owner);
          }
        } else if (props.active === false && this.tabViewManager.getFocusedTab(owner) === actualTabId) {
          // Only clear focus if this tab holds it; leave a focused sibling alone.
          this.tabViewManager.setFocusedTab(null, undefined, undefined, owner);
        }
      }

      const tab = await this.buildTabInfo(actualTabId, caller);

      if (tab) {
        if (actualTabId !== tabId) this.tabCreatedEvent.emit(tab);
        else this.tabUpdatedEvent.emit(tabId, { url: props.url, status: tab.status }, tab);
      }

      return tab;
    },

    reload: async(tabId: string, caller?: TabCaller): Promise<void> => {
      if (caller) this.assertTabAccess(tabId, caller);
      const hiddenView = this.hiddenViews.get(tabId);

      if (hiddenView) {
        hiddenView.webContents.reload();
      } else {
        this.tabViewManager.reload(tabId);
      }
    },

    goBack: async(tabId: string, caller?: TabCaller): Promise<void> => {
      if (caller) this.assertTabAccess(tabId, caller);
      const hiddenView = this.hiddenViews.get(tabId);

      if (hiddenView) {
        hiddenView.webContents.navigationHistory.goBack();
      } else {
        this.tabViewManager.goBack(tabId);
      }
    },

    goForward: async(tabId: string, caller?: TabCaller): Promise<void> => {
      if (caller) this.assertTabAccess(tabId, caller);
      const hiddenView = this.hiddenViews.get(tabId);

      if (hiddenView) {
        hiddenView.webContents.navigationHistory.goForward();
      } else {
        this.tabViewManager.goForward(tabId);
      }
    },

    onCreated:  this.tabCreatedEvent as ChromeEvent<[ChromeTab]>,
    onRemoved:  this.tabRemovedEvent as ChromeEvent<[string]>,
    onUpdated:  this.tabUpdatedEvent as ChromeEvent<[string, TabChangeInfo, ChromeTab]>,
  };

  /** Keep capture and close atomic. Ordinary background browsing needs no
   * reparenting; only a tab opened windowless needs a temporary compositor. */
  async captureHiddenTabScreenshot(tabId: string, options?: CaptureOptions, caller?: TabCaller) {
    if (caller) this.assertTabAccess(tabId, caller);
    return this.withHiddenTabOperation(tabId, async() => {
      const view = this.hiddenViews.get(tabId);
      if (!view || view.webContents.isDestroyed()) throw new Error('Hidden tab not found');
      const parkedOwner = this.hiddenLayout.owner(view);
      const window = parkedOwner ?? this.ownerWindow();
      if (!window || window.isDestroyed()) throw new Error('Cannot capture without a browser window');
      return this.hiddenLayout.whileAwake(view.webContents, async() => {
        try {
          if (!parkedOwner) this.hiddenLayout.prepare(view, window);
          return await this.tabViewManager.agentScreenshots.capture(view.webContents,
            once => this.tabViewManager.beginHiddenCapture(view, window, once), options);
        } finally {
          if (!parkedOwner && !view.webContents.isDestroyed()) {
            this.hiddenLayout.detach(view);
            this.hiddenLayout.prepare(view, null);
          }
        }
      });
    });
  }

  // =========================================================================
  // chrome.scripting
  // =========================================================================

  scripting = {
    executeScript: async(injection: ScriptInjection, caller?: TabCaller): Promise<InjectionResult[]> => {
      const { tabId } = injection.target;
      if (caller) this.assertTabAccess(tabId, caller);
      let code: string;

      if (injection.func) {
        const args = injection.args ? JSON.stringify(injection.args).slice(1, -1) : '';

        code = `(${ injection.func.toString() })(${ args })`;
      } else if (injection.code) {
        code = injection.code;
      } else {
        throw new Error('[ChromeApi] executeScript requires func or code');
      }

      let result: unknown;
      const hiddenView = this.hiddenViews.get(tabId);

      if (hiddenView) {
        result = await this.hiddenLayout.whileAwake(hiddenView.webContents, () => hiddenView.webContents.executeJavaScript(code, true));
      } else {
        result = await this.tabViewManager.executeJavaScript(tabId, code);
      }

      return [{ result }];
    },

    insertCSS: async(injection: CSSInjection, caller?: TabCaller): Promise<void> => {
      const { tabId } = injection.target;
      if (caller) this.assertTabAccess(tabId, caller);
      // Native insertion: works before <head> exists and isn't blocked by the
      // page's Content-Security-Policy (an injected <style> tag is, on most
      // large sites) — the same guarantee chrome.scripting.insertCSS gives.
      const wc = this.hiddenViews.get(tabId)?.webContents ?? this.tabViewManager.getWebContents(tabId);

      if (!wc) throw new Error(`[ChromeApi] insertCSS: no tab ${ tabId }`);
      this.tabViewManager.wakeView(tabId);
      await wc.insertCSS(injection.css);
    },
  };

  // =========================================================================
  // chrome.cookies
  // =========================================================================

  cookies = {
    get: async(details: CookieGetDetails): Promise<ChromeCookie | null> => {
      const sess = getBrowserSession();
      const cookies = await sess.cookies.get({ url: details.url, name: details.name });

      return cookies.length > 0 ? this.toChromeCookie(cookies[0]) : null;
    },

    getAll: async(details: CookieGetAllDetails): Promise<ChromeCookie[]> => {
      const sess = getBrowserSession();
      const filter: Electron.CookiesGetFilter = {};

      if (details.url) filter.url = details.url;
      if (details.name) filter.name = details.name;
      if (details.domain) filter.domain = details.domain;
      if (details.path) filter.path = details.path;
      if (details.secure !== undefined) filter.secure = details.secure;

      const cookies = await sess.cookies.get(filter);

      return cookies.map((c) => this.toChromeCookie(c));
    },

    set: async(details: CookieSetDetails): Promise<ChromeCookie> => {
      const sess = getBrowserSession();

      await sess.cookies.set({
        url:            details.url,
        name:           details.name,
        value:          details.value,
        domain:         details.domain,
        path:           details.path || '/',
        secure:         details.secure,
        httpOnly:       details.httpOnly,
        sameSite:       details.sameSite as any,
        expirationDate: details.expirationDate,
      });

      return {
        name:           details.name,
        value:          details.value,
        domain:         details.domain || new URL(details.url).hostname,
        path:           details.path || '/',
        secure:         !!details.secure,
        httpOnly:       !!details.httpOnly,
        sameSite:       details.sameSite || 'lax',
        expirationDate: details.expirationDate,
        url:            details.url,
      };
    },

    remove: async(details: CookieRemoveDetails): Promise<void> => {
      const sess = getBrowserSession();

      await sess.cookies.remove(details.url, details.name);
    },
  };

  // =========================================================================
  // chrome.storage
  // =========================================================================

  storage = {
    local: this.localStorage,
  };

  // =========================================================================
  // chrome.windows
  // =========================================================================

  windows = {
    create: async(props: WindowCreateProperties): Promise<ChromeWindow> => {
      const windowId = `chrome-win-${ ++this.windowCounter }-${ Date.now() }`;
      const isHidden = props.state === 'hidden';

      const tab = await this.tabs.create({
        url:    props.url,
        hidden: isHidden,
        active: !isHidden,
      });

      this.windowRegistry.set(windowId, { state: isHidden ? 'hidden' : 'normal', tabId: tab.id });

      return {
        id:    windowId,
        state: isHidden ? 'hidden' : 'normal',
        tabs:  [tab],
      };
    },

    remove: async(windowId: string): Promise<void> => {
      const win = this.windowRegistry.get(windowId);

      if (!win) return;

      await this.tabs.remove(win.tabId);
      this.windowRegistry.delete(windowId);
    },

    get: async(windowId: string): Promise<ChromeWindow | null> => {
      const win = this.windowRegistry.get(windowId);

      if (!win) return null;

      const tab = await this.tabs.get(win.tabId);

      return {
        id:    windowId,
        state: win.state,
        tabs:  tab ? [tab] : [],
      };
    },
  };

  // =========================================================================
  // chrome.alarms
  // =========================================================================

  alarms = {
    create: async(name: string, alarmInfo: AlarmCreateInfo): Promise<void> => {
      // Clear any existing alarm with this name
      await this.alarms.clear(name);

      const now = Date.now();
      let scheduledTime: number;

      if (alarmInfo.when) {
        scheduledTime = alarmInfo.when;
      } else if (alarmInfo.delayInMinutes) {
        scheduledTime = now + alarmInfo.delayInMinutes * 60_000;
      } else if (alarmInfo.periodInMinutes) {
        scheduledTime = now + alarmInfo.periodInMinutes * 60_000;
      } else {
        throw new Error('[ChromeApi] alarms.create requires when, delayInMinutes, or periodInMinutes');
      }

      const alarm: ChromeAlarm = {
        name,
        scheduledTime,
        periodInMinutes: alarmInfo.periodInMinutes,
      };

      const delay = Math.max(0, scheduledTime - now);

      const fireAlarm = () => {
        this.alarmEvent.emit(alarm);

        if (alarmInfo.periodInMinutes) {
          // Set up repeating interval after initial fire
          alarm.scheduledTime = Date.now() + alarmInfo.periodInMinutes * 60_000;
          const interval = setInterval(() => {
            alarm.scheduledTime = Date.now() + alarmInfo.periodInMinutes! * 60_000;
            this.alarmEvent.emit(alarm);
          }, alarmInfo.periodInMinutes * 60_000);

          this.alarmTimers.set(name, { timer: interval, alarm });
        } else {
          this.alarmTimers.delete(name);
        }
      };

      const timer = setTimeout(fireAlarm, delay);

      this.alarmTimers.set(name, { timer, alarm });
      console.log(`[ChromeApi] Alarm created: ${ name } (fires in ${ Math.round(delay / 1000) }s)`);
    },

    get: async(name: string): Promise<ChromeAlarm | null> => {
      const entry = this.alarmTimers.get(name);

      return entry?.alarm ?? null;
    },

    getAll: async(): Promise<ChromeAlarm[]> => {
      return [...this.alarmTimers.values()].map((e) => e.alarm);
    },

    clear: async(name: string): Promise<boolean> => {
      const entry = this.alarmTimers.get(name);

      if (!entry) return false;

      clearTimeout(entry.timer as any);
      clearInterval(entry.timer as any);
      this.alarmTimers.delete(name);

      return true;
    },

    clearAll: async(): Promise<boolean> => {
      for (const [name] of this.alarmTimers) {
        await this.alarms.clear(name);
      }

      return true;
    },

    onAlarm: this.alarmEvent as ChromeEvent<[ChromeAlarm]>,
  };

  // =========================================================================
  // chrome.webRequest
  // =========================================================================

  webRequest = {
    onBeforeRequest:      this.webReqBeforeRequest as ChromeEvent<[WebRequestDetails]>,
    onBeforeSendHeaders:  this.webReqBeforeSendHeaders as ChromeEvent<[WebRequestHeadersDetails]>,
    onHeadersReceived:    this.webReqHeadersReceived as ChromeEvent<[WebRequestResponseDetails]>,
    onCompleted:          this.webReqCompleted as ChromeEvent<[WebRequestResponseDetails]>,
    onErrorOccurred:      this.webReqErrorOccurred as ChromeEvent<[WebRequestDetails & { error: string }]>,
  };

  // =========================================================================
  // chrome.contextMenus
  // =========================================================================

  contextMenus = {
    create: (props: ContextMenuCreateProperties): string => {
      const id = props.id || `ctx-${ ++this.contextMenuCounter }`;

      this.contextMenuItems.set(id, { ...props, id });

      return id;
    },

    update: async(id: string, props: ContextMenuUpdateProperties): Promise<void> => {
      const item = this.contextMenuItems.get(id);

      if (item) {
        Object.assign(item, props);
      }
    },

    remove: async(id: string): Promise<void> => {
      this.contextMenuItems.delete(id);
    },

    removeAll: async(): Promise<void> => {
      this.contextMenuItems.clear();
    },

    onClicked: this.contextMenuClickedEvent as ChromeEvent<[ContextMenuClickInfo, ChromeTab | null]>,
  };

  /**
   * Called from context menu action handlers to dispatch click events
   * for registered chrome.contextMenus items.
   */
  emitContextMenuClick(info: ContextMenuClickInfo, tab: ChromeTab | null): void {
    this.contextMenuClickedEvent.emit(info, tab);
  }

  /** Get all registered context menu items (for rendering in the context menu UI). */
  getContextMenuItems(): ContextMenuCreateProperties[] {
    return [...this.contextMenuItems.values()];
  }

  // =========================================================================
  // chrome.notifications
  // =========================================================================

  notifications = {
    create: async(notificationId: string, options: NotificationOptions): Promise<string> => {
      const notification = new Electron.Notification({
        title:  options.title,
        body:   options.message,
        icon:   options.iconUrl || undefined,
        silent: options.silent,
      });

      notification.on('click', () => {
        this.notificationClickedEvent.emit(notificationId);
      });

      notification.on('close', () => {
        this.activeNotifications.delete(notificationId);
        this.notificationClosedEvent.emit(notificationId, false);
      });

      this.activeNotifications.set(notificationId, notification);
      notification.show();

      return notificationId;
    },

    clear: async(notificationId: string): Promise<boolean> => {
      const notification = this.activeNotifications.get(notificationId);

      if (!notification) return false;

      notification.close();
      this.activeNotifications.delete(notificationId);

      return true;
    },

    onClicked: this.notificationClickedEvent as ChromeEvent<[string]>,
    onClosed:  this.notificationClosedEvent as ChromeEvent<[string, boolean]>,
  };

  // =========================================================================
  // chrome.webNavigation
  // =========================================================================

  webNavigation = {
    onBeforeNavigate: this.webNavBeforeNavigate as ChromeEvent<[WebNavigationDetails]>,
    onCommitted:      this.webNavCommitted as ChromeEvent<[WebNavigationDetails]>,
    onCompleted:      this.webNavCompleted as ChromeEvent<[WebNavigationDetails]>,
    onErrorOccurred:  this.webNavErrorOccurred as ChromeEvent<[WebNavigationErrorDetails]>,
  };

  /**
   * Attach webNavigation listeners to a tab's webContents.
   * Called when a tab is created to bridge Electron navigation events
   * into the chrome.webNavigation event system.
   */
  attachWebNavigationListeners(tabId: string, wc: Electron.WebContents): void {
    // did-start-navigation (not will-navigate): will-navigate only fires for
    // page-initiated navigations, missing address-bar, agent and loadURL ones.
    wc.on('did-start-navigation', (details: any, legacyUrl?: string, legacyInPlace?: boolean, legacyMainFrame?: boolean) => {
      const url = details?.url ?? legacyUrl;
      const isMainFrame = details?.isMainFrame ?? legacyMainFrame;
      const isSameDocument = details?.isSameDocument ?? legacyInPlace;

      if (!url || !isMainFrame || isSameDocument) return;
      this.webNavBeforeNavigate.emit({ tabId, url, timeStamp: Date.now() });
    });

    wc.on('did-navigate', (_event, url) => {
      this.webNavCommitted.emit({ tabId, url, timeStamp: Date.now() });
    });

    wc.on('did-finish-load', () => {
      this.webNavCompleted.emit({ tabId, url: wc.getURL(), timeStamp: Date.now() });

      // Also record in history
      this.recordHistoryVisit(wc.getURL(), wc.getTitle());
    });

    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;

      this.webNavErrorOccurred.emit({
        tabId,
        url:       validatedURL,
        timeStamp: Date.now(),
        error:     `${ errorDescription } (${ errorCode })`,
      });
    });
  }

  // =========================================================================
  // chrome.commands
  // =========================================================================

  commands = {
    getAll: async(): Promise<ChromeCommand[]> => {
      return [...this.registeredCommands.values()];
    },

    onCommand: this.commandEvent as ChromeEvent<[string]>,
  };

  /**
   * Register a keyboard command. Wraps Electron's before-input-event pattern.
   */
  registerCommand(command: ChromeCommand, window: Electron.BrowserWindow): void {
    this.registeredCommands.set(command.name, command);

    // Parse shortcut string (e.g., "Ctrl+Shift+Y") into key components
    const parts = command.shortcut.toLowerCase().split('+');
    const key = parts.pop() || '';
    const modifiers = {
      ctrl:  parts.includes('ctrl') || parts.includes('control'),
      shift: parts.includes('shift'),
      alt:   parts.includes('alt'),
      meta:  parts.includes('meta') || parts.includes('command') || parts.includes('cmd'),
    };

    window.webContents.on('before-input-event', (_event, input) => {
      if (
        input.type === 'keyDown' &&
        input.key.toLowerCase() === key &&
        !!input.control === modifiers.ctrl &&
        !!input.shift === modifiers.shift &&
        !!input.alt === modifiers.alt &&
        !!input.meta === modifiers.meta
      ) {
        this.commandEvent.emit(command.name);
      }
    });
  }

  // =========================================================================
  // chrome.tts
  // =========================================================================

  tts = {
    speak: async(utterance: string, _options?: TtsOptions): Promise<void> => {
      this.ttsEvent.emit({ type: 'start' });

      try {
        // Use the IPC channel that TTSPlayerService listens on
        const { ipcMain } = Electron;
        // Invoke the audio-speak handler directly
        const result = await new Promise<void>((resolve, reject) => {
          // Send through the renderer's TTS pipeline via IPC
          const mainWindow = this.ownerWindow();

          if (mainWindow && !mainWindow.isDestroyed()) {
            mainWindow.webContents.send('chrome-api:tts:speak', utterance);
            resolve();
          } else {
            reject(new Error('No main window available for TTS'));
          }
        });

        this.ttsEvent.emit({ type: 'end' });
      } catch (err) {
        this.ttsEvent.emit({ type: 'error' });
        console.error('[ChromeApi] TTS speak failed:', err);
      }
    },

    stop: (): void => {
      const mainWindow = this.ownerWindow();

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('chrome-api:tts:stop');
      }
    },

    getVoices: async(): Promise<TtsVoice[]> => {
      // Return the system default — actual voice enumeration happens renderer-side
      return [{ voiceName: 'System Default', lang: 'en-US' }];
    },

    onEvent: this.ttsEvent as ChromeEvent<[{ type: 'start' | 'end' | 'error'; charIndex?: number }]>,
  };

  // =========================================================================
  // chrome.action (Tier 2)
  // =========================================================================

  action = {
    setIcon: async(details: ActionSetIconDetails): Promise<void> => {
      this.actionState.icon = details.path || '';
    },

    setBadgeText: async(details: ActionSetBadgeDetails): Promise<void> => {
      this.actionState.badgeText = details.text;
    },

    setBadgeBackgroundColor: async(details: { color: string; tabId?: string }): Promise<void> => {
      this.actionState.badgeColor = details.color;
    },

    setTitle: async(details: ActionSetTitleDetails): Promise<void> => {
      this.actionState.title = details.title;
    },

    onClicked: this.actionClickedEvent as ChromeEvent<[ChromeTab]>,
  };

  /** Get current action state (for rendering the toolbar button). */
  getActionState(): { icon: string; badgeText: string; badgeColor: string; title: string } {
    return { ...this.actionState };
  }

  // =========================================================================
  // chrome.downloads (Tier 2)
  // =========================================================================

  downloads = {
    download: async(options: DownloadOptions): Promise<string> => {
      const downloadId = `dl-${ ++this.downloadCounter }-${ Date.now() }`;
      const item: DownloadItem = {
        id:            downloadId,
        url:           options.url,
        filename:      options.filename || '',
        state:         'in_progress',
        bytesReceived: 0,
        totalBytes:    -1,
        startTime:     Date.now(),
      };

      this.activeDownloads.set(downloadId, item);
      this.downloadCreatedEvent.emit(item);

      // Download in the BROWSER session (the user's cookies, and where our
      // will-download listener lives). This used to call downloadURL on the
      // main window — the default session — so the listener never fired, the
      // item sat "in_progress" forever and the file came down without the
      // user's login. Match on URL so a download the user starts at the same
      // moment isn't claimed by this request.
      const sess = getBrowserSession();
      const onWillDownload = (_event: Electron.Event, electronItem: Electron.DownloadItem) => {
        const chain = electronItem.getURLChain?.() ?? [];
        if (electronItem.getURL() !== options.url && !chain.includes(options.url)) return;
        sess.removeListener('will-download', onWillDownload);
        clearTimeout(claimTimeout);
        this.electronDownloads.set(downloadId, electronItem);

        if (options.filename) {
          electronItem.setSavePath(options.filename);
        }

        item.totalBytes = electronItem.getTotalBytes();
        item.filename = electronItem.getFilename();

        electronItem.on('updated', (_e, state) => {
          item.bytesReceived = electronItem.getReceivedBytes();
          item.state = state === 'progressing' ? 'in_progress' : 'interrupted';
          this.downloadChangedEvent.emit({ id: downloadId, state: { current: item.state } });
        });

        electronItem.once('done', (_e, state) => {
          this.electronDownloads.delete(downloadId);
          item.state = state === 'completed' ? 'complete' : 'interrupted';
          item.bytesReceived = electronItem.getReceivedBytes();
          this.downloadChangedEvent.emit({ id: downloadId, state: { current: item.state } });
        });
      };
      // If the server never starts a download (e.g. it serves a page), stop
      // listening and report the item as interrupted instead of leaking.
      const claimTimeout = setTimeout(() => {
        sess.removeListener('will-download', onWillDownload);
        if (item.state === 'in_progress' && !this.electronDownloads.has(downloadId)) {
          item.state = 'interrupted';
          this.downloadChangedEvent.emit({ id: downloadId, state: { current: 'interrupted' } });
        }
      }, 60_000);
      claimTimeout.unref?.();

      sess.on('will-download', onWillDownload);
      sess.downloadURL(options.url);

      return downloadId;
    },

    search: async(query: DownloadQuery): Promise<DownloadItem[]> => {
      let results = [...this.activeDownloads.values()];

      if (query.state) results = results.filter((d) => d.state === query.state);
      if (query.filename) results = results.filter((d) => d.filename.includes(query.filename!));
      if (query.url) results = results.filter((d) => d.url.includes(query.url!));

      return results;
    },

    cancel: async(downloadId: string): Promise<void> => {
      const item = this.activeDownloads.get(downloadId);
      this.electronDownloads.get(downloadId)?.cancel();

      if (item && item.state === 'in_progress') {
        item.state = 'interrupted';
        this.downloadChangedEvent.emit({ id: downloadId, state: { current: 'interrupted' } });
      }
    },

    pause: async(downloadId: string): Promise<void> => {
      this.electronDownloads.get(downloadId)?.pause();
    },

    resume: async(downloadId: string): Promise<void> => {
      const electronItem = this.electronDownloads.get(downloadId);
      if (electronItem?.canResume()) electronItem.resume();
    },

    onCreated: this.downloadCreatedEvent as ChromeEvent<[DownloadItem]>,
    onChanged: this.downloadChangedEvent as ChromeEvent<[{ id: string; state?: { current: string } }]>,
  };

  // ---------------------------------------------------------------------------
  // chrome.bookmarks — backed by the browser_bookmarks table (see chromeBookmarks.ts)
  // ---------------------------------------------------------------------------

  bookmarks = createChromeBookmarks();

  // =========================================================================
  // chrome.history (Tier 2)
  // =========================================================================

  history = {
    search: async(query: HistoryQuery): Promise<HistoryItem[]> => {
      await this.ensureHistoryLoaded();

      let results = this.historyItems;

      if (query.text) {
        const text = query.text.toLowerCase();

        results = results.filter((h) =>
          h.url.toLowerCase().includes(text) || h.title.toLowerCase().includes(text),
        );
      }
      if (query.startTime) results = results.filter((h) => h.lastVisitTime >= query.startTime!);
      if (query.endTime) results = results.filter((h) => h.lastVisitTime <= query.endTime!);

      results.sort((a, b) => b.lastVisitTime - a.lastVisitTime);

      if (query.maxResults) results = results.slice(0, query.maxResults);

      return results;
    },

    addUrl: async(details: { url: string; title?: string }): Promise<void> => {
      await this.recordHistoryVisit(details.url, details.title || '');
    },

    deleteUrl: async(details: { url: string }): Promise<void> => {
      await this.ensureHistoryLoaded();
      this.historyItems = this.historyItems.filter((h) => h.url !== details.url);
      await this.persistHistory();

      // Bridge: also remove from ConversationHistoryModel
      try {
        const { ConversationHistoryModel } = await import('@pkg/agent/database/models/ConversationHistoryModel');

        await ConversationHistoryModel.deleteConversation(`chrome-hist-${ encodeURIComponent(details.url) }`);
      } catch { /* best-effort */ }
    },

    deleteAll: async(): Promise<void> => {
      this.historyItems = [];
      await this.persistHistory();
    },

    onVisited: this.historyVisitedEvent as ChromeEvent<[HistoryItem]>,
  };

  /** Record a URL visit (called from webNavigation.onCompleted and history.addUrl). */
  private async recordHistoryVisit(url: string, title: string): Promise<void> {
    if (!url || url.startsWith('data:') || url.startsWith('about:')) return;

    await this.ensureHistoryLoaded();

    const existing = this.historyItems.find((h) => h.url === url);

    if (existing) {
      existing.lastVisitTime = Date.now();
      existing.visitCount++;
      if (title) existing.title = title;
      this.historyVisitedEvent.emit(existing);
    } else {
      const item: HistoryItem = {
        id:            `hist-${ ++this.historyCounter }`,
        url,
        title:         title || url,
        lastVisitTime: Date.now(),
        visitCount:    1,
      };

      this.historyItems.push(item);
      this.historyVisitedEvent.emit(item);
    }

    await this.persistHistory();

    // Bridge: also record in ConversationHistoryModel for unified history
    try {
      const { ConversationHistoryModel } = await import('@pkg/agent/database/models/ConversationHistoryModel');

      await ConversationHistoryModel.recordConversation({
        id:    `chrome-hist-${ encodeURIComponent(url) }`,
        type:  'browser',
        title: title || url,
        url,
      });
    } catch {
      // ConversationHistoryModel may not be ready yet — best-effort
    }
  }

  private async ensureHistoryLoaded(): Promise<void> {
    if (this.historyLoaded) return;
    this.historyLoaded = true;

    try {
      const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');
      const data = await SullaSettingsModel.get('chrome.history.items');

      if (Array.isArray(data)) {
        this.historyItems = data;
        this.historyCounter = data.length;
      }
    } catch {
      // First run or DB not ready — start empty
    }
  }

  private async persistHistory(): Promise<void> {
    try {
      const { SullaSettingsModel } = await import('@pkg/agent/database/models/SullaSettingsModel');

      // Keep last 1000 entries
      if (this.historyItems.length > 1000) {
        this.historyItems.sort((a, b) => b.lastVisitTime - a.lastVisitTime);
        this.historyItems = this.historyItems.slice(0, 1000);
      }

      await SullaSettingsModel.set('chrome.history.items', this.historyItems, 'json');
    } catch (err) {
      console.error('[ChromeApi] Failed to persist history:', err);
    }
  }

  // =========================================================================
  // chrome.sidePanel (Tier 2)
  // =========================================================================

  /** Notify the main renderer that side panel state changed so browser tabs can adjust bounds. */
  private notifySidePanelState(open: boolean, width: number, tabId?: string): void {
    const mainWindow = tabId ? this.sidePanelOwners.get(tabId) ?? this.ownerWindow(tabId) : this.ownerWindow();

    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('side-panel:state-changed', { open, width, tabId });
    }
  }

  /** Hide the currently visible side panel (detach from window) without destroying it. */
  private hideSidePanel(): void {
    const mainWindow = this.ownerWindow();
    const tabId = this.activeSidePanel(mainWindow);
    if (!tabId || !mainWindow) return;
    const view = this.sidePanelViews.get(tabId);

    if (view && mainWindow) {
      try { mainWindow.contentView.removeChildView(view) } catch { /* already detached */ }
    }
    this.notifySidePanelState(false, 0, tabId);
    this.sidePanelActiveByWindow.delete(mainWindow.id);
    this.sidePanelActiveTabId = null;
  }

  /** Show an existing side panel view for a tab (attach to window). */
  private showSidePanelForTab(tabId: string): void {
    const view = this.sidePanelViews.get(tabId);
    const mainWindow = this.sidePanelOwners.get(tabId) ?? this.ownerWindow(tabId);

    if (!view || !mainWindow) return;

    mainWindow.contentView.addChildView(view);
    this.sidePanelActiveTabId = tabId;
    this.sidePanelActiveByWindow.set(mainWindow.id, tabId);
    // Notify renderer — it will position the panel via setBounds
    this.notifySidePanelState(true, 0, tabId);
  }

  sidePanel = {
    open: async(options: { tabId?: string }): Promise<void> => {
      const tabId = options.tabId || '__global__';

      const mainWindow = this.ownerWindow(options.tabId);

      if (!mainWindow) return;

      // If a different tab's panel is currently visible, hide it first
      if (this.activeSidePanel(mainWindow) && this.activeSidePanel(mainWindow) !== tabId) {
        const oldTabId = this.activeSidePanel(mainWindow)!;
        const oldView = this.sidePanelViews.get(oldTabId);
        if (oldView) try { mainWindow.contentView.removeChildView(oldView) } catch { /* detached */ }
        this.notifySidePanelState(false, 0, oldTabId);
        this.sidePanelActiveByWindow.delete(mainWindow.id);
      }

      // If this tab already has a panel, just show it
      if (this.sidePanelViews.has(tabId)) {
        if (this.activeSidePanel(mainWindow) !== tabId) {
          this.showSidePanelForTab(tabId);
        }

        return;
      }

      // Create a new side panel view for this tab
      const { webRoot } = require('@pkg/window');
      const sidePanelUrl = `${ webRoot }/side-panel.html#tabId=${ encodeURIComponent(tabId) }`;

      const view = new WebContentsView({
        webPreferences: {
          webSecurity:      false,
          contextIsolation: false,
          nodeIntegration:  true,
          webviewTag:       false,
        },
      });

      this.sidePanelViews.set(tabId, view);
      this.sidePanelOwners.set(tabId, mainWindow);

      // Start with a temporary 1x1 bounds — the renderer will set real bounds
      // via setBounds() after it calculates the tab area split.
      view.setBounds({ x: 0, y: 0, width: 1, height: 1 });

      mainWindow.contentView.addChildView(view);

      // Capture console output from the side panel renderer for debugging
      view.webContents.on('console-message', (_event, level, message, line) => {
        const method = level === 2 ? 'warn' : level === 3 ? 'error' : 'log';

        console[method](`[SidePanel:${ tabId }@${ line }] ${ message }`);
      });

      console.log(`[ChromeApi] sidePanel.open: loading ${ sidePanelUrl } for tab ${ tabId }`);
      view.webContents.loadURL(sidePanelUrl).catch((err: Error) => {
        console.error('[ChromeApi] sidePanel load failed:', err);
      });

      this.sidePanelActiveTabId = tabId;
      this.sidePanelActiveByWindow.set(mainWindow.id, tabId);

      // Notify renderer so it recalculates bounds (splits tab area)
      this.notifySidePanelState(true, 0, tabId);
    },

    close: async(options: { tabId?: string; all?: boolean }): Promise<void> => {
      const requestWindow = this.ownerWindow(options.tabId);
      const tabId = options.tabId || this.activeSidePanel(requestWindow);

      if (!options.all && tabId) {
        // Close a specific tab's panel (or the active one)
        const view = this.sidePanelViews.get(tabId);

        if (!view) return;

        const mainWindow = this.sidePanelOwners.get(tabId) ?? this.ownerWindow(tabId);

        if (mainWindow) {
          try { mainWindow.contentView.removeChildView(view) } catch { /* already detached */ }
        }

        (view.webContents as any).close?.();
        this.sidePanelViews.delete(tabId);
        this.sidePanelOwners.delete(tabId);

        if (requestWindow && this.activeSidePanel(requestWindow) === tabId) {
          this.sidePanelActiveTabId = null;
          if (mainWindow) this.sidePanelActiveByWindow.delete(mainWindow.id);
          this.notifySidePanelState(false, 0, tabId);
        }
      } else {
        // Close all panels (e.g. overlay guard)
        for (const [panelTabId, view] of this.sidePanelViews) {
          const mainWindow = this.sidePanelOwners.get(panelTabId) ?? this.ownerWindow(panelTabId);
          if (mainWindow) {
            try { mainWindow.contentView.removeChildView(view) } catch { /* */ }
          }
          (view.webContents as any).close?.();
        }

        this.sidePanelViews.clear();
        this.sidePanelOwners.clear();
        this.sidePanelActiveTabId = null;
        this.sidePanelActiveByWindow.clear();

        this.notifySidePanelState(false, 0);
      }
    },

    /**
     * Called when the user switches tabs — hides/shows the correct panel.
     */
    switchTab: async(tabId: string): Promise<void> => {
      const owner = this.ownerWindow(tabId);
      const activeTabId = this.activeSidePanel(owner);
      console.log(`[ChromeApi] sidePanel.switchTab: tabId=${ tabId }, activeTab=${ activeTabId }, hasView=${ this.sidePanelViews.has(tabId) }`);
      // Hide current panel if visible
      if (activeTabId) {
        const currentView = this.sidePanelViews.get(activeTabId);
        const mainWindow = owner;

        if (currentView && mainWindow) {
          try { mainWindow.contentView.removeChildView(currentView) } catch { /* */ }
        }
        if (owner) this.sidePanelActiveByWindow.delete(owner.id);
        this.sidePanelActiveTabId = null;
      }

      // Show this tab's panel if it has one
      if (this.sidePanelViews.has(tabId)) {
        this.showSidePanelForTab(tabId);
      } else {
        this.notifySidePanelState(false, 0);
      }
    },

    setOptions: async(options: SidePanelOptions): Promise<void> => {
      this.sidePanelOptions = { ...this.sidePanelOptions, ...options };
    },

    getOptions: async(): Promise<SidePanelOptions> => {
      return { ...this.sidePanelOptions };
    },

    /** Set the bounds of the active side panel view (called from renderer). */
    setBounds: async(bounds: Electron.Rectangle): Promise<void> => {
      const tabId = this.activeSidePanel();
      if (!tabId) return;
      const view = this.sidePanelViews.get(tabId);

      if (view) {
        view.setBounds(bounds);
      }
    },

    /**
     * Send a prompt (with optional tab context and attachments) to the active side panel.
     * @param payload  String prompt for backwards compat, or a rich context object.
     */
    sendPrompt: async(payload: string | SidePanelPromptPayload): Promise<void> => {
      const activeTabId = this.activeSidePanel();
      console.log(`[ChromeApi] sidePanel.sendPrompt: activeTab=${ activeTabId }, viewCount=${ this.sidePanelViews.size }`);
      if (!activeTabId) {
        console.warn('[ChromeApi] sidePanel.sendPrompt: no active tab');

        return;
      }
      const view = this.sidePanelViews.get(activeTabId);

      if (!view) {
        console.warn(`[ChromeApi] sidePanel.sendPrompt: no view for tab ${ activeTabId }`);

        return;
      }

      const wc = view.webContents;

      // Wait for the Vue app to be ready. The page may still be loading
      // (isLoading) or may not have started navigation yet (URL is about:blank).
      const currentUrl = wc.getURL();

      console.log(`[ChromeApi] sidePanel.sendPrompt: url=${ currentUrl }, isLoading=${ wc.isLoading() }`);

      if (wc.isLoading() || !currentUrl || currentUrl === 'about:blank' || currentUrl === '') {
        console.log('[ChromeApi] sidePanel.sendPrompt: waiting for did-finish-load...');
        await new Promise<void>((resolve) => {
          wc.once('did-finish-load', () => resolve());
        });
        // Give the Vue app a tick to mount and register its IPC listeners
        await new Promise<void>((resolve) => setTimeout(resolve, 100));
        console.log('[ChromeApi] sidePanel.sendPrompt: page loaded, sending prompt');
      }

      // Normalize string payloads into the rich format
      const data: SidePanelPromptPayload = typeof payload === 'string'
        ? { prompt: payload }
        : payload;

      wc.send('side-panel:set-prompt', data);
    },
  };

  // =========================================================================
  // chrome.runtime
  // =========================================================================

  runtime = {
    sendMessage: async(message: RuntimeMessage): Promise<unknown> => {
      return new Promise((resolve) => {
        let responded = false;
        const sendResponse = (response: unknown) => {
          if (!responded) {
            responded = true;
            resolve(response);
          }
        };

        this.runtimeMessageEvent.emit(message, { id: 'sulla-main' }, sendResponse);

        // If no listener called sendResponse synchronously, resolve with undefined
        setTimeout(() => {
          if (!responded) {
            resolve(undefined);
          }
        }, 0);
      });
    },

    onMessage: this.runtimeMessageEvent as ChromeEvent<[RuntimeMessage, { id: string }, (response: unknown) => void]>,
  };

  // =========================================================================
  // Internal helpers
  // =========================================================================

  /**
   * Build a ChromeTab object from a tabId by checking both visible and hidden views.
   */
  private async buildTabInfo(tabId: string, caller?: TabCaller): Promise<ChromeTab | null> {
    const hiddenView = this.hiddenViews.get(tabId);

    if (hiddenView) {
      if (caller) this.assertTabAccess(tabId, caller);
      const wc = hiddenView.webContents;

      return {
        id:     tabId,
        url:    wc.getURL(),
        title:  wc.getTitle(),
        active: false,
        status: wc.isLoading() ? 'loading' : 'complete',
        hidden: true,
      };
    }

    // Check the managed tab views
    const wc = this.tabViewManager.getWebContents(tabId);

    if (wc) {
      if (caller) this.assertTabAccess(tabId, caller);
      const activeAssetId = tabRegistry.getActiveAssetId();

      return {
        id:     tabId,
        url:    wc.getURL(),
        title:  wc.getTitle(),
        active: tabId === activeAssetId,
        status: wc.isLoading() ? 'loading' : 'complete',
        hidden: false,
      };
    }

    // Try to get info from the bridge registry (for non-WebContentsView tabs)
    const assets = (caller ? tabRegistry.list(caller) : tabRegistry.list())
      .map(t => ({ assetId: t.assetId, title: t.title, url: t.url, isInjected: !t.isLoading }));
    const asset = assets.find((a) => a.assetId === tabId);

    if (asset) {
      const activeAssetId = tabRegistry.getActiveAssetId();

      return {
        id:     tabId,
        url:    asset.url,
        title:  asset.title,
        active: tabId === activeAssetId,
        status: 'complete',
        hidden: false,
      };
    }

    return null;
  }

  private toChromeCookie(cookie: Electron.Cookie): ChromeCookie {
    return {
      name:           cookie.name,
      value:          cookie.value,
      domain:         cookie.domain || '',
      path:           cookie.path || '/',
      secure:         cookie.secure || false,
      httpOnly:       cookie.httpOnly || false,
      sameSite:       cookie.sameSite || 'unspecified',
      expirationDate: cookie.expirationDate,
    };
  }
}

// ---------------------------------------------------------------------------
// Convenience singleton accessor
// ---------------------------------------------------------------------------

let _chromeApi: ChromeApiService | undefined;

export function getChromeApi(): ChromeApiService {
  if (!_chromeApi) {
    const { BrowserTabViewManager } = require('@pkg/window/browserTabViewManager');

    _chromeApi = ChromeApiService.getInstance(BrowserTabViewManager.getInstance());
  }

  return _chromeApi;
}
