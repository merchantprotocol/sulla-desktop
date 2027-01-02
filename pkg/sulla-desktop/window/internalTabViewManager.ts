// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later

import path from 'path';

import Electron, { WebContentsView } from 'electron';

import { agentWindowUrl } from './agentWindowUrl';
import { ChatViewSurfaceRefresher } from './ChatViewSurfaceRefresher';
import { ChatViewOnScreenProbe, ChatViewPixelAnalyzer, ChildViewInspector, TabViewLayoutDebugLog, type ChildViewIdentity, type ChatViewOnScreenReport, type OnScreenProbePhase } from './ChatViewOnScreenProbe';
import { HiddenTabReleaser, type HiddenTabReleaseClock } from '../shared/HiddenTabReleaser';
import { TAB_OPEN_RENDERER_MARKS, type TabOpenRendererMark } from '../shared/TabOpenTiming';
import { isChatTabActivitySnapshot, type ChatTabActivitySnapshot } from '../shared/ChatTabActivity';
import type { DecisionRecord } from '../shared/decisions';
import { sanitizeTabTitle } from '../shared/TabStripPopup';

import { CHAT_VIEW_NATIVE_BACKGROUND, STARTUP_BACKGROUND } from '@pkg/config/theme';
import { FilesPreviewFrameNavigationGuard } from '@pkg/main/FilesPreviewFrameNavigationGuard';
import { IntegrationPanelFrameNavigationGuard } from '@pkg/main/IntegrationPanelFrameNavigationGuard';
import { INTEGRATION_PANEL_GUEST_PARTITION } from '@pkg/shared/integrationPanelGuest';
import { AppStartupTelemetry } from '@pkg/main/startup/AppStartupTelemetry';
import { TabOpenTelemetry, type TabRevealReason } from '@pkg/main/TabOpenTelemetry';
import { WorkspaceTabRequestValidator } from '@pkg/shared/workspaceTabRequest';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';

type HostLayoutListener = (bounds: Electron.Rectangle | null, raised: boolean) => void;

interface InternalTabView {
  id: string;
  view?: WebContentsView;
  owner: Electron.BrowserWindow;
  windowKey: string;
  bounds: Electron.Rectangle;
  visible: boolean;
  attached: boolean;
  loadFinished: boolean;
  repaintedForAttachment: boolean;
  crashed: boolean;
  transferring: boolean;
  releasing: boolean;
  turnActive: boolean;
  microphoneActive: boolean;
  draftDirty: boolean;
  releaseCloseTimer?: unknown;
  running?: boolean;
  activity?: ChatTabActivitySnapshot;
  activityForwarded: boolean;
  descriptor?: unknown;
  agentFilesSurface?: boolean;
  agentFilesSurfaceLoadStarted?: boolean;
}

export interface InternalTabViewManagerOptions {
  hiddenTabTimeoutMs?: number;
  hiddenTabRetryMs?: number;
  beforeUnloadTimeoutMs?: number;
  clock?: HiddenTabReleaseClock;
}

export interface InternalTabRenameResult {
  delivered:       boolean;
  sanitized:       string;
  isChat:          boolean;
  conversationId?: string;
  historyIds?:     string[];
}

/** Owns one isolated Electron renderer for each mounted internal tab. */
export class InternalTabViewManager {
  private static instance: InternalTabViewManager;
  private readonly tabs = new Map<string, InternalTabView>();
  private readonly hostLayoutListeners = new Map<InternalTabView, Set<HostLayoutListener>>();
  private readonly hostDisposalListeners = new Map<string, Set<() => void>>();
  private readonly chromeReadyOwners = new Set<number>();
  private readonly selectedTabIds = new Map<number, string>();
  private shuttingDown = false;
  private readonly chromeReadyTimers = new Map<number, ReturnType<typeof setTimeout>>();
  private readonly clock: HiddenTabReleaseClock;
  private readonly hiddenTabReleaser: HiddenTabReleaser;
  private readonly beforeUnloadTimeoutMs: number;
  private readonly tabOpenTelemetry: TabOpenTelemetry;
  private readonly surfaceRefresher: ChatViewSurfaceRefresher;
  private readonly onScreenProbe: ChatViewOnScreenProbe;
  private readonly tabViewLayoutLog: TabViewLayoutDebugLog;
  private readonly previewFrameNavigationGuard = new FilesPreviewFrameNavigationGuard();

  static getInstance(): InternalTabViewManager {
    this.instance ??= new InternalTabViewManager();
    return this.instance;
  }

  constructor(options: InternalTabViewManagerOptions = {}) {
    this.clock = options.clock ?? {
      now: () => Date.now(),
      setTimeout: (callback, delayMs) => globalThis.setTimeout(callback, delayMs),
      clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
    };
    this.beforeUnloadTimeoutMs = Math.max(0, options.beforeUnloadTimeoutMs ?? 3_000);
    this.surfaceRefresher = new ChatViewSurfaceRefresher(this.clock);
    // On-screen telemetry: [TabOpen] is complete only when the chat view is proven on screen.
    const childViews = new ChildViewInspector(view => this.identifyChildView(view));
    this.onScreenProbe = new ChatViewOnScreenProbe(childViews, new ChatViewPixelAnalyzer(), {
      setTimeout:   (callback, delayMs) => { const handle = globalThis.setTimeout(callback, delayMs); (handle as { unref?: () => void }).unref?.(); return handle; },
      clearTimeout: handle => globalThis.clearTimeout(handle as ReturnType<typeof globalThis.setTimeout>),
    });
    this.tabViewLayoutLog = new TabViewLayoutDebugLog(childViews, process.env.SULLA_DEBUG_TAB_VIEWS === '1', line => Logging.sulla.info(line));
    this.tabOpenTelemetry = new TabOpenTelemetry(line => Logging.sulla.info(line), () => Date.now(), undefined, undefined, {
      onScreen:  { check: (tabId, phase) => this.checkTabOnScreen(tabId, phase) },
      writeWarn: line => Logging.sulla.warn(line),
    });
    this.hiddenTabReleaser = new HiddenTabReleaser(this.clock, {
      timeoutMs: options.hiddenTabTimeoutMs,
      retryMs: options.hiddenTabRetryMs,
      isHidden: tabId => {
        const tab = this.tabs.get(tabId);

        return !!tab && !tab.visible && this.isReleasableChatTab(tab);
      },
      canRelease: tabId => this.canReleaseHiddenTab(tabId),
      release: tabId => this.releaseHiddenTab(tabId),
    });
  }

  private createView(tabId: string, tab: InternalTabView, loadImmediately = true): WebContentsView {
    const view = new WebContentsView({ webPreferences: {
      devTools: !Electron.app.isPackaged,
      nodeIntegration: true,
      contextIsolation: false,
      webviewTag: true,
      webSecurity: false,
      ...(tab.agentFilesSurface ? { preload: path.join(paths.resources, 'filesSurfacePreload.js') } : {}),
      backgroundThrottling: !tab.agentFilesSurface && !this.isReleasableChatTab(tab) && !(tab.descriptor && typeof tab.descriptor === 'object'
        && (tab.descriptor as { mode?: unknown }).mode === 'capture-studio'),
    } });
    view.setBackgroundColor(this.isReleasableChatTab(tab) ? CHAT_VIEW_NATIVE_BACKGROUND : STARTUP_BACKGROUND);
    tab.view = view;
    tab.attached = false;
    tab.loadFinished = false;
    tab.repaintedForAttachment = false;
    tab.crashed = false;
    tab.releasing = false;
    tab.activityForwarded = false;
    this.tabOpenTelemetry.mark(tabId, 'viewCreated');
    view.setVisible(tab.visible);
    this.installPreviewContainment(view.webContents);
    // Only a new top-level document resets load state. did-start-loading also fires for
    // iframes (HTML messages, artifacts), and did-finish-load never follows those.
    view.webContents.on('did-start-navigation', (_event: unknown, _url: string, isInPlace: boolean, isMainFrame: boolean) => {
      if (this.tabs.get(tabId) !== tab || tab.view !== view) return;
      if (!isMainFrame || isInPlace) return;
      tab.loadFinished = false;
      tab.repaintedForAttachment = false;
    });
    view.webContents.on('did-finish-load', () => {
      // The shell can still be settling its layout while the isolated host boots.
      // Ask it to re-read the live DOM rect rather than trusting activation bounds.
      if (this.tabs.get(tabId) !== tab || tab.view !== view || tab.owner.isDestroyed()) return;
      this.tabOpenTelemetry.mark(tabId, 'didFinishLoad');
      tab.loadFinished = true;
      tab.repaintedForAttachment = false;
      if (this.isReleasableChatTab(tab)) {
        if (!tab.visible) view.webContents.send('internal-tab-view:visibility', false);
        this.repaintChatViewWhenReady(tab);
      } else {
        view.webContents.send('internal-tab-view:visibility', tab.visible);
      }
      if (!tab.agentFilesSurface) tab.owner.webContents.send('internal-tab-view:loaded', tabId);
    });
    view.webContents.on('render-process-gone', () => {
      if (this.tabs.get(tabId) !== tab || tab.view !== view) return;
      this.tabOpenTelemetry.forget(tabId);
      tab.visible = false;
      tab.crashed = true;
      tab.releasing = false;
      tab.turnActive = false;
      tab.microphoneActive = false;
      tab.draftDirty = false;
      tab.loadFinished = false;
      tab.releaseCloseTimer !== undefined && this.clock.clearTimeout(tab.releaseCloseTimer);
      tab.releaseCloseTimer = undefined;
      this.hiddenTabReleaser.forget(tabId);
      this.clearChatRunning(tabId, tab);
      tab.attached = false;
      tab.repaintedForAttachment = false;
      try { tab.owner.contentView.removeChildView(view); } catch { /* already detached */ }
      this.notifyHostDisposed(tabId);
      if (!tab.agentFilesSurface && !tab.owner.isDestroyed()) tab.owner.webContents.send('internal-tab-view:crashed', tabId);
    });
    if (loadImmediately) this.loadView(tabId, tab, view);

    return view;
  }

  private loadView(tabId: string, tab: InternalTabView, view: WebContentsView): void {
    const timingQuery = this.isChatTabOpenTimingDescriptor(tab.descriptor) ? '&tabOpenTiming=1' : '';
    const url = agentWindowUrl(`tabHost=1&tabId=${ encodeURIComponent(tabId) }&windowKey=${ encodeURIComponent(tab.windowKey) }&startupId=${ encodeURIComponent(AppStartupTelemetry.startupId) }${ timingQuery }`);
    this.tabOpenTelemetry.mark(tabId, 'loadURLStart');
    void Promise.resolve(view.webContents.loadURL(url)).catch(() => undefined);
  }

  /** Mount a non-tab-strip Paper renderer for agent QA, parked beyond the owner window. */
  createAgentFilesSurface(
    owner: Electron.BrowserWindow,
    tabId: string,
    windowKey: string,
    descriptor: unknown,
    viewport: { width: number; height: number },
  ): Electron.WebContents {
    if (this.shuttingDown || owner.isDestroyed()) throw new Error('Main Sulla Desktop window is not available');
    if (!tabId || tabId.length > 128 || this.tabs.has(tabId)) throw new Error('Files surface id is invalid or already in use');
    if (!windowKey || !Number.isInteger(viewport.width) || viewport.width < 320 || viewport.width > 3840
      || !Number.isInteger(viewport.height) || viewport.height < 320 || viewport.height > 2160) {
      throw new Error('Files surface window key or viewport is invalid');
    }

    const tab: InternalTabView = {
      id: tabId,
      owner,
      windowKey,
      bounds: { x: -(viewport.width + 100), y: 0, width: viewport.width, height: viewport.height },
      visible: true,
      attached: false,
      loadFinished: false,
      repaintedForAttachment: false,
      crashed: false,
      transferring: false,
      releasing: false,
      turnActive: false,
      microphoneActive: false,
      draftDirty: false,
      activityForwarded: false,
      descriptor,
      agentFilesSurface: true,
    };
    this.tabs.set(tabId, tab);
    this.trackOwner(owner);
    try {
      const view = this.createView(tabId, tab, false);
      // This view is compositor-visible to Chromium but entirely off the owner
      // window's content area. It is intentionally absent from the tab strip.
      this.attach(tab);
      return view.webContents;
    } catch (error) {
      this.destroy(owner, tabId);
      throw error;
    }
  }

  /** Starts the first navigation only after the hidden Files shim is installed. */
  startAgentFilesSurface(tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab?.agentFilesSurface || !tab.view) throw new Error('Files surface not found');
    if (tab.agentFilesSurfaceLoadStarted) return;
    tab.agentFilesSurfaceLoadStarted = true;
    this.loadView(tabId, tab, tab.view);
  }

  activate(owner: Electron.BrowserWindow, tabId: string, windowKey: string, bounds: Electron.Rectangle, descriptor?: unknown, shellStart = Date.now()): void {
    let tab = this.tabs.get(tabId);
    if (tab?.agentFilesSurface) return;
    if (!tab) {
      tab = {
        id: tabId,
        owner,
        windowKey,
        bounds,
        visible:           true,
        attached:          false,
        loadFinished:      false,
        repaintedForAttachment: false,
        crashed:           false,
        transferring:      false,
        releasing:         false,
        turnActive:        false,
        microphoneActive:  false,
        draftDirty:        false,
        activityForwarded: false,
        descriptor,
      };
      this.tabs.set(tabId, tab);
      this.trackOwner(owner);
      this.armChromeReadyFallback(owner);
      if (this.isChatTabOpenTimingDescriptor(descriptor)) this.tabOpenTelemetry.start(tabId, shellStart, 'new');
      this.createView(tabId, tab);
    } else if (tab.owner !== owner) {
      this.moveToWindow(tabId, owner);
      tab = this.tabs.get(tabId)!;
    }
    tab.bounds = bounds;
    tab.windowKey = windowKey;
    const previousDocumentFile = this.extractDocumentFile(tab.descriptor);
    const nextDocumentFile = descriptor !== undefined ? this.extractDocumentFile(descriptor) : null;
    const shouldPushDocumentReload = !!nextDocumentFile
      && typeof nextDocumentFile.reloadNonce === 'number'
      && (previousDocumentFile?.reloadNonce === undefined || nextDocumentFile.reloadNonce > previousDocumentFile.reloadNonce)
      && !!tab.view
      && !tab.view.webContents.isDestroyed()
      && !tab.crashed;
    if (descriptor !== undefined) tab.descriptor = this.preserveMonotonicReloadNonce(tab.descriptor, descriptor);
    if (shouldPushDocumentReload && tab.view && nextDocumentFile) {
      tab.view.webContents.send('internal-tab-view:reload-document', tabId, nextDocumentFile);
    }
    this.selectedTabIds.set(owner.id, tabId);
    const revealed = !tab.visible; // on-screen telemetry
    tab.visible = true;
    this.hiddenTabReleaser.show(tabId);
    if (tab.releasing) {
      if (this.isChatTabOpenTimingDescriptor(tab.descriptor)) this.tabOpenTelemetry.start(tabId, shellStart, 'recreate');
      return;
    }
    if (!tab.view || tab.view.webContents.isDestroyed()) {
      if (tab.crashed) return;
      if (this.isChatTabOpenTimingDescriptor(tab.descriptor)) this.tabOpenTelemetry.start(tabId, shellStart, 'recreate');
      this.createView(tabId, tab);
    }
    if (tab.crashed) return;
    if (revealed) this.startRevealTelemetry(tab, shellStart, 'reshow'); // on-screen telemetry
    if (this.chromeReadyOwners.has(owner.id)) {
      this.attach(tab);
      this.forwardChatActivity(tabId, tab);
    }
  }

  recordOpenTiming(sender: Electron.WebContents, tabId: string, mark: unknown, timestamp: number): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.view?.webContents !== sender || !this.isChatTabOpenTimingDescriptor(tab.descriptor)) return;
    if (!TAB_OPEN_RENDERER_MARKS.includes(mark as TabOpenRendererMark)) return;
    this.tabOpenTelemetry.mark(tabId, mark as TabOpenRendererMark, timestamp);
    // Second surface nudge once the chat has really painted: did-finish-load comes before the
    // Vue app's first chat frame, so a stale surface after that would otherwise go unhealed.
    if (mark === 'firstChatPaint' && tab.view && this.isReleasableChatTab(tab) && this.isPresentedChatView(tab, tab.view)) {
      this.refreshChatSurface(tab, tab.view);
    }
  }

  /** Called after the shell chrome has mounted and its first frame has painted. */
  markChromeReady(owner: Electron.BrowserWindow): void {
    if (owner.isDestroyed() || this.shuttingDown) return;
    this.chromeReadyOwners.add(owner.id);
    const timer = this.chromeReadyTimers.get(owner.id);
    if (timer) clearTimeout(timer);
    this.chromeReadyTimers.delete(owner.id);
    owner.webContents.send('internal-tab-view:chrome-ready');
    for (const [tabId, tab] of this.tabs) {
      if (tab.owner !== owner || tab.crashed) continue;
      if (!tab.view || tab.releasing) continue;
      if (tab.agentFilesSurface) {
        if (tab.visible) this.attach(tab);
        continue;
      }
      if (tab.visible) this.attach(tab);
      this.refreshChatDecisions(tab);
      this.forwardChatActivity(tabId, tab);
    }
  }

  /** Decision changes must reach isolated chat renderers as well as the host shell. */
  broadcastDecisionChanged(record: DecisionRecord): void {
    for (const tab of this.tabs.values()) {
      if (tab.crashed || !this.isChatTabDescriptor(tab.descriptor) || !tab.view || tab.view.webContents.isDestroyed()) continue;
      tab.view.webContents.send('decisions:changed', record);
    }
  }

  /** Reconcile cached tab badges against the durable decision store after the shell reloads. */
  private refreshChatDecisions(tab: InternalTabView): void {
    if (tab.crashed || !this.isChatTabDescriptor(tab.descriptor) || !tab.view || tab.view.webContents.isDestroyed()) return;
    tab.view.webContents.send('decisions:refresh');
  }

  private armChromeReadyFallback(owner: Electron.BrowserWindow): void {
    if (this.shuttingDown || this.chromeReadyOwners.has(owner.id) || this.chromeReadyTimers.has(owner.id)) return;
    const timer = setTimeout(() => {
      this.chromeReadyTimers.delete(owner.id);
      if (owner.isDestroyed() || this.chromeReadyOwners.has(owner.id)) return;
      console.warn(`[InternalTabViewManager] shell startup readiness timed out after 5 minutes for window ${ owner.id }; revealing tabs`);
      this.markChromeReady(owner);
    }, 5 * 60_000);
    (timer as any).unref?.();
    this.chromeReadyTimers.set(owner.id, timer);
  }

  private attach(tab: InternalTabView): void {
    const view = tab.view;
    if (this.shuttingDown || tab.owner.isDestroyed() || tab.crashed || !tab.visible || !view || tab.releasing) return;
    if (tab.agentFilesSurface) {
      this.attachAgentFilesSurface(tab, view);
      return;
    }
    if (this.isReleasableChatTab(tab)) {
      this.attachChatView(tab, view);
      return;
    }
    view.setVisible(true);
    view.webContents.send('internal-tab-view:visibility', true);
    tab.owner.contentView.addChildView(view);
    tab.attached = true;
    view.setBounds(tab.bounds);
    this.tabOpenTelemetry.mark(tab.id, 'attached');
    this.tabViewLayoutLog.dump(tab.owner, 'attach', tab.id); // on-screen telemetry (SULLA_DEBUG_TAB_VIEWS=1)
    if (!tab.agentFilesSurface) this.notifyHostLayout(tab, true);
  }

  /** Attach the hidden Files renderer only after its native child has real viewport bounds. */
  private attachAgentFilesSurface(tab: InternalTabView, view: WebContentsView): void {
    view.setBounds(tab.bounds);
    view.setVisible(true);
    view.webContents.send('internal-tab-view:visibility', true);
    tab.owner.contentView.addChildView(view, 0);
    tab.attached = true;
    this.tabOpenTelemetry.mark(tab.id, 'attached');
    this.tabViewLayoutLog.dump(tab.owner, 'attach', tab.id); // on-screen telemetry (SULLA_DEBUG_TAB_VIEWS=1)
  }

  /**
   * Chat views mirror browserTabViewManager's proven Electron 40 order: real bounds and
   * visibility first, then addChildView, so the view never enters the window at 0x0 or
   * hidden. Throttling is never toggled here: the view was created with
   * backgroundThrottling:false, and calling setBackgroundThrottling() on a hidden view
   * leaves macOS showing only the background colour (electron#52844).
   */
  private attachChatView(tab: InternalTabView, view: WebContentsView): void {
    view.setBounds(tab.bounds);
    view.setVisible(true);
    view.webContents.send('internal-tab-view:visibility', true);
    tab.owner.contentView.addChildView(view);
    tab.attached = true;
    this.tabOpenTelemetry.mark(tab.id, 'attached');
    this.tabViewLayoutLog.dump(tab.owner, 'attach', tab.id); // on-screen telemetry (SULLA_DEBUG_TAB_VIEWS=1)
    this.notifyHostLayout(tab, true);
    this.repaintChatViewWhenReady(tab);
  }

  /**
   * Chat renderers can complete their first layout while detached; repaint only after load
   * and attachment, then nudge the size so macOS re-embeds a fresh surface.
   */
  private repaintChatViewWhenReady(tab: InternalTabView): void {
    const view = tab.view;
    if (!this.isReleasableChatTab(tab) || !tab.visible || !tab.attached || !tab.loadFinished
      || tab.repaintedForAttachment || !view || view.webContents.isDestroyed()) return;
    view.webContents.invalidate();
    view.webContents.send('internal-tab-view:visibility', true);
    tab.repaintedForAttachment = true;
    this.refreshChatSurface(tab, view);
  }

  /**
   * Self-heal a visible chat tab that is showing only its background colour. Returns false
   * when the tab is not a loaded, visible, attached chat view.
   */
  recoverPresentation(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    const view = tab?.view;
    if (!tab || !view || !this.isReleasableChatTab(tab) || !this.isPresentedChatView(tab, view) || !tab.loadFinished) return false;
    view.webContents.invalidate();
    this.refreshChatSurface(tab, view);
    return true;
  }

  private refreshChatSurface(tab: InternalTabView, view: WebContentsView): void {
    this.surfaceRefresher.refresh(view, () => this.tabs.get(tab.id) === tab && this.isPresentedChatView(tab, view) ? tab.bounds : null);
  }

  private isPresentedChatView(tab: InternalTabView, view: WebContentsView): boolean {
    return tab.view === view && tab.visible && tab.attached && !tab.releasing && !tab.crashed
      && !this.shuttingDown && !tab.owner.isDestroyed() && !view.webContents.isDestroyed();
  }

  setBounds(owner: Electron.BrowserWindow, tabId: string, bounds: Electron.Rectangle): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.owner !== owner || tab.agentFilesSurface) return;
    tab.bounds = bounds;
    if (tab.visible && tab.view) tab.view.setBounds(bounds);
    this.notifyHostLayout(tab);
  }

  /** Surface-only bounds update used by the off-screen Files session, never owner IPC. */
  setAgentFilesSurfaceBounds(owner: Electron.BrowserWindow, tabId: string, bounds: Electron.Rectangle): void {
    const tab = this.tabs.get(tabId);
    if (!tab?.agentFilesSurface || tab.owner !== owner) return;
    tab.bounds = bounds;
    if (tab.visible && tab.view) tab.view.setBounds(bounds);
  }

  /**
   * Forward an owner-initiated tab rename (hover card or right-click rename) into the
   * isolated host renderer and keep the cached descriptor in sync for released/unmounted views.
   */
  renameTab(
    owner: Electron.BrowserWindow,
    tabId: string,
    rawTitle: unknown,
    rawConversationId?: unknown,
  ): InternalTabRenameResult | null {
    if (typeof tabId !== 'string' || !tabId || tabId.length > 128) return null;
    const sanitized = sanitizeTabTitle(rawTitle);

    if (!sanitized) return null;
    const explicitConversationId = normalizeConversationId(rawConversationId);
    const tab = this.tabs.get(tabId);

    if (!tab) {
      // Unopened background tab (not yet activated in this session): the owner's descriptor
      // already holds customTitle for future activation; return both tab-keyed and thread-keyed
      // ConversationHistoryModel row IDs for best-effort persistence.
      return {
        delivered: false,
        sanitized,
        isChat:    true,
        ...(explicitConversationId ? { conversationId: explicitConversationId } : {}),
        historyIds: buildHistoryIds(tabId, explicitConversationId),
      };
    }
    if (tab.owner !== owner) return null;

    const baseDescriptor = tab.descriptor && typeof tab.descriptor === 'object'
      ? (tab.descriptor as Record<string, unknown>)
      : { id: tabId };

    tab.descriptor = { ...baseDescriptor, customTitle: sanitized };

    const isChat = this.isChatTabDescriptor(tab.descriptor);

    if (tab.view && !tab.view.webContents.isDestroyed() && !tab.crashed) {
      tab.view.webContents.send('internal-tab-view:rename', tabId, sanitized);
      return { delivered: true, sanitized, isChat };
    }

    const descriptor = tab.descriptor as { agentChat?: { threadId?: unknown }; conversationId?: unknown };
    const descriptorConversationId =
      explicitConversationId
      ?? normalizeConversationId(descriptor.agentChat?.threadId)
      ?? normalizeConversationId(descriptor.conversationId);

    return {
      delivered: false,
      sanitized,
      isChat,
      ...(descriptorConversationId ? { conversationId: descriptorConversationId } : {}),
      historyIds: buildHistoryIds(tabId, descriptorConversationId),
    };
  }

  notifyTabUpdate(sender: Electron.WebContents, tabId: string, descriptor: unknown): void {
    const tab = this.tabs.get(tabId);
    if (tab && tab.view?.webContents === sender && !tab.owner.isDestroyed()) {
      const wasReleasableChat = this.isReleasableChatTab(tab);
      const normalizedDescriptor = this.preserveMonotonicReloadNonce(tab.descriptor, descriptor);
      tab.descriptor = normalizedDescriptor;
      // Never toggle throttling on a hidden or detached view (electron#52844).
      if (wasReleasableChat && !this.isReleasableChatTab(tab) && tab.view && tab.visible && tab.attached) {
        tab.view.webContents.setBackgroundThrottling(true);
      }
      if (!this.isReleasableChatTab(tab)) this.hiddenTabReleaser.forget(tabId);
      else if (!tab.visible) this.hiddenTabReleaser.hide(tabId);
      if (!tab.agentFilesSurface) tab.owner.webContents.send('internal-tab-view:updated', tabId, normalizedDescriptor);
    }
  }

  openWorkspaceTab(sender: Electron.WebContents, input: unknown): void {
    if (this.isAgentFilesSurface(sender)) return;
    const owner = this.resolveOwner(sender);
    if (!owner || sender.isDestroyed()) throw new Error('Invalid workspace tab request');
    const validated = WorkspaceTabRequestValidator.validate(input);
    owner.webContents.send('internal-tab-view:open-workspace-tab', validated);
  }

  /**
   * Update a hosted Paper tab's documentFile descriptor (including reloadNonce)
   * and push a reload event directly to its live isolated renderer, or revive a
   * crashed/destroyed view with the updated descriptor.
   */
  reloadDocument(owner: Electron.BrowserWindow, tabId: string, rawDocumentFile: unknown): void {
    if (typeof tabId !== 'string' || !tabId || tabId.length > 128) return;
    const tab = this.tabs.get(tabId);
    if (!tab || tab.owner !== owner) return;
    const nextDoc = this.extractDocumentFile({ documentFile: rawDocumentFile });
    if (!nextDoc) return;

    const baseDescriptor = tab.descriptor && typeof tab.descriptor === 'object'
      ? (tab.descriptor as Record<string, unknown>)
      : { id: tabId, mode: 'paper' };
    const existingDoc = this.extractDocumentFile(baseDescriptor);
    const existingNonce = existingDoc?.reloadNonce ?? 0;
    const nextNonce = Math.max(nextDoc.reloadNonce ?? 0, existingNonce + 1);
    const mergedDoc = { ...(existingDoc ?? {}), ...nextDoc, reloadNonce: nextNonce };
    tab.descriptor = { ...baseDescriptor, documentFile: mergedDoc };

    if (tab.view && !tab.view.webContents.isDestroyed() && !tab.crashed) {
      tab.view.webContents.send('internal-tab-view:reload-document', tabId, mergedDoc);
      return;
    }

    this.recoverTabView(owner, tabId, tab);
  }

  private recoverTabView(owner: Electron.BrowserWindow, tabId: string, tab: InternalTabView): void {
    if (this.shuttingDown || owner.isDestroyed() || tab.releasing) return;
    const previousView = tab.view;
    const shouldShow = tab.visible || this.selectedTabIds.get(owner.id) === tabId;

    tab.view = undefined;
    tab.attached = false;
    tab.crashed = false;
    tab.visible = shouldShow;
    if (shouldShow) this.hiddenTabReleaser.show(tabId);
    if (previousView) {
      try { owner.contentView.removeChildView(previousView); } catch { /* already detached */ }
      if (!previousView.webContents.isDestroyed()) {
        try { previousView.webContents.close({ waitForBeforeUnload: false }); } catch { /* already gone */ }
      }
    }
    this.createView(tabId, tab);
    if (tab.visible && this.chromeReadyOwners.has(owner.id)) {
      this.attach(tab);
    }
  }

  private preserveMonotonicReloadNonce(previousDescriptor: unknown, incomingDescriptor: unknown): unknown {
    const prevDoc = this.extractDocumentFile(previousDescriptor);
    const nextDoc = this.extractDocumentFile(incomingDescriptor);
    if (!prevDoc || typeof prevDoc.reloadNonce !== 'number' || !nextDoc) {
      return incomingDescriptor;
    }
    if (typeof nextDoc.reloadNonce === 'number' && nextDoc.reloadNonce >= prevDoc.reloadNonce) {
      return incomingDescriptor;
    }
    if (!incomingDescriptor || typeof incomingDescriptor !== 'object') {
      return incomingDescriptor;
    }
    const incomingRecord = incomingDescriptor as Record<string, unknown>;
    const rawDoc = incomingRecord.documentFile;
    if (!rawDoc || typeof rawDoc !== 'object') {
      return incomingDescriptor;
    }

    return {
      ...incomingRecord,
      documentFile: {
        ...(rawDoc as Record<string, unknown>),
        reloadNonce: prevDoc.reloadNonce,
      },
    };
  }

  private extractDocumentFile(descriptor: unknown): { fileId: string; path?: string; collectionId?: string | null; reloadNonce?: number } | null {
    if (!descriptor || typeof descriptor !== 'object') return null;
    const raw = (descriptor as { documentFile?: unknown }).documentFile;
    if (!raw || typeof raw !== 'object') return null;
    const doc = raw as { fileId?: unknown; path?: unknown; collectionId?: unknown; reloadNonce?: unknown };
    if (typeof doc.fileId !== 'string' || !doc.fileId.trim()) return null;

    return {
      fileId: doc.fileId,
      ...(typeof doc.path === 'string' ? { path: doc.path } : {}),
      ...(typeof doc.collectionId === 'string' || doc.collectionId === null ? { collectionId: doc.collectionId } : {}),
      ...(typeof doc.reloadNonce === 'number' && Number.isFinite(doc.reloadNonce) ? { reloadNonce: doc.reloadNonce } : {}),
    };
  }

  private installPreviewContainment(webContents: Electron.WebContents): void {
    // This listener installs navigation, popup and WebRTC policy on the dedicated panel guest only.
    new IntegrationPanelFrameNavigationGuard(Electron.session.fromPartition(INTEGRATION_PANEL_GUEST_PARTITION, { cache: false })).attach(webContents);
    webContents.setWindowOpenHandler?.((details) => {
      // Internal tab views run with nodeIntegration: true and webSecurity: false.
      // Never spawn raw Electron child BrowserWindows — neither from preview iframes
      // (whose external links route via NAVIGATION_BRIDGE -> onOpenExternal) nor
      // from the host renderer itself (matching window/index.ts default deny policy).
      // Integration-panel guests deny popups through their own guest webContents handler.
      if (this.previewSourceUrlFromWindowOpen(details, webContents)) {
        return { action: 'deny' };
      }

      return { action: 'deny' };
    });

    webContents.on('will-frame-navigate', (details) => {
      const frameUrl = typeof details.frame?.url === 'string' ? details.frame.url : '';
      const rawInitiator = (details as { initiator?: { url?: unknown } | string | null }).initiator;
      const initiatorUrl = typeof rawInitiator === 'string'
        ? rawInitiator
        : (rawInitiator && typeof rawInitiator.url === 'string' ? rawInitiator.url : '');
      const previewOrigin = this.isPreviewUrl(frameUrl)
        ? frameUrl
        : (this.isPreviewUrl(initiatorUrl) ? initiatorUrl : '');
      if (!previewOrigin) return;

      const isHostInitiated = !details.isMainFrame && this.isTrustedHostUrl(initiatorUrl);
      if (isHostInitiated) {
        if (!this.isHostPreviewTransitionTarget(details.url)) {
          details.preventDefault();
        }
        return;
      }

      if (this.previewFrameNavigationGuard.shouldBlock(details) || !this.isSamePreviewOrigin(previewOrigin, details.url)) {
        details.preventDefault();
      }
    });
  }

  private previewSourceUrlFromWindowOpen(details: Electron.HandlerDetails, webContents: Electron.WebContents): string | null {
    const rawFrame = (details as { frame?: { url?: unknown } }).frame;
    const frameUrl = typeof rawFrame?.url === 'string' ? rawFrame.url : '';
    if (this.isPreviewUrl(frameUrl)) return frameUrl;

    const referrerUrl = typeof details.referrer?.url === 'string' ? details.referrer.url : '';
    if (this.isPreviewUrl(referrerUrl)) return referrerUrl;

    // Defend against noreferrer or opaque-frame popups initiated from a mounted
    // preview iframe, regardless of target scheme (including app:/file:).
    if (!this.isTrustedHostUrl(frameUrl)) {
      const previewFrame = webContents.mainFrame?.framesInSubtree?.find(frame => this.isPreviewUrl(frame.url));
      if (previewFrame) return previewFrame.url;
    }

    return null;
  }

  private isTrustedHostUrl(candidate: unknown): candidate is string {
    return typeof candidate === 'string' && /^(?:app:|file:)/i.test(candidate);
  }

  private isHostPreviewTransitionTarget(candidate: unknown): boolean {
    if (typeof candidate !== 'string') return false;
    if (/^about:(?:srcdoc|blank)$/i.test(candidate)) return true;
    try {
      const target = new URL(candidate);
      return target.protocol === 'sulla-files-preview:' && target.hostname.length > 0;
    } catch {
      return false;
    }
  }

  private isPreviewUrl(candidate: unknown): candidate is string {
    return typeof candidate === 'string' && /^sulla-files-preview:/i.test(candidate);
  }

  private isSamePreviewOrigin(sourceUrl: string, targetUrl: string): boolean {
    try {
      const source = new URL(sourceUrl);
      const target = new URL(targetUrl);

      return source.protocol === 'sulla-files-preview:'
        && target.protocol === 'sulla-files-preview:'
        && source.hostname.length > 0
        && source.hostname === target.hostname
        && source.port === target.port;
    } catch {
      return false;
    }
  }

  notifyChatRunning(sender: Electron.WebContents, tabId: string, running: boolean, input?: unknown): void {
    const tab = this.tabs.get(tabId);
    if (tab?.view?.webContents !== sender || tab.crashed || tab.owner.isDestroyed()) return;
    const activity = isChatTabActivitySnapshot(input) ? input : tab.activity;
    if (tab.running === running && sameActivity(tab.activity, activity) && tab.activityForwarded) return;
    tab.running = running;
    tab.activity = activity;
    this.forwardChatActivity(tabId, tab);
    this.hiddenTabReleaser.recheck(tabId);
  }

  /** Composer DOM signals protect hidden views from release during a live turn, a mic session or while an unsent draft exists. */
  notifyChatPageActivity(sender: Electron.WebContents, tabId: string, activity: { pageMounted: boolean; turnActive: boolean; microphoneActive: boolean; draftDirty: boolean }): void {
    const tab = this.tabs.get(tabId);
    if (tab?.view?.webContents !== sender || tab.crashed || tab.owner.isDestroyed()) return;
    tab.turnActive = activity.pageMounted && activity.turnActive;
    tab.microphoneActive = activity.pageMounted && activity.microphoneActive;
    tab.draftDirty = activity.pageMounted && activity.draftDirty;
    this.hiddenTabReleaser.recheck(tabId);
  }

  private clearChatRunning(tabId: string, tab: InternalTabView): void {
    const wasActive = tab.running || (tab.activity && !sameActivity(tab.activity, this.idleChatActivity()));
    tab.running = tab.running === undefined && !tab.activity ? undefined : false;
    tab.activity = undefined;
    tab.turnActive = false;
    tab.microphoneActive = false;
    if (wasActive) this.forwardChatActivity(tabId, tab);
  }

  private forwardChatActivity(tabId: string, tab: InternalTabView): void {
    if (tab.agentFilesSurface) return;
    if (tab.owner.isDestroyed()) return;
    if (tab.running === undefined && !tab.activity && !this.isChatTabDescriptor(tab.descriptor)) return;
    const activity = tab.activity ?? (tab.running
      ? { state: 'working' as const, detail: 'Sulla is working' }
      : this.idleChatActivity());

    tab.owner.webContents.send('internal-tab-view:chat-running', tabId, Boolean(tab.running), activity);
    tab.activityForwarded = true;
  }

  private idleChatActivity(): ChatTabActivitySnapshot {
    return { state: 'idle', detail: 'nothing running or scheduled' };
  }

  private isReleasableChatTab(tab: InternalTabView): boolean {
    return !!tab.descriptor && typeof tab.descriptor === 'object'
      && (tab.descriptor as { mode?: unknown }).mode === 'chat';
  }

  private canReleaseHiddenTab(tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.visible || tab.transferring || tab.crashed || tab.releasing || tab.owner.isDestroyed()) return false;
    if (this.selectedTabIds.get(tab.owner.id) === tabId || !this.isReleasableChatTab(tab)) return false;
    // A composer draft exists only in the tab renderer; webContents.close() would destroy it.
    if (tab.running || tab.turnActive || tab.microphoneActive || tab.draftDirty) return false;
    if (tab.activity?.state === 'working' || tab.activity?.state === 'stalled') return false;
    try {
      if (tab.view && !tab.view.webContents.isDestroyed() && tab.view.webContents.isLoading()) return false;
    } catch { return false; }
    return true;
  }

  private releaseHiddenTab(tabId: string): void {
    const tab = this.tabs.get(tabId);
    const view = tab?.view;
    if (!tab || !view || view.webContents.isDestroyed() || !this.canReleaseHiddenTab(tabId)) return;

    const webContents = view.webContents;
    this.tabOpenTelemetry.forget(tabId);
    tab.releasing = true;
    this.notifyHostLayout(tab);
    // No setBackgroundThrottling(true) on a view being hidden: see attachChatView (electron#52844).
    view.setVisible(false);
    this.surfaceRefresher.cancel(view);
    try { tab.owner.contentView.removeChildView(view); } catch { /* already detached */ }

    let finished = false;
    let timeout: unknown;
    const finish = (): void => {
      if (finished) return;
      finished = true;
      webContents.removeListener('destroyed', finish);
      if (timeout !== undefined) this.clock.clearTimeout(timeout);
      if (tab.releaseCloseTimer === timeout) tab.releaseCloseTimer = undefined;
      if (this.tabs.get(tabId) !== tab || tab.view !== view) return;

      tab.view = undefined;
      tab.releasing = false;
      this.notifyHostDisposed(tabId);
      if (!tab.visible || tab.owner.isDestroyed() || this.shuttingDown) return;

      this.createView(tabId, tab);
      if (this.chromeReadyOwners.has(tab.owner.id)) {
        this.attach(tab);
        this.refreshChatDecisions(tab);
        this.forwardChatActivity(tabId, tab);
      }
    };

    timeout = this.clock.setTimeout(() => {
      if (this.tabs.get(tabId) !== tab || tab.view !== view) return;
      if (!webContents.isDestroyed()) {
        try { (webContents as Electron.WebContents & { destroy(): void }).destroy(); } catch { /* close was already completed */ }
      }
      if (webContents.isDestroyed()) finish();
    }, this.beforeUnloadTimeoutMs);
    tab.releaseCloseTimer = timeout;
    webContents.once('destroyed', finish);
    try {
      webContents.close({ waitForBeforeUnload: true });
    } catch {
      if (!webContents.isDestroyed()) {
        try { (webContents as Electron.WebContents & { destroy(): void }).destroy(); } catch { /* already gone */ }
      }
      if (webContents.isDestroyed()) finish();
    }
  }

  private isChatTabDescriptor(descriptor: unknown): boolean {
    if (!descriptor || typeof descriptor !== 'object') return false;
    const mode = (descriptor as { mode?: unknown }).mode;
    return mode === 'chat' || mode === 'conversations' || mode === 'secretary';
  }

  private isChatTabOpenTimingDescriptor(descriptor: unknown): boolean {
    return !!descriptor && typeof descriptor === 'object'
      && (descriptor as { mode?: unknown }).mode === 'chat';
  }

  private isPaperTabDescriptor(descriptor: unknown): boolean {
    return !!descriptor && typeof descriptor === 'object'
      && (descriptor as { mode?: unknown }).mode === 'paper';
  }

  /**
   * The tab a host renderer was created for, as its owner window last described it.
   * Only that tab's own renderer may read it.
   */
  descriptorFor(sender: Electron.WebContents, tabId: string): unknown {
    const tab = this.tabs.get(tabId);
    return tab && tab.view?.webContents === sender ? tab.descriptor ?? null : null;
  }

  setVisible(owner: Electron.BrowserWindow, tabId: string, visible: boolean): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.owner !== owner || tab.agentFilesSurface) return;
    const revealed = visible && !tab.visible; // on-screen telemetry
    tab.visible = visible;
    if (visible) {
      this.selectedTabIds.set(owner.id, tabId);
      this.hiddenTabReleaser.show(tabId);
      if (tab.releasing) {
        // Woken while its release finishes: finish() recreates and attaches it; time that open.
        if (revealed && this.isChatTabOpenTimingDescriptor(tab.descriptor)) this.tabOpenTelemetry.start(tabId, Date.now(), 'recreate');
        return;
      }
      if (revealed && !tab.crashed) this.startRevealTelemetry(tab, Date.now(), !tab.view || tab.view.webContents.isDestroyed() ? 'recreate' : 'reshow'); // on-screen telemetry
      if ((!tab.view || tab.view.webContents.isDestroyed()) && !tab.crashed) this.createView(tabId, tab);
      if (this.chromeReadyOwners.has(owner.id)) this.attach(tab);
    } else {
      if (this.selectedTabIds.get(owner.id) === tabId) this.selectedTabIds.delete(owner.id);
      this.notifyHostLayout(tab);
      if (tab.view && !tab.view.webContents.isDestroyed()) {
        if (this.isReleasableChatTab(tab)) {
          // Chat views stay unthrottled while hidden; toggling throttling on a hidden view
          // breaks its surface on re-show (electron#52844). The renderer still learns it is
          // hidden through the visibility message.
          tab.view.webContents.send('internal-tab-view:visibility', false);
          tab.view.setVisible(false);
          this.surfaceRefresher.cancel(tab.view);
        }
        try { owner.contentView.removeChildView(tab.view); } catch { /* already detached */ }
        this.tabViewLayoutLog.dump(owner, 'detach', tabId); // on-screen telemetry (SULLA_DEBUG_TAB_VIEWS=1)
      }
      tab.attached = false;
      tab.repaintedForAttachment = false;
      if (this.isReleasableChatTab(tab)) this.hiddenTabReleaser.hide(tabId);
      else this.hiddenTabReleaser.forget(tabId);
    }
  }

  reload(owner: Electron.BrowserWindow, tabId: string, force = false): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.owner !== owner || tab.agentFilesSurface) return;

    const shouldShow = tab.visible || this.selectedTabIds.get(owner.id) === tabId;
    const documentFile = this.isPaperTabDescriptor(tab.descriptor)
      ? this.extractDocumentFile(tab.descriptor)
      : null;

    if (documentFile && (!force || tab.crashed || !tab.view || tab.view.webContents.isDestroyed())) {
      if (shouldShow) this.hiddenTabReleaser.show(tabId);
      this.clearChatRunning(tabId, tab);
      this.reloadDocument(owner, tabId, {
        ...documentFile,
        reloadNonce: (documentFile.reloadNonce ?? 0) + 1,
      });
      return;
    }

    if (shouldShow) this.hiddenTabReleaser.show(tabId);
    else if (this.isReleasableChatTab(tab)) this.hiddenTabReleaser.hide(tabId);
    this.clearChatRunning(tabId, tab);
    tab.crashed = false;
    tab.visible = shouldShow;
    if (!tab.view || tab.view.webContents.isDestroyed()) {
      if (this.shuttingDown || owner.isDestroyed() || tab.releasing) return;
      this.createView(tabId, tab);
      if (shouldShow && this.chromeReadyOwners.has(owner.id)) this.attach(tab);
      return;
    }
    if (shouldShow) {
      if (this.chromeReadyOwners.has(owner.id)) this.attach(tab);
    } else {
      tab.view.setVisible(false);
    }
    if (force) tab.view.webContents.reloadIgnoringCache();
    else tab.view.webContents.reload();
  }

  /**
   * The internal tab the user is looking at in this window: the focused visible
   * tab if one has focus, otherwise the first visible one. Null when none is shown.
   */
  visibleTabFor(owner: Electron.BrowserWindow): string | null {
    let firstVisible: string | null = null;
    for (const [tabId, tab] of this.tabs) {
      if (tab.agentFilesSurface || tab.owner !== owner || !tab.visible || tab.crashed || tab.transferring || !tab.view || tab.view.webContents.isDestroyed()) continue;
      if (tab.view.webContents.isFocused?.()) return tabId;
      firstVisible ??= tabId;
    }
    if (firstVisible) return firstVisible;

    const selectedTabId = this.selectedTabIds.get(owner.id);
    const selectedTab = selectedTabId ? this.tabs.get(selectedTabId) : undefined;

    // Renderer crashes detach and mark the selected view hidden, but the host
    // route still identifies it as the tab the user is looking at. Preserve
    // that target so Cmd+R can run reload() and recover its renderer (even if
    // the crashed or selected view was already destroyed).
    if (!selectedTabId || selectedTab?.agentFilesSurface || selectedTab?.owner !== owner || selectedTab.transferring) return null;
    if (selectedTab.crashed || (selectedTab.visible && (!selectedTab.view || selectedTab.view.webContents.isDestroyed()))) {
      return selectedTabId;
    }
    return null;
  }

  /** Cmd+R target: reload the visible internal tab of this window. Returns false when none is shown. */
  reloadVisibleTab(owner: Electron.BrowserWindow, force: boolean): boolean {
    const tabId = this.visibleTabFor(owner);
    if (!tabId) return false;
    this.reload(owner, tabId, force);
    return true;
  }

  moveToWindow(tabId: string, target: Electron.BrowserWindow): boolean {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.agentFilesSurface || target.isDestroyed()) return false;
    if (tab.owner !== target) {
      const previousOwner = tab.owner;
      const wasSelected = this.selectedTabIds.get(previousOwner.id) === tabId;
      this.notifyHostDisposed(tabId);
      if (tab.view) {
        try { previousOwner.contentView.removeChildView(tab.view); } catch { /* already detached */ }
      }
      tab.attached = false;
      tab.repaintedForAttachment = false;
      const running = tab.running;
      const activity = tab.activity;
      this.clearChatRunning(tabId, tab);
      tab.owner = target;
      if (wasSelected) {
        this.selectedTabIds.delete(previousOwner.id);
        this.selectedTabIds.set(target.id, tabId);
      }
      this.trackOwner(target);
      tab.activityForwarded = false;
      tab.running = running;
      tab.activity = activity;
      this.forwardChatActivity(tabId, tab);
    }
    this.armChromeReadyFallback(target);
    if (tab.visible && this.chromeReadyOwners.has(target.id)) this.attach(tab);
    return true;
  }

  /** Live chat tab renderers for the chat pane router. Read-only: never attaches, shows or focuses. */
  chatTabHosts(): { tabId: string; contents: Electron.WebContents; descriptor: unknown }[] {
    const hosts: { tabId: string; contents: Electron.WebContents; descriptor: unknown }[] = [];
    for (const [tabId, tab] of this.tabs) {
      const view = tab.view;
      if (!view || tab.crashed || tab.transferring || tab.owner.isDestroyed() || view.webContents.isDestroyed() || !this.isChatTabDescriptor(tab.descriptor)) continue;
      hosts.push({ tabId, contents: view.webContents, descriptor: tab.descriptor });
    }
    return hosts;
  }

  /** Live renderer of one tab for the desktop tab tools. Read-only: never attaches, shows or focuses. */
  captureSurface(tabId: string): { view: WebContentsView; owner: Electron.BrowserWindow; visible: boolean; attached: boolean; bounds: Electron.Rectangle } | null {
    const tab = this.tabs.get(tabId);
    if (!tab?.view || tab.crashed || tab.transferring || tab.releasing || tab.owner.isDestroyed() || tab.view.webContents.isDestroyed()) return null;
    return { view: tab.view, owner: tab.owner, visible: tab.visible, attached: tab.attached, bounds: { ...tab.bounds } };
  }

  /** Find the live host window for a tab descriptor matching the predicate. */
  ownerForDescriptor(predicate: (descriptor: unknown) => boolean): Electron.BrowserWindow | null {
    for (const tab of this.tabs.values()) {
      if (tab.descriptor !== undefined && predicate(tab.descriptor) && !tab.owner.isDestroyed()) return tab.owner;
    }
    return null;
  }

  resolveOwner(sender: Electron.WebContents): Electron.BrowserWindow | null {
    for (const tab of this.tabs.values()) if (!tab.agentFilesSurface && tab.view?.webContents === sender && !tab.owner.isDestroyed()) return tab.owner;
    return null;
  }

  isAgentFilesSurface(sender: Electron.WebContents): boolean {
    for (const tab of this.tabs.values()) if (tab.agentFilesSurface && tab.view?.webContents === sender) return true;
    return false;
  }

  isAgentFilesSurfaceTab(sender: Electron.WebContents, tabId: string): boolean {
    const tab = this.tabs.get(tabId);
    return Boolean(tab?.agentFilesSurface && tab.view?.webContents === sender);
  }

  documentFileForAgentFilesSurface(tabId: string): { fileId: string; path: string; collectionId: string } | null {
    const tab = this.tabs.get(tabId);
    if (!tab?.agentFilesSurface) return null;
    const documentFile = this.extractDocumentFile(tab.descriptor);
    if (!documentFile?.path || typeof documentFile.collectionId !== 'string') return null;
    return { fileId: documentFile.fileId, path: documentFile.path, collectionId: documentFile.collectionId };
  }

  /** True when sender is a registered tab host that is currently hidden, crashed, releasing, or transferring. */
  isHiddenHost(sender: Electron.WebContents): boolean {
    for (const tab of this.tabs.values()) {
      if (tab.view?.webContents === sender) return Boolean(tab.agentFilesSurface || !tab.visible || tab.crashed || tab.releasing || tab.transferring);
    }
    return false;
  }

  /** True when another visible tab host in the same owner window currently holds keyboard focus. */
  hasOtherFocusedVisibleHost(sender: Electron.WebContents, owner: Electron.BrowserWindow): boolean {
    for (const tab of this.tabs.values()) {
      if (tab.agentFilesSurface || tab.owner !== owner || !tab.visible || tab.crashed || tab.releasing || tab.transferring) continue;
      const wc = tab.view?.webContents;
      if (wc && wc !== sender && !wc.isDestroyed() && wc.isFocused()) return true;
    }
    return false;
  }

  /** Resolve only the registered tab host that owns this renderer. */
  hostViewForSender(sender: Electron.WebContents): WebContentsView | null {
    for (const tab of this.tabs.values()) {
      const view = tab.view;
      if (view?.webContents === sender && !sender.isDestroyed()) return view;
    }
    return null;
  }

  /** Report the tab's window-relative rectangle while its native view is attached. */
  observeHostLayout(sender: Electron.WebContents, listener: HostLayoutListener): () => void {
    const tab = [...this.tabs.values()].find(candidate => candidate.view?.webContents === sender);
    if (!tab || sender.isDestroyed()) {
      listener(null, false);
      return () => {};
    }
    const listeners = this.hostLayoutListeners.get(tab) ?? new Set();
    listeners.add(listener);
    this.hostLayoutListeners.set(tab, listeners);
    listener(this.hostBounds(tab), false);

    return () => {
      listeners.delete(listener);
      if (!listeners.size) this.hostLayoutListeners.delete(tab);
    };
  }

  private hostBounds(tab: InternalTabView): Electron.Rectangle | null {
    return !tab.agentFilesSurface && !this.shuttingDown && tab.visible && !tab.crashed && this.chromeReadyOwners.has(tab.owner.id)
      ? tab.bounds
      : null;
  }

  private notifyHostLayout(tab: InternalTabView, raised = false): void {
    for (const listener of this.hostLayoutListeners.get(tab) ?? []) listener(this.hostBounds(tab), raised);
  }

  /** Subscribe to terminal host disposal without treating a tab switch as closure. */
  onHostDisposed(sender: Electron.WebContents, listener: () => void): (() => void) | null {
    const tabId = [...this.tabs].find(([, tab]) => tab.view?.webContents === sender)?.[0];
    if (!tabId || sender.isDestroyed()) return null;
    let listeners = this.hostDisposalListeners.get(tabId);
    if (!listeners) this.hostDisposalListeners.set(tabId, listeners = new Set());
    listeners.add(listener);
    return () => {
      listeners?.delete(listener);
      if (!listeners?.size) this.hostDisposalListeners.delete(tabId);
    };
  }

  private notifyHostDisposed(tabId: string): void {
    const listeners = this.hostDisposalListeners.get(tabId);
    this.hostDisposalListeners.delete(tabId);
    for (const listener of listeners ?? []) listener();
  }

  markTransferring(tabId: string, transferring: boolean): void {
    const tab = this.tabs.get(tabId);
    if (tab) tab.transferring = transferring;
  }

  destroy(owner: Electron.BrowserWindow, tabId: string): void {
    const tab = this.tabs.get(tabId);
    if (!tab || tab.owner !== owner || tab.transferring) return;
    this.tabOpenTelemetry.forget(tabId);
    this.hiddenTabReleaser.forget(tabId);
    if (tab.releaseCloseTimer !== undefined) {
      this.clock.clearTimeout(tab.releaseCloseTimer);
      tab.releaseCloseTimer = undefined;
    }
    this.clearChatRunning(tabId, tab);
    if (this.selectedTabIds.get(owner.id) === tabId) this.selectedTabIds.delete(owner.id);
    if (tab.view) {
      try { owner.contentView.removeChildView(tab.view); } catch { /* already detached */ }
    }
    this.notifyHostDisposed(tabId);
    if (tab.view && !tab.view.webContents.isDestroyed()) tab.view.webContents.close();
    this.tabs.delete(tabId);
  }

  /** Detach native tab surfaces before the shutdown overlay paints, without destroying their renderers yet. */
  beginShutdown(): void {
    this.stopReadinessFallbacks();
    for (const tab of this.tabs.values()) {
      this.notifyHostLayout(tab);
      if (tab.owner.isDestroyed() || !tab.view) continue;
      try { tab.owner.contentView.removeChildView(tab.view); } catch { /* already detached */ }
    }
  }

  /** Release every tab-host renderer after the graceful shutdown phases finish. */
  destroyAll(): void {
    this.stopReadinessFallbacks();
    for (const [tabId, tab] of this.tabs) {
      if (tab.releaseCloseTimer !== undefined) {
        this.clock.clearTimeout(tab.releaseCloseTimer);
        tab.releaseCloseTimer = undefined;
      }
      if (tab.view) {
        try { tab.owner.contentView.removeChildView(tab.view); } catch { /* already detached */ }
      }
      this.clearChatRunning(tabId, tab);
      this.notifyHostDisposed(tabId);
      if (tab.view && !tab.view.webContents.isDestroyed()) {
        try { tab.view.webContents.close({ waitForBeforeUnload: false }); } catch { /* already gone */ }
      }
      this.tabs.delete(tabId);
    }
    this.selectedTabIds.clear();
  }

  private stopReadinessFallbacks(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    this.hiddenTabReleaser.dispose();
    for (const timer of this.chromeReadyTimers.values()) clearTimeout(timer);
    this.chromeReadyTimers.clear();
  }

  // ── On-screen telemetry hooks (ChatViewOnScreenProbe). Read-only: never attaches, shows or releases. ──

  private startRevealTelemetry(tab: InternalTabView, shellStart: number, reason: TabRevealReason): void {
    if (!this.isChatTabOpenTimingDescriptor(tab.descriptor)) return;
    // A reshow before the shell is ready cannot attach yet; boot reveal is not a tab reveal.
    if (reason === 'reshow' && !this.chromeReadyOwners.has(tab.owner.id)) return;
    this.tabOpenTelemetry.start(tab.id, shellStart, reason);
  }

  private checkTabOnScreen(tabId: string, phase: OnScreenProbePhase): Promise<ChatViewOnScreenReport | null> {
    const tab = this.tabs.get(tabId);
    const view = tab?.view;
    if (!tab || !view) return Promise.resolve(null);
    const stillVisible = (): boolean => this.tabs.get(tabId) === tab && tab.view === view && tab.visible && !tab.releasing
      && !tab.crashed && !this.shuttingDown && !tab.owner.isDestroyed() && !view.webContents.isDestroyed();
    if (!stillVisible()) return Promise.resolve(null);
    return this.onScreenProbe.probe({ owner: tab.owner, view, tabId }, phase, stillVisible).then(report => {
      // Self-heal: a visible chat view showing only its background gets a fresh surface.
      // The failure is still logged; a later recheck shows whether the nudge recovered it.
      if (report?.failure === 'black' && this.recoverPresentation(tabId)) {
        Logging.sulla.warn(`[TabOpen] ${ tabId } black at ${ phase }; surface nudged to recover`);
      }
      return report;
    });
  }

  private identifyChildView(view: Electron.View): ChildViewIdentity | null {
    for (const tab of this.tabs.values()) {
      if (tab.view !== view) continue;
      const mode = tab.descriptor && typeof tab.descriptor === 'object' ? (tab.descriptor as { mode?: unknown }).mode : undefined;
      return { label: `tab:${ tab.id }:${ typeof mode === 'string' ? mode : 'unknown' }`, tabHost: !tab.agentFilesSurface };
    }
    return null;
  }

  private readonly owners = new Set<number>();
  private trackOwner(owner: Electron.BrowserWindow): void {
    if (this.owners.has(owner.id)) return;
    this.owners.add(owner.id);
    owner.once('closed', () => {
      this.owners.delete(owner.id);
      this.chromeReadyOwners.delete(owner.id);
      const timer = this.chromeReadyTimers.get(owner.id);
      if (timer) clearTimeout(timer);
      this.chromeReadyTimers.delete(owner.id);
      for (const [id, tab] of this.tabs) if (tab.owner === owner) this.destroy(owner, id);
    });
  }
}

function normalizeConversationId(value: unknown): string | undefined {
  if (typeof value !== 'string' || value.length > 128) return undefined;
  const trimmed = value.trim();

  return trimmed || undefined;
}

function buildHistoryIds(tabId: string, conversationId?: string): string[] {
  return conversationId && conversationId !== tabId ? [tabId, conversationId] : [tabId];
}

function sameActivity(left?: ChatTabActivitySnapshot, right?: ChatTabActivitySnapshot): boolean {
  return left?.state === right?.state && left?.detail === right?.detail && left?.browserActivity === right?.browserActivity;
}
