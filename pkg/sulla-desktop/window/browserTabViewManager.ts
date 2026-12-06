// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import path from 'path';

import Electron, { clipboard, WebContentsView } from 'electron';

import { SullaWebRequestFixer } from '@pkg/SullaWebRequestFixer';
import { AgentScreenshotCapture, type CapturePlacement } from '@pkg/main/browserTabs/AgentScreenshotCapture';
import { BrowserGuestConsoleForwarder } from '@pkg/main/browserTabs/BrowserGuestConsoleForwarder';
import { AgentViewportPolicy, type AgentViewport } from '@pkg/main/browserTabs/AgentViewportPolicy';
import { CredentialFilledWindowProtection } from '@pkg/main/browserTabs/CredentialFilledWindowProtection';
import { CredentialFilledDocumentGuard } from '@pkg/main/browserTabs/CredentialFilledDocumentGuard';
import { ParkedViewportEmulation } from '@pkg/main/browserTabs/ParkedViewportEmulation';
import { tabRegistry } from '@pkg/main/browserTabs/TabRegistry';
import { BrowserPermissionPolicy, SitePermissionStore, originOf } from '@pkg/main/browserTabs/browserPermissions';
import { BROWSER_SESSION_PARTITION, getBrowserSession } from '@pkg/main/browserTabs/browserSession';
import { isRecentSyntheticInput } from '@pkg/main/browserTabs/syntheticInput';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';
import { safeSend } from '@pkg/utils/safeSend';
import { usesContainerVaultAuthority } from '@pkg/vault-broker';
import { getWindow, openUrlInApp, windowMapping } from '@pkg/window';
import { buildContextMenuInjection } from '@pkg/window/browserContextMenu';
import { BrowserLoginVault } from '@pkg/window/browserLoginVault';
import { WindowOverlayLayers } from '@pkg/window/WindowOverlayLayers';

const console = Logging.sulla;
const perf = Logging.perf;

interface VaultAccountMatch {
  accountId: string;
  username:  string;
  origin:    string;
}

interface PendingCredential {
  origin:             string;
  username:           string;
  password:           string;
  timer:              ReturnType<typeof setTimeout>;
  pageTitle?:         string;
  existingAccountId?: string;
  frame?:             Electron.WebFrameMain | null;
}

const VAULT_INDEX_TTL_MS = 30_000;
const BROWSER_TAB_PRELOAD_PATH = path.join(paths.resources, 'browserTabPreload.js');

/** How long a native right-click keeps the injected context menu's actions live. */
const CONTEXT_MENU_ARM_MS = 2 * 60_000;

/**
 * The origin a guest frame really has, as reported by the browser process —
 * never the origin a page claims in its IPC payload. Returns null for opaque
 * or non-web origins, which never get vault access.
 */
export function trustedFrameOrigin(frame: Electron.WebFrameMain | null | undefined): string | null {
  try {
    if (!frame || (frame as any).detached) return null;
    const origin = frame.origin;
    if (!origin || origin === 'null') return null;
    const { protocol } = new URL(origin);

    return protocol === 'https:' || protocol === 'http:' ? origin : null;
  } catch {
    return null;
  }
}

interface ViewHealth {
  captureFailures: number;
  stuckScrolls:    number;
  probeInFlight:   boolean;
  recovering:      boolean;
  lastRecoveryAt:  number;
  recoveryStage:   'reattached' | 'recreated' | null;
}

/**
 * Manages WebContentsView instances for browser tabs.
 *
 * Each tab gets its own real Chromium renderer with first-party cookie/storage
 * access, replacing the previous iframe approach that broke cookies/storage in
 * third-party contexts.
 *
 * All tabs share a single session partition (`persist:sulla-browser`) so that
 * login state in one tab is visible in another — just like a real browser.
 */
export class BrowserTabViewManager {
  private static instance: BrowserTabViewManager | undefined;

  private views = new Map<string, WebContentsView>();
  private shuttingDown = false;
  /** The BrowserWindow whose contentView currently owns each native tab view. */
  private owners = new Map<string, Electron.BrowserWindow>();
  private trackedOwnerWindowIds = new Set<number>();
  /**
   * SINGLE SOURCE OF TRUTH: the tabId of the view currently focused by the
   * user, or `null` when no browser tab should be visible (chat mode, login
   * overlay, etc.). Everything else reconciles to this value via
   * `reconcileVisibility()`. Callers NEVER mutate child-view attachments
   * directly — they set `focusedTabId` through `setFocusedTab()` and the
   * manager reconciles. The renderer funnels every visibility decision
   * through the `browser-tab-view:focus` IPC, which maps 1:1 to
   * `setFocusedTab`. ChromeApiService does the same for programmatic
   * tab activation.
   */
  private focusedTabIds = new Map<number, string>();

  private focusedFor(owner: Electron.BrowserWindow): string | null {
    return this.focusedTabIds.get(owner.id) ?? null;
  }

  private ownerFor(tabId: string): Electron.BrowserWindow | null {
    const owner = this.owners.get(tabId);
    return owner && !owner.isDestroyed() ? owner : null;
  }

  private trackOwnerWindow(owner: Electron.BrowserWindow): void {
    if (this.trackedOwnerWindowIds.has(owner.id)) return;
    this.trackedOwnerWindowIds.add(owner.id);
    owner.once('closed', () => this.destroyWindowViews(owner));
  }

  private activeAgentWindow(): Electron.BrowserWindow | null {
    const focused = Electron.BrowserWindow.getFocusedWindow();
    if (focused && Object.entries(windowMapping).some(([name, id]) => id === focused.id && (name === 'main-agent' || name.startsWith('agent:')))) return focused;
    return getWindow('main-agent') ?? null;
  }

  markTransferring(tabId: string, transferring: boolean): void {
    if (transferring) this.transferringTabs.add(tabId);
    else this.transferringTabs.delete(tabId);
  }

  isTransferring(tabId: string): boolean { return this.transferringTabs.has(tabId); }

  /** Check that a renderer is the registered owner of this tab. */
  ownsTab(tabId: string, owner: Electron.BrowserWindow): boolean {
    return this.ownerFor(tabId) === owner;
  }

  getOwnerWindow(tabId: string): Electron.BrowserWindow | null { return this.ownerFor(tabId) }

  private safeFilledUrl(value: string): string {
    try {
      const url = new URL(value);
      // Origin only after a credential fill: a path can carry an account identifier or token.
      return url.protocol === 'http:' || url.protocol === 'https:' ? url.origin : '';
    } catch {
      return '';
    }
  }

  private windowForSender(sender: Electron.WebContents): Electron.BrowserWindow | null {
    try { return Electron.BrowserWindow.fromWebContents(sender) ?? null } catch { return null }
  }
  /**
   * Latest bounds the renderer has reported for each tab. Always current —
   * the renderer's ResizeObserver updates this continuously regardless of
   * focus state. Only the focused tab's bounds are actually pushed to the
   * native view (in `reconcileVisibility`); the rest are cached so that
   * when focus shifts, we know exactly where to place the newly-focused
   * view without a flash of stale coordinates.
   */
  private latestBounds = new Map<string, Electron.Rectangle>();
  /** A moved view remains parked until its new renderer supplies layout bounds. */
  private awaitingOwnerBounds = new Set<string>();
  /** Views temporarily handed off to another window must survive source close. */
  private transferringTabs = new Set<string>();
  /**
   * Placement last pushed to each native view ('focused' or the parked
   * rect). Lets reconcileVisibility skip views already where they belong,
   * so a tab switch touches only the outgoing and incoming views instead
   * of re-bounding and re-ordering every open tab. Keyed by view object so
   * a wedge-recovery replacement view starts with no cached placement.
   */
  private appliedPlacement = new WeakMap<WebContentsView, string>();
  /** Only valid while parked; focus and transfer invalidate a queued capture's lease. */
  private readonly captureBounds = new WeakMap<WebContentsView, AgentViewport>();
  private failedUrls = new Map<string, string>(); // tabId → original URL that failed
  private retryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  /**
   * Last time each tab was focused or driven programmatically (agent tools,
   * input/screenshot IPC). Parked tabs idle longer than IDLE_SLEEP_MS are put
   * to sleep; see sleepIdleViews / wakeView.
   */
  private lastActiveAt = new Map<string, number>();
  /** Last real human mouseDown/keyDown inside any tab page (ms epoch). */
  private lastPageUserInputAt = 0;
  private sleepingTabs = new Set<string>();
  private faviconUrls = new Map<string, string>(); // tabId → current page's favicon URL
  private viewHealth = new Map<string, ViewHealth>();
  private healthMonitor:   ReturnType<typeof setInterval> | null = null;
  private acceptedCertHosts = new Set<string>(); // hosts where user clicked "Proceed"
  /** Credentials captured but not yet saved — keyed by tabId, auto-expires after 90s */
  private pendingCredentials = new Map<string, PendingCredential>();
  /**
   * origin → saved website accounts. Built in one pass over the vault and
   * reused for VAULT_INDEX_TTL_MS so a login form doesn't cost N+1 vault
   * queries per page load. Invalidated whenever this manager writes the vault.
   */
  private vaultIndex: { builtAt: number; byOrigin: Map<string, VaultAccountMatch[]> } | null = null;
  private vaultIndexBuild: Promise<Map<string, VaultAccountMatch[]>> | null = null;
  private readonly loginVault = new BrowserLoginVault(usesContainerVaultAuthority, console);
  private sessionInitialised = false;
  /** Subscribers notified for every tab view created (see onViewCreated). */
  private viewCreatedListeners = new Set<(tabId: string, wc: Electron.WebContents) => void>();
  private webRequestFixer: SullaWebRequestFixer | null = null;

  private constructor(readonly agentViewports: AgentViewportPolicy, readonly agentScreenshots: AgentScreenshotCapture,
    readonly parkedEmulation: ParkedViewportEmulation,
    /** Views (the vault popup) kept above whichever page view this manager promotes. */
    readonly overlays: WindowOverlayLayers = new WindowOverlayLayers(console),
    private readonly credentialProtection: CredentialFilledWindowProtection = new CredentialFilledWindowProtection()) {}

  displayDpr(window: Electron.BrowserWindow | null): number | null {
    return window && !window.isDestroyed() ? Electron.screen.getDisplayMatching(window.getBounds()).scaleFactor : null;
  }

  static getInstance(): BrowserTabViewManager {
    if (!BrowserTabViewManager.instance) {
      const viewports = new AgentViewportPolicy();
      BrowserTabViewManager.instance = new BrowserTabViewManager(viewports, new AgentScreenshotCapture(), new ParkedViewportEmulation());
    }

    return BrowserTabViewManager.instance;
  }

  /** Detach browser page surfaces and prevent later reconciliation from covering shutdown chrome. */
  beginShutdown(): void {
    if (this.shuttingDown) return;
    this.shuttingDown = true;
    for (const tabId of this.retryTimers.keys()) this.stopRetry(tabId);
    if (this.healthMonitor) {
      clearInterval(this.healthMonitor);
      this.healthMonitor = null;
    }
    for (const [tabId, view] of this.views) {
      const owner = this.owners.get(tabId);
      if (!owner || owner.isDestroyed()) continue;
      try { owner.contentView.removeChildView(view); } catch { /* already detached */ }
      this.appliedPlacement.delete(view);
    }
  }

  /**
   * Lazily initialise the shared session and attach the SullaWebRequestFixer
   * so cookie management works for all browser-tab views.
   */
  private ensureSession(): Electron.Session {
    const sess = getBrowserSession();

    if (!this.sessionInitialised) {
      this.webRequestFixer = new SullaWebRequestFixer((event) => {
        console.log('[BrowserTabView] webRequest event:', JSON.stringify(event));
      });

      this.webRequestFixer.attachToSession(sess);

      // Set a clean User-Agent that matches a normal Chrome browser.
      // The default includes "Electron" and "SullaDesktop" which fingerprint
      // us and can trigger bot detection on social sites.
      const defaultUA = sess.getUserAgent();
      const cleanUA = defaultUA
        .replace(/\s*SullaDesktop\/[\d.]+/i, '')
        .replace(/\s*Electron\/[\d.]+/i, '');

      sess.setUserAgent(cleanUA);

      // Persist session cookies across app restarts.  Many apps (e.g. Twenty
      // CRM) store auth tokens as session cookies that would otherwise be
      // cleared when Electron exits.  Real browsers like Chrome also persist
      // session cookies when "Continue where you left off" is enabled.
      sess.cookies.flushStore().catch(() => {});
      sess.on('will-download', () => {}); // ensure session stays alive

      // Promote session cookies to persistent ONLY for localhost services.
      // External sites (github.com, etc.) rely on persist:sulla-browser which
      // already persists all cookies to disk — re-setting them causes CSRF
      // validation failures because the immediate overwrite races with the
      // site's own session management (e.g. GitHub authenticity_token check).
      sess.cookies.on('changed', (_event, cookie, _cause, removed) => {
        if (removed) return;
        // Only promote session cookies (those without an expiry)
        if (cookie.expirationDate) return;

        // Only promote localhost service cookies — persist: partition already
        // handles persistence for external sites without us touching the cookie.
        const rawDomain = (cookie.domain || '').replace(/^\./, '');
        const isLocal = rawDomain === 'localhost' || rawDomain === '127.0.0.1' || rawDomain === '0.0.0.0';
        if (!isLocal) return;

        const url = `http${ cookie.secure ? 's' : '' }://${ rawDomain }${ cookie.path || '/' }`;

        sess.cookies.set({
          url,
          name:           cookie.name,
          value:          cookie.value,
          domain:         cookie.domain || undefined,
          path:           cookie.path || '/',
          secure:         cookie.secure,
          httpOnly:       cookie.httpOnly,
          sameSite:       cookie.sameSite as any,
          expirationDate: Math.floor(Date.now() / 1000) + 365 * 24 * 60 * 60, // 1 year
        }).catch(() => {});
      });

      this.installPermissionPolicy(sess);

      this.sessionInitialised = true;
      console.log('[BrowserTabView] Session initialised:', BROWSER_SESSION_PARTITION);
    }

    return sess;
  }

  /**
   * Site permissions (camera, mic, location, clipboard read, …). Without a
   * handler Electron silently grants every request to every website. See
   * browserPermissions.ts for the policy.
   */
  private installPermissionPolicy(sess: Electron.Session): void {
    let storePath: string | null = null;
    try {
      storePath = path.join(Electron.app.getPath('userData'), 'browser-site-permissions.json');
    } catch { /* tests / app not ready — keep decisions in memory */ }

    const policy = new BrowserPermissionPolicy(new SitePermissionStore(storePath), async(origin, description) => {
      const parent = this.activeAgentWindow();
      const options: Electron.MessageBoxOptions = {
        type:      'question',
        buttons:   ['Block', 'Allow'],
        defaultId: 0,
        cancelId:  0,
        message:   `${ new URL(origin).host } wants to ${ description }`,
        detail:    'Sulla will remember your choice for this site.',
      };
      const { response } = parent && !parent.isDestroyed()
        ? await Electron.dialog.showMessageBox(parent, options)
        : await Electron.dialog.showMessageBox(options);

      return response === 1;
    });

    const isUserVisible = (wc: Electron.WebContents): boolean => {
      const tabId = [...this.views].find(([, view]) => view.webContents === wc)?.[0];
      const owner = tabId ? this.ownerFor(tabId) : null;
      if (tabId && owner && this.focusedFor(owner) === tabId) return true;
      // Popup windows (OAuth, "sized" window.open) are real, visible windows.
      try {
        return !!Electron.BrowserWindow.fromWebContents(wc);
      } catch {
        return false;
      }
    };

    sess.setPermissionCheckHandler((_wc, permission, requestingOrigin, details) => {
      return policy.check(permission, originOf(requestingOrigin) ?? originOf((details as any)?.requestingUrl), details as any);
    });
    sess.setPermissionRequestHandler((wc, permission, callback, details) => {
      const origin = originOf((details as any)?.requestingUrl) ?? originOf(wc.getURL());
      const permissionParent = this.ownerFor([...this.views.keys()].find(id => this.views.get(id)?.webContents === wc) ?? '');

      policy.request({ permission, origin, details: details as any, userVisible: isUserVisible(wc) })
        .then(callback, () => callback(false));
    });
  }

  // ---------------------------------------------------------------------------
  // Lifecycle
  // ---------------------------------------------------------------------------

  createView(tabId: string, url: string, bounds: Electron.Rectangle, ownerWindow: Electron.BrowserWindow | null = this.activeAgentWindow(), viewport?: AgentViewport, backgroundOnly = false): void {
    // Idempotent: if the view already exists, just navigate (if URL changed)
    // and cache the new bounds. Actual attach/visibility state is driven
    // exclusively by `focusedTabId` via reconcileVisibility.
    if (viewport !== undefined) this.agentViewports.validate(viewport);
    const existing = this.views.get(tabId);
    if (existing) {
      if (ownerWindow && this.owners.get(tabId) !== ownerWindow) throw new Error(`Browser tab "${ tabId }" is owned by another window`);
      if (viewport !== undefined) this.setAgentViewport(tabId, viewport);
      if (existing.webContents.getURL() !== url) {
        existing.webContents.loadURL(url).catch(() => {});
      }
      // setBounds owns the drawable-bounds gate: a 0x0 / non-finite mount
      // rectangle is dropped (keeping the last drawable pane and any pending
      // transfer gate), and only the focused view is pushed on-screen — an
      // unfocused view stays parked at its agent viewport.
      this.setBounds(tabId, bounds, ownerWindow ?? undefined);
      return;
    }

    const mainWindow = ownerWindow;

    if (!mainWindow) {
      throw new Error('[BrowserTabView] Cannot create view — main window not found');
    }

    // Make sure shared session is ready
    const browserSession = this.ensureSession();

    const view = new WebContentsView({
      webPreferences: {
        // Same-origin policy stays ON. These tabs hold the user's real logged-in
        // sessions; with webSecurity off any page could read any other site's
        // data (fetch with cookies, no CORS) and load mixed content.
        webSecurity:          true,
        contextIsolation:     false,
        nodeIntegration:      false,
        session:              browserSession,
        // Bind the bridge preload to this WebContents directly. Session-level
        // registered preloads are not reliably inherited by WebContentsView,
        // leaving window.sullaBridge undefined on both user and agent tabs.
        preload:              BROWSER_TAB_PRELOAD_PATH,
        // Set this before the renderer is created. Electron documents that
        // backgroundThrottling also controls the Page Visibility API; setting
        // it after construction can leave the initial document hidden.
        backgroundThrottling: false,
      },
    });

    if (view.webContents.session !== browserSession) {
      throw new Error('[BrowserTabView] WebContentsView did not adopt the shared browser session');
    }

    this.parkedEmulation.track(view.webContents);

    // Disable background throttling so the Chromium renderer stays awake and
    // the compositor keeps producing frames even when the view is parked
    // off-screen. Without this, capturePage returns empty NativeImage on
    // brand-new views that have never been in a visible position.
    view.webContents.setBackgroundThrottling(false);

    if (viewport !== undefined) this.agentViewports.set(view.webContents, viewport);
    const parked = this.agentViewports.parked(view.webContents);
    view.setBounds(parked);
    this.parkedEmulation.apply(view.webContents, parked);
    this.views.set(tabId, view);
    this.owners.set(tabId, mainWindow);
    this.credentialProtection.bind(view.webContents, mainWindow);
    // A hidden renderer can mount before it has layout. Never cache a
    // zero-sized human pane; until the owner supplies real layout, fall back
    // to this tab's own agent viewport rather than a second default size.
    this.latestBounds.set(tabId, this.hasDrawableBounds(bounds) ? bounds : this.agentViewports.unplacedPane(view.webContents));
    this.viewHealth.set(tabId, this.newViewHealth());
    this.lastActiveAt.set(tabId, Date.now());
    this.startHealthMonitor();

    // Forward guest warnings/errors to the main log so preload / guest bridge
    // failures are visible. info/debug chatter from arbitrary websites is
    // dropped: it is noise, costs a synchronous log write per line, and can
    // carry page data we have no business persisting.
    new BrowserGuestConsoleForwarder(CredentialFilledDocumentGuard.forWebContents(view.webContents), console)
      .attach(view.webContents, tabId);

    // Wire up event listeners that forward state to the renderer
    this.attachListeners(tabId, view, backgroundOnly);
    this.trackOwnerWindow(mainWindow);
    for (const listener of this.viewCreatedListeners) {
      try {
        listener(tabId, view.webContents);
      } catch (err) {
        console.warn(`[BrowserTabView] view-created listener failed tabId=${ tabId }:`, err);
      }
    }

    view.webContents.loadURL(url).catch((err) => {
      console.error(`[BrowserTabView] Failed to load URL for tabId=${ tabId }:`, err);
    });

    // Run reconciliation unconditionally so the new view lands in the
    // correct state: attached at top+real bounds if it's the focused tab,
    // attached off-screen if not. Always attaching (even for background
    // tabs) is what keeps the compositor alive so agent-initiated captures
    // of never-viewed tabs still work.
    this.reconcileVisibility();

    console.log(`[BrowserTabView] Created view tabId=${ tabId } url=${ redactUrl(url) }`);
  }

  destroyView(tabId: string): void {
    const view = this.views.get(tabId);

    if (!view) {
      return;
    }

    const mainWindow = this.ownerFor(tabId);

    if (mainWindow) {
      try {
        mainWindow.contentView.removeChildView(view);
      } catch { /* view may already be detached */ }
    }

    this.stopRetry(tabId);
    (view.webContents as any).close?.();
    this.credentialProtection.unbind(view.webContents);
    this.views.delete(tabId);
    this.owners.delete(tabId);
    this.viewHealth.delete(tabId);
    this.latestBounds.delete(tabId);
    this.awaitingOwnerBounds.delete(tabId);
    this.failedUrls.delete(tabId);
    this.lastActiveAt.delete(tabId);
    this.sleepingTabs.delete(tabId);
    this.faviconUrls.delete(tabId);
    this.clearPendingCredentials(tabId);
    if (mainWindow && this.focusedFor(mainWindow) === tabId) {
      this.focusedTabIds.delete(mainWindow.id);
      // No reconcile needed — the view is gone; detach already happened above.
    }
    if (this.views.size === 0 && this.healthMonitor) {
      clearInterval(this.healthMonitor);
      this.healthMonitor = null;
    }
    console.log(`[BrowserTabView] Destroyed view tabId=${ tabId }`);
  }

  private destroyWindowViews(owner: Electron.BrowserWindow): void {
    for (const [tabId, tabOwner] of [...this.owners]) if (tabOwner === owner && !this.transferringTabs.has(tabId)) this.destroyView(tabId);
    this.focusedTabIds.delete(owner.id);
    this.trackedOwnerWindowIds.delete(owner.id);
  }

  /** Move the existing native view without replacing its WebContents or navigation state. */
  moveViewToWindow(tabId: string, targetWin: Electron.BrowserWindow, options: { focus?: boolean } = {}): boolean {
    if (this.shuttingDown) return false;
    const view = this.views.get(tabId);
    const oldOwner = this.ownerFor(tabId);
    if (!view || !oldOwner || targetWin.isDestroyed()) return false;
    if (oldOwner === targetWin) {
      if (options.focus) this.setFocusedTab(tabId, undefined, undefined, targetWin);
      return true;
    }
    this.captureBounds.delete(view);
    try { oldOwner.contentView.removeChildView(view) } catch { /* detached already */ }
    const parked = this.agentViewports.parked(view.webContents);
    view.setBounds(parked);
    this.parkedEmulation.apply(view.webContents, parked);
    this.credentialProtection.bind(view.webContents, targetWin, () => targetWin.contentView.addChildView(view, 0));
    this.trackOwnerWindow(targetWin);
    this.owners.set(tabId, targetWin);
    this.awaitingOwnerBounds.add(tabId);
    this.appliedPlacement.delete(view);
    const previousFocus = this.focusedFor(oldOwner);
    if (previousFocus === tabId) {
      this.focusedTabIds.delete(oldOwner.id);
    }
    if (options.focus) this.focusedTabIds.set(targetWin.id, tabId);
    this.reconcileVisibility(oldOwner);
    this.reconcileVisibility(targetWin);
    return true;
  }

  // ---------------------------------------------------------------------------
  // Navigation
  // ---------------------------------------------------------------------------

  navigateTo(tabId: string, url: string): void {
    const wc = this.getWebContents(tabId);

    if (wc) {
      wc.loadURL(url).catch((err) => {
        if (CredentialFilledDocumentGuard.forWebContents(wc).isCredentialFillTainted()) {
          console.warn('[BrowserTabView] credential-filled-navigation-failed');
        } else {
          console.error(`[BrowserTabView] navigateTo failed for tabId=${ tabId }:`, err);
        }
      });
    }
  }

  goBack(tabId: string): void {
    this.getWebContents(tabId)?.navigationHistory.goBack();
  }

  goForward(tabId: string): void {
    this.getWebContents(tabId)?.navigationHistory.goForward();
  }

  reload(tabId: string): void {
    this.getWebContents(tabId)?.reload();
  }

  stop(tabId: string): void {
    this.getWebContents(tabId)?.stop();
  }

  // ---------------------------------------------------------------------------
  // Layout
  // ---------------------------------------------------------------------------

  /** A selected tab stays live even in a minimized window: restore/show has no
   * synchronous placement handshake, so parking it could flash an agent layout. */
  beginTabCapture(tabId: string, wc: Electron.WebContents, once?: AgentViewport): CapturePlacement {
    const view = this.views.get(tabId);
    const owner = this.ownerFor(tabId);
    if (!view || view.webContents !== wc || !owner || this.shuttingDown) throw new Error('Browser tab unavailable');
    const size = this.agentViewports.resolve(wc, once);
    const displayDpr = this.displayDpr(owner);
    if (!displayDpr) throw new Error('Browser display unavailable');
    const isFocused = () => this.focusedFor(owner) === tabId;
    const live = isFocused();
    const assertCurrent = () => {
      if (this.shuttingDown || this.views.get(tabId) !== view || this.ownerFor(tabId) !== owner || isFocused() !== live ||
          (!live && this.captureBounds.get(view) !== size)) throw new Error('Browser tab placement changed during capture');
    };
    if (live) return { displayDpr, resized: false, assertCurrent, release: () => {} };

    const persisted = this.agentViewports.resolve(wc);
    const resized = size.width !== persisted.width || size.height !== persisted.height;
    this.wakeView(tabId);
    this.captureBounds.set(view, size);
    const release = () => {
      if (this.captureBounds.get(view) !== size) return; // focus/transfer already reconciled
      this.captureBounds.delete(view);
      if (!this.shuttingDown && this.views.get(tabId) === view && this.ownerFor(tabId) === owner && !isFocused()) {
        this.reconcileVisibility(owner, tabId, true);
      }
    };
    try {
      this.reconcileVisibility(owner, tabId);
      return { displayDpr, parkedViewport: size, resized, assertCurrent, release };
    } catch (error) {
      this.appliedPlacement.delete(view);
      release();
      throw error;
    }
  }

  /** Hidden views never become renderer tabs. ChromeApiService serializes their
   * attach/close lifecycle; this manager owns their one-shot capture bounds. */
  beginHiddenCapture(view: WebContentsView, owner: Electron.BrowserWindow, once?: AgentViewport): CapturePlacement {
    const wc = view.webContents;
    const displayDpr = this.displayDpr(owner);
    if (!displayDpr || wc.isDestroyed()) throw new Error('Hidden tab unavailable');
    const size = this.agentViewports.resolve(wc, once);
    const persisted = this.agentViewports.resolve(wc);
    const resized = size.width !== persisted.width || size.height !== persisted.height;
    const release = () => {
      if (owner.isDestroyed() || wc.isDestroyed()) return;
      const parked = this.agentViewports.parked(wc);
      if (resized) view.setBounds(parked);
      this.parkedEmulation.apply(wc, parked, true);
    };
    try {
      if (resized) view.setBounds(this.agentViewports.parked(wc, size));
      this.parkedEmulation.apply(wc, size);
      return { displayDpr, parkedViewport: size, resized, release, assertCurrent: () => {
        if (owner.isDestroyed() || wc.isDestroyed()) throw new Error('Hidden tab unavailable');
      } };
    } catch (error) {
      release();
      throw error;
    }
  }

  setAgentViewport(tabId: string, viewport: AgentViewport): void {
    const view = this.views.get(tabId);
    if (!view) throw new Error('Cannot set viewport for a missing tab');
    this.agentViewports.set(view.webContents, viewport);
    const owner = this.ownerFor(tabId);
    if (owner && (this.focusedFor(owner) !== tabId || this.awaitingOwnerBounds.has(tabId))) {
      this.reconcileVisibility(owner, tabId);
    }
  }

  /** A pane rectangle the compositor can actually draw: finite and non-empty. */
  private hasDrawableBounds(bounds: Electron.Rectangle): boolean {
    return [bounds.x, bounds.y, bounds.width, bounds.height].every(Number.isFinite) && bounds.width > 0 && bounds.height > 0;
  }

  /**
   * Cache the renderer's latest layout rectangle for a tab. Bounds are
   * tracked for every tab whether focused or not — the renderer's
   * ResizeObserver streams them continuously. Only the focused tab's
   * bounds get pushed to the native view; unfocused tabs have no
   * on-screen presence to position.
   */
  setBounds(tabId: string, bounds: Electron.Rectangle, ownerWindow?: Electron.BrowserWindow): boolean {
    const view = this.views.get(tabId);
    if (!view) return false;
    const owner = this.ownerFor(tabId);
    if (ownerWindow && owner !== ownerWindow) {
      console.debug(`[BrowserTabView] ignored stale bounds from non-owner window=${ ownerWindow.id } tabId=${ tabId }`);
      return false;
    }
    // Ignore transient hidden/mount rectangles, preserving the last drawable
    // geometry and the transfer gate until the owner supplies real layout.
    if (!this.hasDrawableBounds(bounds)) return false;
    this.latestBounds.set(tabId, bounds);
    this.awaitingOwnerBounds.delete(tabId);
    if (owner && this.focusedFor(owner) === tabId) {
      this.reconcileVisibility(owner);
    }
    return true;
  }

  /**
   * THE authoritative visibility mutator. Pass `tabId` to make that tab
   * the focused (visible) one, or `null` to detach all browser tabs
   * (e.g. when the user switches to chat mode or the login overlay
   * comes up). Every caller — renderer, chrome-api, login overlay —
   * funnels through here. `reconcileVisibility` does the mechanical work.
   */
  setFocusedTab(tabId: string | null, clearOnlyIfFocusedTabId?: string, sentAt?: number, ownerWindow: Electron.BrowserWindow | null = this.activeAgentWindow()): void {
    if (!ownerWindow || ownerWindow.isDestroyed()) return;
    if (tabId && !this.ownsTab(tabId, ownerWindow)) throw new Error(`Browser tab "${ tabId }" is not owned by this window`);
    const focusedTabId = this.focusedFor(ownerWindow);
    if (tabId === null && clearOnlyIfFocusedTabId && focusedTabId !== clearOnlyIfFocusedTabId) {
      console.log(`[BrowserTabView] ignored stale focus clear from ${ clearOnlyIfFocusedTabId }; focused=${ focusedTabId ?? '(none)' }`);
      return;
    }
    if (focusedTabId === tabId) return;
    console.log(`[BrowserTabView] setFocusedTab ${ focusedTabId ?? '(none)' } → ${ tabId ?? '(none)' } window=${ ownerWindow.id }`);
    if (focusedTabId) this.lastActiveAt.set(focusedTabId, Date.now());
    if (tabId) this.focusedTabIds.set(ownerWindow.id, tabId);
    else this.focusedTabIds.delete(ownerWindow.id);
    if (tabId) this.viewHealth.set(tabId, this.newViewHealth());
    const started = Date.now();
    const touched = this.reconcileVisibility(ownerWindow);
    // ipcWaitMs = renderer send → main handling. A high value means the main
    // process event loop was busy (agent streams etc.), not the view swap.
    const ipcWait = sentAt ? `${ started - sentAt }` : 'n/a';
    perf.log(`[TabSwitchTiming] to=${ tabId ?? '(none)' } ipcWaitMs=${ ipcWait } reconcileMs=${ Date.now() - started } viewsTouched=${ touched }/${ this.views.size }`);
  }

  /**
   * Observe every tab view as it is created — e.g. ChromeApiService attaches
   * chrome.webNavigation / history listeners here. Existing views are
   * replayed so late subscribers miss nothing. Returns an unsubscribe fn.
   */
  onViewCreated(listener: (tabId: string, wc: Electron.WebContents) => void): () => void {
    this.viewCreatedListeners.add(listener);
    for (const [tabId, view] of this.views) listener(tabId, view.webContents);

    return () => this.viewCreatedListeners.delete(listener);
  }

  getFocusedTab(ownerWindow: Electron.BrowserWindow | null = this.activeAgentWindow()): string | null {
    return ownerWindow ? this.focusedFor(ownerWindow) : null;
  }

  /**
   * The chrome renderer lost keyboard focus from a text field the human was
   * typing in, without the human doing anything in the chrome. Hand focus
   * back to the chrome unless the human actually clicked/typed into a page
   * (that's a legitimate move) or switched to another window or app.
   * Returns true when the renderer may refocus its field.
   */
  reclaimChromeFocus(mainWebContents: Electron.WebContents, recentInputMs = 1_500): boolean {
    const mainWindow = this.windowForSender(mainWebContents);
    if (!mainWindow || mainWindow.isDestroyed()) return false;
    if (!mainWindow.isFocused()) return false;
    if (Date.now() - this.lastPageUserInputAt < recentInputMs) return false;
    if (!mainWebContents.isFocused()) mainWebContents.focus();

    return true;
  }

  /**
   * Bring the window's child-view list into agreement with
   * `focusedTabId`:
   *   - The focused view is attached at the top of z-order at its latest
   *     bounds (so it overlays the Vue chat renderer).
   *   - Every other view stays attached but parked off-screen at
   *     negative x-coordinates, with a valid non-zero size so the
   *     compositor keeps producing frames for CDP screenshots independently
   *     of the human pane. The capturePage health probe remains separate.
   *
   * This is the ONLY place in the codebase that mutates
   * contentView.addChildView / removeChildView / setBounds for tab views.
   */
  private reconcileVisibility(ownerWindow?: Electron.BrowserWindow, onlyTabId?: string, refreshEmulation = false): number {
    if (this.shuttingDown) return 0;
    const windows = ownerWindow ? [ownerWindow] : [...new Set(this.owners.values())];
    if (!windows.length) { const active = this.activeAgentWindow(); if (active) windows.push(active); }
    let totalTouched = 0;

    for (const mainWindow of windows) {
    if (mainWindow.isDestroyed()) continue;
    const focusedTabId = this.focusedFor(mainWindow);
    let touched = 0;
    let promoted = false;

    for (const [tabId, view] of this.views) {
      if ((onlyTabId !== undefined && onlyTabId !== tabId) || this.owners.get(tabId) !== mainWindow) continue;
      if (tabId === focusedTabId) this.captureBounds.delete(view);
      if (tabId === focusedTabId && !this.awaitingOwnerBounds.has(tabId)) {
        // Explicitly clear any native hidden state before attaching/promoting
        // the focused view. Parked views remain drawable off-screen for agent
        // capture, while focused pages report visibilityState=visible.
        this.parkedEmulation.clear(view.webContents);
        view.setVisible(true);
        view.webContents.setBackgroundThrottling(false);
        this.sleepingTabs.delete(tabId);
        this.lastActiveAt.set(tabId, Date.now());
        const bounds = this.latestBounds.get(tabId);
        if (bounds) view.setBounds(bounds);
        touched++;
        this.appliedPlacement.set(view, 'focused');
        try {
          // addChildView on an attached view promotes it to top of z-order;
          // on a detached view, re-attaches at top. Either way: top.
          this.credentialProtection.bind(view.webContents, mainWindow, () => mainWindow.contentView.addChildView(view));
          promoted = true;
        } catch (err) {
          console.warn(`[BrowserTabView] reconcile attach failed tabId=${ tabId }:`, err);
        }
      } else {
        // Park off-screen. Keep the view attached so its compositor stays
        // alive — detached WebContentsViews stop painting in Electron 40
        // even with stayHidden, which breaks capturePage.
        const parked = this.agentViewports.parked(view.webContents, this.captureBounds.get(view));
        // Window id in the key: a recreated main window must re-attach every view.
        const placement = `${ mainWindow.id }:${ parked.x },${ parked.y },${ parked.width },${ parked.height }`;
        // Already parked here — re-bounding and re-ordering it again is pure
        // native churn on every switch.
        if (this.appliedPlacement.get(view) === placement) {
          this.parkedEmulation.apply(view.webContents, parked, refreshEmulation);
          continue;
        }
        touched++;
        view.setBounds(parked);
        if (!this.sleepingTabs.has(tabId)) view.setVisible(true);
        this.parkedEmulation.apply(view.webContents, parked, refreshEmulation);
        this.appliedPlacement.set(view, placement);
        try {
          // Ensure still attached (no-op if already attached). Index 0 puts
          // it at the bottom of z-order so focused tab overlays cleanly.
          this.credentialProtection.bind(view.webContents, mainWindow, () => mainWindow.contentView.addChildView(view, 0));
        } catch (err) {
          console.warn(`[BrowserTabView] reconcile park failed tabId=${ tabId }:`, err);
        }
      }
    }

    // The focused page just went to the top; an open overlay (vault popup) goes back above it.
    if (promoted) this.overlays.raiseAbove(mainWindow);
    totalTouched += touched;
    }
    return totalTouched;
  }

  // ---------------------------------------------------------------------------
  // Compositor / input-routing wedge recovery
  // ---------------------------------------------------------------------------

  private static readonly HEALTH_PROBE_INTERVAL_MS = 8_000;
  private static readonly HEALTH_PROBE_TIMEOUT_MS = 3_000;
  private static readonly CAPTURE_FAILURE_THRESHOLD = 2;
  private static readonly STUCK_SCROLL_THRESHOLD = 3;
  private static readonly RECOVERY_COOLDOWN_MS = 1_500;

  private newViewHealth(): ViewHealth {
    return {
      captureFailures: 0,
      stuckScrolls:    0,
      probeInFlight:   false,
      recovering:      false,
      lastRecoveryAt:  0,
      recoveryStage:   null,
    };
  }

  private startHealthMonitor(): void {
    if (this.healthMonitor) return;

    this.healthMonitor = setInterval(() => {
      this.sleepIdleViews();
      for (const owner of new Set(this.owners.values())) this.probeFocusedView(owner).catch((err) => {
        console.warn('[BrowserTabView] focused-view health probe failed:', err);
      });
    }, BrowserTabViewManager.HEALTH_PROBE_INTERVAL_MS);
    this.healthMonitor.unref?.();
  }

  // ---------------------------------------------------------------------------
  // Background-tab sleep
  // ---------------------------------------------------------------------------

  /** A parked tab nobody has focused or driven for this long is put to sleep. */
  static readonly IDLE_SLEEP_MS = 2 * 60_000;

  /**
   * Parked tabs stay attached off-screen and marked visible so agent tools
   * can capture and drive them instantly — but that also means every hidden
   * tab ran at full foreground speed forever (rAF, video, timers), burning
   * CPU/GPU/battery for pages nobody is looking at.
   *
   * After IDLE_SLEEP_MS without focus or programmatic use, a parked tab is
   * hidden (page sees visibilitychange → hidden) and background-throttled,
   * which is exactly how Chrome treats background tabs. Tabs that are
   * loading or playing audio are left alone. Any programmatic use goes
   * through wakeView() first, restoring the proven attached+visible state.
   */
  sleepIdleViews(now = Date.now()): void {
    for (const [tabId, view] of this.views) {
      const owner = this.ownerFor(tabId);
      if ((owner && tabId === this.focusedFor(owner)) || this.sleepingTabs.has(tabId)) continue;
      const wc = view.webContents;
      try {
        if (wc.isDestroyed() || wc.isLoading() || wc.isCurrentlyAudible()) continue;
      } catch {
        continue;
      }
      if (now - (this.lastActiveAt.get(tabId) ?? 0) < BrowserTabViewManager.IDLE_SLEEP_MS) continue;

      try {
        view.setVisible(false);
        wc.setBackgroundThrottling(true);
        this.sleepingTabs.add(tabId);
      } catch (err) {
        console.warn(`[BrowserTabView] sleep failed tabId=${ tabId }:`, err);
      }
    }
  }

  /**
   * Mark a tab as in active programmatic use and, if it was asleep, restore
   * it to the awake parked state (visible to the compositor, unthrottled) so
   * screenshots, scripting and input behave exactly as before. Call before
   * driving a tab that may not be focused.
   */
  wakeView(tabId: string): void {
    const view = this.views.get(tabId);
    if (!view) return;
    this.lastActiveAt.set(tabId, Date.now());
    if (!this.sleepingTabs.delete(tabId)) return;
    try {
      view.setVisible(true);
      view.webContents.setBackgroundThrottling(false);
      const owner = this.ownerFor(tabId);
      if (owner && this.focusedFor(owner) !== tabId) {
        this.parkedEmulation.apply(view.webContents, this.agentViewports.resolve(view.webContents, this.captureBounds.get(view)), true);
      }
    } catch (err) {
      console.warn(`[BrowserTabView] wake failed tabId=${ tabId }:`, err);
    }
  }

  isSleeping(tabId: string): boolean {
    return this.sleepingTabs.has(tabId);
  }

  /**
   * capturePage is intentionally used here rather than the screenshot tool's
   * CDP path: an empty NativeImage is the known signal for the detached-view
   * compositor wedge. Probe only the visible, settled view to avoid waking
   * every parked tab or treating navigation as a failure.
   */
  private async probeFocusedView(window: Electron.BrowserWindow): Promise<void> {
    const tabId = this.focusedFor(window);
    if (!tabId) return;

    const view = this.views.get(tabId);
    const health = this.viewHealth.get(tabId);

    if (!view || !health || health.probeInFlight || health.recovering) return;
    if (view.webContents.isDestroyed() || view.webContents.isLoading()) return;

    const bounds = this.latestBounds.get(tabId);
    if (!bounds || bounds.width < 1 || bounds.height < 1) return;

    // Nothing is on screen to be wedged while the window is hidden or
    // minimized — skip the GPU readback entirely.
    const mainWindow = window;
    if (!mainWindow || mainWindow.isDestroyed() || !mainWindow.isVisible() || mainWindow.isMinimized()) return;

    // The wedge signal is "no compositor frame" (empty NativeImage), which a
    // small region reports just as well as a full-page capture — at a tiny
    // fraction of the readback cost every probe interval.
    const probeRect = {
      x:      0,
      y:      0,
      width:  Math.min(64, Math.max(1, Math.floor(bounds.width))),
      height: Math.min(64, Math.max(1, Math.floor(bounds.height))),
    };

    health.probeInFlight = true;
    try {
      const image = await Promise.race([
        view.webContents.capturePage(probeRect, { stayHidden: true, stayAwake: true }),
        new Promise<never>((_resolve, reject) => setTimeout(
          () => reject(new Error('capturePage health probe timed out')),
          BrowserTabViewManager.HEALTH_PROBE_TIMEOUT_MS,
        )),
      ]);

      if (this.views.get(tabId) !== view || !mainWindow || this.focusedFor(mainWindow) !== tabId) return;

      if (image.isEmpty()) {
        await this.recordCaptureFailure(tabId, 'empty NativeImage');
      } else {
        health.captureFailures = 0;
      }
    } catch (err) {
      if (this.views.get(tabId) !== view || !mainWindow || this.focusedFor(mainWindow) !== tabId) return;
      const reason = err instanceof Error ? err.message : String(err);

      await this.recordCaptureFailure(tabId, reason);
    } finally {
      health.probeInFlight = false;
    }
  }

  private async recordCaptureFailure(tabId: string, reason: string): Promise<void> {
    const health = this.viewHealth.get(tabId);
    if (!health) return;

    health.captureFailures++;
    if (health.captureFailures < BrowserTabViewManager.CAPTURE_FAILURE_THRESHOLD) return;

    health.captureFailures = 0;
    await this.recoverWedgedView(tabId, `capture watchdog: ${ reason }`);
  }

  private handleScrollHeartbeat(tabId: string, moved: boolean): void {
    const owner = this.ownerFor(tabId);
    if (!owner || tabId !== this.focusedFor(owner)) return;

    const health = this.viewHealth.get(tabId);
    if (!health || health.recovering) return;

    if (moved) {
      health.stuckScrolls = 0;
      health.recoveryStage = null;
      return;
    }

    health.stuckScrolls++;
    if (health.stuckScrolls < BrowserTabViewManager.STUCK_SCROLL_THRESHOLD) return;

    health.stuckScrolls = 0;
    this.recoverWedgedView(tabId, 'wheel events reached a scrollable DOM target without scroll movement').catch((err) => {
      console.warn(`[BrowserTabView] scroll-input recovery failed tabId=${ tabId }:`, err);
    });
  }

  private async recoverWedgedView(tabId: string, reason: string): Promise<void> {
    if (this.shuttingDown) return;
    const health = this.viewHealth.get(tabId);
    const view = this.views.get(tabId);
    const mainWindow = this.ownerFor(tabId);

    if (!health || !view || !mainWindow || tabId !== this.focusedFor(mainWindow)) return;
    if (health.recovering || Date.now() - health.lastRecoveryAt < BrowserTabViewManager.RECOVERY_COOLDOWN_MS) return;

    health.recovering = true;
    health.lastRecoveryAt = Date.now();
    const shouldRecreate = health.recoveryStage === 'reattached';
    const action = shouldRecreate ? 'recreate-preserving-webContents' : 'detach-reattach';

    console.warn(`[BrowserTabView] wedge recovery fired tabId=${ tabId } action=${ action } reason=${ reason }`);

    try {
      mainWindow.contentView.removeChildView(view);
      await new Promise(resolve => setTimeout(resolve, 50));

      if (this.shuttingDown || this.views.get(tabId) !== view || this.ownerFor(tabId) !== mainWindow || this.focusedFor(mainWindow) !== tabId) return;

      const bounds = this.latestBounds.get(tabId);
      this.parkedEmulation.clear(view.webContents);
      if (shouldRecreate) {
        const replacement = new WebContentsView({ webContents: view.webContents });

        replacement.webContents.setBackgroundThrottling(false);
        if (bounds) replacement.setBounds(bounds);
        this.views.set(tabId, replacement);
        this.credentialProtection.bind(replacement.webContents, mainWindow, () => mainWindow.contentView.addChildView(replacement));
        health.recoveryStage = 'recreated';
      } else {
        if (bounds) view.setBounds(bounds);
        this.credentialProtection.bind(view.webContents, mainWindow, () => mainWindow.contentView.addChildView(view));
        health.recoveryStage = 'reattached';
      }
      this.overlays.raiseAbove(mainWindow);

      this.views.get(tabId)?.webContents.focus();
      health.captureFailures = 0;
      health.stuckScrolls = 0;
    } catch (err) {
      console.warn(`[BrowserTabView] wedge recovery failed tabId=${ tabId } action=${ action }:`, err);
      this.reconcileVisibility();
    } finally {
      health.recovering = false;
    }
  }

  // ---------------------------------------------------------------------------
  // Scripting
  // ---------------------------------------------------------------------------

  async executeJavaScript(tabId: string, code: string): Promise<unknown> {
    const wc = this.getWebContents(tabId);

    if (!wc) {
      return undefined;
    }
    this.wakeView(tabId);

    try {
      return await wc.executeJavaScript(code, true);
    } catch (err) {
      if (CredentialFilledDocumentGuard.forWebContents(wc).isCredentialFillTainted()) {
        console.warn('[BrowserTabView] credential-filled-script-failed');
        return undefined;
      }
      const message = err instanceof Error ? err.message : String(err);

      console.error(`[BrowserTabViewManager] executeJavaScript failed for tab ${ tabId }: ${ message }`);

      return {
        error:      message,
        errorStack: err instanceof Error ? err.stack : undefined,
        result:     undefined,
        logs:       [],
        sullaLog:   [],
        timing:     0,
        mutations:  0,
        navigated:  false,
        url:        '',
        title:      '',
      };
    }
  }

  getTrustedMainFrameOrigin(tabId: string): string | null {
    return trustedFrameOrigin(this.views.get(tabId)?.webContents.mainFrame);
  }

  // ---------------------------------------------------------------------------
  // Accessors
  // ---------------------------------------------------------------------------

  getWebContents(tabId: string): Electron.WebContents | null {
    return this.views.get(tabId)?.webContents ?? null;
  }

  /** Returns the SullaWebRequestFixer instance for the shared browser session. */
  /** Favicon URL the tab's current page advertised, if any. */
  getFaviconUrl(tabId: string): string | null {
    return this.faviconUrls.get(tabId) ?? null;
  }

  getWebRequestFixer(): SullaWebRequestFixer | null {
    return this.webRequestFixer;
  }

  /**
   * Mark a host's certificate as accepted and reload the tab.
   * Called when the user clicks "Proceed" on the certificate warning page.
   */
  acceptCertificate(tabId: string): void {
    const originalUrl = this.failedUrls.get(tabId);

    if (!originalUrl) {
      console.warn(`[BrowserTabView] acceptCertificate: no failed URL for tabId=${ tabId }`);

      return;
    }

    try {
      const host = new URL(originalUrl).host;

      this.acceptedCertHosts.add(host);
      console.log(`[BrowserTabView] Certificate accepted for host=${ host }`);
    } catch {
      console.warn(`[BrowserTabView] acceptCertificate: invalid URL ${ originalUrl }`);

      return;
    }

    this.failedUrls.delete(tabId);

    const wc = this.getWebContents(tabId);

    if (wc) {
      wc.loadURL(originalUrl).catch((err) => {
        if (CredentialFilledDocumentGuard.forWebContents(wc).isCredentialFillTainted()) {
          console.warn('[BrowserTabView] credential-filled-certificate-reload-failed');
        } else {
          console.error('[BrowserTabView] acceptCertificate reload failed:', err);
        }
      });
    }
  }

  // ---------------------------------------------------------------------------
  // Auto-retry for failed loads
  // ---------------------------------------------------------------------------

  private static readonly RETRY_INTERVAL_MS = 5_000;
  private static readonly RETRY_MAX_INTERVAL_MS = 60_000;

  /**
   * Silently poll a URL that failed to load and reload the page once the
   * server answers (any HTTP status). Polls back off from 5s to 60s so a
   * tab left on a dead dev server doesn't probe it every 5s forever.
   */
  private startRetry(tabId: string, url: string): void {
    this.stopRetry(tabId); // clear any existing timer

    const attempt = (delayMs: number) => {
      const timer = setTimeout(async() => {
        if (this.retryTimers.get(tabId) !== timer) return;
        try {
          await Electron.net.fetch(url, {
            method: 'HEAD',
            signal: AbortSignal.timeout(3_000) as any,
          });
        } catch {
          // Still unreachable — back off and keep polling
          if (this.retryTimers.get(tabId) === timer && this.views.has(tabId)) {
            attempt(Math.min(delayMs * 2, BrowserTabViewManager.RETRY_MAX_INTERVAL_MS));
          }

          return;
        }

        if (this.retryTimers.get(tabId) !== timer) return;
        console.log(`[BrowserTabView] Auto-retry: server reachable again, reloading tabId=${ tabId }`);
        this.stopRetry(tabId);
        this.getWebContents(tabId)?.loadURL(url).catch(() => {});
      }, delayMs);

      timer.unref?.();
      this.retryTimers.set(tabId, timer);
    };

    attempt(BrowserTabViewManager.RETRY_INTERVAL_MS);
    console.log(`[BrowserTabView] Auto-retry started for tabId=${ tabId } (5s backing off to ${ BrowserTabViewManager.RETRY_MAX_INTERVAL_MS / 1000 }s)`);
  }

  private stopRetry(tabId: string): void {
    const timer = this.retryTimers.get(tabId);

    if (timer) {
      clearTimeout(timer);
      this.retryTimers.delete(tabId);
    }
  }

  // ---------------------------------------------------------------------------
  // Internal helpers
  // ---------------------------------------------------------------------------

  /**
   * Attach webContents event listeners that forward navigation/loading state
   * back to the renderer process via the MAIN window's webContents.
   */
  /** Build (or reuse) the origin → accounts index for saved website logins. */
  private async vaultAccountsByOrigin(): Promise<Map<string, VaultAccountMatch[]>> {
    if (!this.loginVault.available()) return new Map();
    if (this.vaultIndex && Date.now() - this.vaultIndex.builtAt < VAULT_INDEX_TTL_MS) {
      return this.vaultIndex.byOrigin;
    }
    if (this.vaultIndexBuild) return this.vaultIndexBuild;

    this.vaultIndexBuild = (async() => {
      const byOrigin = new Map<string, VaultAccountMatch[]>();
      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      const service = getIntegrationService();
      const accounts = await service.getAccounts('website');

      for (const acct of accounts) {
        const urlValue = await service.getIntegrationValue('website', 'website_url', acct.account_id);
        if (!urlValue?.value) continue;
        let origin: string;
        try {
          origin = new URL(urlValue.value).origin;
        } catch {
          continue;
        }
        const usernameValue = await service.getIntegrationValue('website', 'username', acct.account_id);
        const list = byOrigin.get(origin) ?? [];
        list.push({ accountId: acct.account_id, username: usernameValue?.value || acct.label, origin });
        byOrigin.set(origin, list);
      }
      this.vaultIndex = { builtAt: Date.now(), byOrigin };

      return byOrigin;
    })().finally(() => {
      this.vaultIndexBuild = null;
    });

    return this.vaultIndexBuild;
  }

  private invalidateVaultIndex(): void {
    this.vaultIndex = null;
  }

  /**
   * Send the saved accounts for `frame`'s own origin to that frame. The
   * page's __sullaVaultSetAccounts() receives them and shows the dropdown.
   */
  private async sendVaultMatchesToFrame(frame: Electron.WebFrameMain): Promise<void> {
    const origin = trustedFrameOrigin(frame);
    if (!origin) return;
    try {
      const matches = (await this.vaultAccountsByOrigin()).get(origin) ?? [];
      if (matches.length === 0 || trustedFrameOrigin(frame) !== origin) return;
      frame.executeJavaScript(`window.__sullaVaultSetAccounts && window.__sullaVaultSetAccounts(${ JSON.stringify(matches) });`).catch(() => {});
    } catch {
      console.error('[BrowserTabView] vault-match-delivery-failed');
    }
  }

  /**
   * Save a captured credential to the vault as a website integration account.
   */
  private async saveVaultCredential(origin: string, username: string, password: string, pageTitle?: string): Promise<void> {
    try {
      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      const service = getIntegrationService();
      await service.initialize();

      const accountId = (origin + '_' + username)
        .toLowerCase()
        .replace(/^https?:\/\//, '')
        .replace(/[^a-z0-9]+/g, '_')
        .replace(/^_|_$/g, '')
        .slice(0, 200);

      // Derive a nice label: use page title if available, otherwise domain
      const domain = origin.replace(/^https?:\/\//, '').replace(/^www\./, '');
      let label = domain;
      if (pageTitle) {
        // Clean up common suffixes like " - Login", " | Sign In", " - Log In"
        const cleanTitle = pageTitle
          .replace(/\s*[-|–—]\s*(log\s*in|sign\s*in|login|signin|account).*$/i, '')
          .replace(/\s*[-|–—]\s*$/, '')
          .trim();
        if (cleanTitle && cleanTitle.length > 1 && cleanTitle.length < 60) {
          label = cleanTitle;
        }
      }

      await service.setFormValues([
        { integration_id: 'website', account_id: accountId, property: 'website_url', value: origin },
        { integration_id: 'website', account_id: accountId, property: 'username', value: username },
        { integration_id: 'website', account_id: accountId, property: 'password', value: password },
        { integration_id: 'website', account_id: accountId, property: 'llm_access', value: 'autofill' },
      ]);
      await service.setAccountLabel('website', accountId, `${ label } (${ username })`);
      await service.setConnectionStatus('website', true, accountId);
      this.invalidateVaultIndex();
      console.log('[BrowserTabView] vault-credential-saved');
    } catch {
      console.error('[BrowserTabView] vault-credential-save-failed');
    }
  }

  /**
   * Update only the password for an existing vault account.
   */
  private async updateVaultPassword(accountId: string, password: string): Promise<void> {
    try {
      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      const service = getIntegrationService();
      await service.initialize();

      await service.setIntegrationValue({
        integration_id: 'website',
        account_id:     accountId,
        property:       'password',
        value:          password,
      });
      this.invalidateVaultIndex();
      console.log('[BrowserTabView] vault-password-updated');
    } catch {
      console.error('[BrowserTabView] vault-password-update-failed');
    }
  }

  /**
   * Autofill a login form by decrypting vault credentials and injecting directly.
   * Password goes from main process → tab JS, never enters LLM context.
   */
  /**
   * Check existing vault accounts and decide whether to show a save/update toast.
   * - Same username + same password → skip (already saved)
   * - Same username + different password → show "Update password?" toast
   * - New username → show "Save new account?" toast
   */
  private async setPendingCredentials(tabId: string, origin: string, username: string, password: string, pageTitle?: string, frame?: Electron.WebFrameMain): Promise<void> {
    this.clearPendingCredentials(tabId);
    // Nothing captured here could be saved or compared; do not hold the password.
    if (!this.loginVault.available()) return;

    try {
      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      const service = getIntegrationService();
      const accounts = await service.getAccounts('website');

      // Check if we already have this exact credential
      for (const acct of accounts) {
        const urlValue = await service.getIntegrationValue('website', 'website_url', acct.account_id);
        if (!urlValue?.value) continue;

        try {
          const savedOrigin = new URL(urlValue.value).origin;
          if (savedOrigin !== origin) continue;
        } catch { continue }

        const savedUsername = await service.getIntegrationValue('website', 'username', acct.account_id);
        if (savedUsername?.value !== username) continue;

        // Username matches — check password
        const savedPassword = await service.getIntegrationValue('website', 'password', acct.account_id);
        if (savedPassword?.value === password) {
          // Exact match — already saved, don't show toast
          console.log('[BrowserTabView] vault-credential-already-saved');
          return;
        }

        // Username matches but password changed — show update toast
        const timer = setTimeout(() => this.clearPendingCredentials(tabId), 90_000);
        this.pendingCredentials.set(tabId, {
          origin,
          username,
          password,
          timer,
          pageTitle,
          existingAccountId: acct.account_id,
          frame,
        });
        this.pushSaveToastToPage(tabId, true);
        return;
      }

      // No matching username — show save-new toast
      const timer = setTimeout(() => this.clearPendingCredentials(tabId), 90_000);
      this.pendingCredentials.set(tabId, {
        origin, username, password, timer, pageTitle, frame,
      });
      this.pushSaveToastToPage(tabId, false);
    } catch {
      console.error('[BrowserTabView] vault-credential-check-failed');
      // Fallback: show save toast anyway
      const timer = setTimeout(() => this.clearPendingCredentials(tabId), 90_000);
      this.pendingCredentials.set(tabId, {
        origin, username, password, timer, pageTitle, frame,
      });
      this.pushSaveToastToPage(tabId, false);
    }
  }

  private clearPendingCredentials(tabId: string): void {
    const pending = this.pendingCredentials.get(tabId);

    if (pending) {
      clearTimeout(pending.timer);
      this.pendingCredentials.delete(tabId);
    }
  }

  private pushSaveToastToPage(tabId: string, isUpdate: boolean): void {
    const pending = this.pendingCredentials.get(tabId);

    if (!pending) {
      return;
    }
    const view = this.views.get(tabId);

    if (!view) {
      return;
    }
    const action = isUpdate ? 'Update' : 'Save';
    const script = `window.__sullaVaultShowPendingSaveToast && window.__sullaVaultShowPendingSaveToast(${ JSON.stringify(pending.origin) }, ${ JSON.stringify(pending.username) }, ${ JSON.stringify(action) });`;

    // Only ever show the toast to a frame that still has the origin the
    // credential was captured on; after a cross-origin navigation it is gone.
    if (pending.frame && trustedFrameOrigin(pending.frame) === pending.origin) {
      pending.frame.executeJavaScript(script).catch(() => {});
    } else if (trustedFrameOrigin(view.webContents.mainFrame) === pending.origin) {
      view.webContents.executeJavaScript(script, true).catch(() => {});
    }
  }

  /**
   * Fill a saved login into the frame that asked for it — only when the
   * account was saved for exactly that frame's origin. Without this check any
   * page could request any account id and receive its decrypted password.
   */
  private async autofillVaultCredential(tabId: string, accountId: string, frame: Electron.WebFrameMain): Promise<void> {
    if (!this.loginVault.available()) return;
    try {
      const origin = trustedFrameOrigin(frame);
      if (!origin) return;
      const allowed = ((await this.vaultAccountsByOrigin()).get(origin) ?? []).some(a => a.accountId === accountId);
      if (!allowed) {
        console.warn('[BrowserTabView] vault-autofill-origin-mismatch');

        return;
      }

      const { getIntegrationService } = await import('@pkg/agent/services/IntegrationService');
      const service = getIntegrationService();
      await service.initialize();

      const formValues = await service.getFormValues('website', accountId);
      const stored: Record<string, string> = {};
      for (const fv of formValues) {
        stored[fv.property] = fv.value;
      }

      const username = stored['username'] || '';
      const password = stored['password'] || '';
      if (!username && !password) return;

      // Re-check right before injecting: the frame may have navigated away
      // while the vault was being read.
      if (!this.views.has(tabId) || trustedFrameOrigin(frame) !== origin) return;

      const script = `
        (function() {
          var b = window.sullaBridge;
          if (!b) return;
          var f = b.detectLoginForm();
          if (!f || !f.hasLoginForm) return;
          if (f.usernameHandle) b.setValue(f.usernameHandle, ${ JSON.stringify(username) });
          if (f.passwordHandle) b.setValue(f.passwordHandle, ${ JSON.stringify(password) });
          // Auto-submit the form after filling
          setTimeout(function() {
            var pwEl = f.passwordField;
            var form = pwEl && pwEl.closest ? pwEl.closest('form') : null;
            if (form) {
              if (typeof form.requestSubmit === 'function') { form.requestSubmit(); }
              else { form.submit(); }
            } else {
              // No form — try clicking a submit button near the password field
              var container = pwEl ? pwEl.parentElement : document.body;
              for (var d = 0; d < 5 && container; d++) {
                var btn = container.querySelector('button[type="submit"], input[type="submit"], button:not([type])');
                if (btn) { btn.click(); break; }
                container = container.parentElement;
              }
            }
          }, 200);
        })();
      `;
      frame.executeJavaScript(script, true).catch(() => {});
      console.log('[BrowserTabView] vault-autofill-executed');
    } catch {
      console.error('[BrowserTabView] vault-autofill-failed');
    }
  }

  /**
   * Window-open policy shared by browser tabs and any popup they spawn.
   *
   * `target="_blank"` links and plain `window.open(url)` calls become Sulla
   * tabs — that is what the user expects from the embedded browser.
   *
   * Deny child opens while this document or a native popup ancestor is filled.
   *
   * Otherwise sized popups (`window.open(url, name, 'width=…,height=…')`, disposition
   * `new-window`) must stay real popups. Denying them makes `window.open()`
   * return `null`, which silently breaks every popup-based federated login:
   * Google Identity Services logs "Failed to open popup window", then the
   * `display=popup` / `redirect_uri=gis_transform` URL we re-opened as a tab
   * has no opener to postMessage the credential back to, so accounts.google.com
   * bounces through /restart → /signin/oauth → /accountchooser forever.
   */
  private buildWindowOpenHandler(guard: CredentialFilledDocumentGuard) {
    return (details: Electron.HandlerDetails): Electron.WindowOpenHandlerResponse => {
      if (guard.hasLiveCredentialFilledDocumentInOpenerChain()) {
        console.log('[BrowserTabView] credential-filled-window-open-suppressed');

        return { action: 'deny' };
      }
      if (this.isPopupRequest(details)) {
        return {
          action:                        'allow',
          outlivesOpener:                false,
          overrideBrowserWindowOptions:  {
            autoHideMenuBar: true,
            ...(guard.isCredentialFillTainted() ? { show: false } : {}),
            // Deliberately no width/height here — Electron already derives
            // those from `details.features`, and hardcoding them would
            // override the size the opener asked for.
            webPreferences:  {
              session:              this.ensureSession(),
              webSecurity:          true,
              contextIsolation:     false,
              nodeIntegration:      false,
              backgroundThrottling: false,
            },
          },
        };
      }

      // The renderer's open-url command persists the supplied URL before a
      // WebContents exists. Unlike a native popup, that path cannot inherit
      // the opener guard, so don't forward a tainted URL through it.
      if (guard.isCredentialFillTainted()) {
        console.log('[BrowserTabView] credential-filled-window-open-suppressed');

        return { action: 'deny' };
      }

      openUrlInApp(details.url);

      return { action: 'deny' };
    };
  }

  /**
   * True when the page asked for a popup window rather than a new tab.
   *
   * Chromium reports `new-window` for `window.open` calls that carry window
   * features; `features` is also non-empty in that case. Anything else —
   * `foreground-tab`, `background-tab`, `default` — is a link the user would
   * expect to land in a Sulla tab.
   */
  private isPopupRequest(details: Electron.HandlerDetails): boolean {
    if (details.disposition !== 'new-window' && !details.features) {
      return false;
    }

    // Only real web content gets a native window; never javascript:, file:,
    // data: or app:// URLs, which would escape the browser sandbox.
    try {
      const { protocol } = new URL(details.url);

      return protocol === 'https:' || protocol === 'http:';
    } catch {
      return false;
    }
  }

  /**
   * Apply browser-tab semantics to a popup Electron just created for us:
   * same window-open policy, console forwarding, and a guard so a popup can
   * never outlive the app window it belongs to.
   */
  private configurePopupWindow(
    popup: Electron.BrowserWindow,
    url: string,
    ownerForPopup: () => Electron.BrowserWindow | null,
    openerGuard: CredentialFilledDocumentGuard,
  ): void {
    const popupGuard = CredentialFilledDocumentGuard.forWebContents(popup.webContents);
    popupGuard.inheritCredentialTaintFrom(openerGuard);
    this.credentialProtection.bind(popup.webContents, popup);
    if (!popupGuard.isCredentialFillTainted()) console.log(`[BrowserTabView] popup window opened url=${ url }`);

    popup.webContents.setWindowOpenHandler(this.buildWindowOpenHandler(popupGuard));
    if (popupGuard.isCredentialFillTainted()) popup.show();
    popup.webContents.on('did-create-window', (nested, details) => {
      if (ownerForPopup()) this.configurePopupWindow(nested, details.url, ownerForPopup, popupGuard);
    });

    popup.webContents.on('console-message', (event) => {
      if (popupGuard.isCredentialFillTainted()) {
        console.log('[BrowserTabView] credential-filled-popup-console-event-suppressed');
      } else {
        console.log(`[BrowserTabView:popup@${ event.lineNumber }] [${ event.level }] ${ event.message }`);
      }
    });

    const closePopup = () => {
      if (!popup.isDestroyed()) {
        popup.close();
      }
    };

    const bindOwnerClose = () => {
      const owner = ownerForPopup();
      if (!owner) { closePopup(); return }
      owner.once('closed', closePopup);
      popup.once('closed', () => owner.removeListener('closed', closePopup));
    };
    bindOwnerClose();

    popup.once('ready-to-show', () => popup.focus());
  }

  private attachListeners(tabId: string, view: WebContentsView, backgroundOnly: boolean): void {
    const wc = view.webContents;
    const currentOwner = () => this.ownerFor(tabId);

    const credentialGuard = CredentialFilledDocumentGuard.forWebContents(wc);

    // A parked page can run script or receive synthetic clicks, but it
    // must not route window.open/target=_blank into foreground UI.
    const openWindow = this.buildWindowOpenHandler(credentialGuard);
    wc.setWindowOpenHandler(details => {
      const owner = currentOwner();
      if (backgroundOnly || !owner || this.focusedFor(owner) !== tabId) return { action: 'deny' };
      return openWindow(details);
    });

    // A real popup keeps `window.opener` alive; that channel is how federated
    // sign-in hands the credential back. Wire the new window into the same
    // session/handlers the tab views use so nested popups behave too.
    wc.on('did-create-window', (popup, details) => {
      const owner = currentOwner();
      if (owner) this.configurePopupWindow(
        popup, details.url, currentOwner, credentialGuard,
      );
    });

    const sendState = () => {
      // If we're showing an error page (data: URL), report the original
      // failed URL so the address bar stays readable and retryable.
      const currentUrl = wc.getURL();
      const displayUrl = (currentUrl.startsWith('data:') && this.failedUrls.has(tabId))
        ? this.failedUrls.get(tabId)!
        : currentUrl;

      // Both consumers can persist metadata. Project sensitive state once,
      // before sending it to either the registry or the address bar.
      const tainted = credentialGuard.isCredentialFillTainted();
      const meta = {
        url:       tainted ? this.safeFilledUrl(displayUrl) : displayUrl,
        title:     tainted ? 'Credential-filled page' : wc.getTitle(),
        isLoading: wc.isLoading(),
      };

      tabRegistry.updateMeta(tabId, meta);

      const owner = currentOwner();
      if (owner) safeSend(owner.webContents, 'browser-tab-view:state-update', {
        tabId,
        ...meta,
        canGoBack:    wc.navigationHistory.canGoBack(),
        canGoForward: wc.navigationHistory.canGoForward(),
      });
    };

    wc.on('did-navigate', () => {
      this.faviconUrls.delete(tabId);
      sendState();
    });
    wc.on('did-navigate-in-page', sendState);
    wc.on('page-title-updated', sendState);
    wc.on('did-start-loading', sendState);
    wc.on('did-stop-loading', sendState);

    wc.on('page-favicon-updated', (_event, favicons) => {
      const icon = favicons.find(u => /^https?:/i.test(u));
      if (icon) this.faviconUrls.set(tabId, icon);
    });

    // Tell the chrome when the human actually clicks or types inside the
    // page. Bookmark preview tabs become permanent on the first real
    // interaction; scrolling and hovering deliberately don't count.
    let lastUserInputAt = 0;
    wc.on('input-event', (_event, input) => {
      if (input.type !== 'mouseDown' && input.type !== 'rawKeyDown' && input.type !== 'keyDown') return;
      const now = Date.now();
      if (isRecentSyntheticInput(wc, now)) return;
      this.lastPageUserInputAt = now;
      if (now - lastUserInputAt < 1_000) return;
      lastUserInputAt = now;
      const owner = currentOwner();
      if (owner) safeSend(owner.webContents, 'browser-tab-view:user-input', { tabId });
    });

    // Inject a Shadow DOM context menu directly into the web page.
    // This renders inside the native WebContentsView layer so it's
    // always on top, and Shadow DOM isolates styles from the host page.
    // The injected menu reports clicks through __sullaBridgeEmit, which the
    // page itself can also call. Only honour an action while a menu Sulla
    // actually opened (from a native right-click) is live, and only once.
    let armedMenu: {
      until: number; generation: number; frame: Electron.WebFrameMain; owner: Electron.BrowserWindow;
      linkURL: string; srcURL: string; selectionText: string;
    } | undefined;

    wc.on('context-menu', (_event, params) => {
      const owner = currentOwner();
      if (!owner || owner.isDestroyed() || this.focusedFor(owner) !== tabId || isRecentSyntheticInput(wc, Date.now())) return;

      const ctx = {
        tabId,
        x:                     params.x,
        y:                     params.y,
        selectionText:         params.selectionText || '',
        linkURL:               params.linkURL || '',
        srcURL:                params.srcURL || '',
        mediaType:             params.mediaType || '',
        isEditable:            params.isEditable,
        misspelledWord:        params.misspelledWord || '',
        dictionarySuggestions: params.dictionarySuggestions || [],
        canGoBack:             wc.navigationHistory.canGoBack(),
        canGoForward:          wc.navigationHistory.canGoForward(),
        pageURL:               wc.getURL(),
      };

      const frame = wc.mainFrame;
      armedMenu = {
        until: Date.now() + CONTEXT_MENU_ARM_MS,
        generation: credentialGuard.getDocumentGeneration(),
        frame,
        owner,
        linkURL: ctx.linkURL,
        srcURL: ctx.srcURL,
        selectionText: ctx.selectionText,
      };

      const script = buildContextMenuInjection(ctx);

      wc.executeJavaScript(script, true).catch((err) => {
        if (credentialGuard.isCredentialFillTainted()) {
          console.warn('[BrowserTabView] credential-filled-context-menu-injection-failed');
        } else {
          console.error('[BrowserTabView] context menu injection failed:', err);
        }
      });
    });

    // Handle context menu actions from the injected Shadow DOM menu.
    // The menu calls __sullaBridgeEmit('context-menu-action', payload)
    // which arrives here via the preload's ipcRenderer.send().
    wc.ipc.on('browser-tab-view:bridge-event', (event: Electron.IpcMainEvent, msg: { type: string; data: any }) => {
      if (msg?.type === 'sulla:view-scroll-heartbeat') {
        this.handleScrollHeartbeat(tabId, msg.data?.moved === true);
        return;
      }
      if (msg?.type !== 'context-menu-action') return;
      const menu = armedMenu;
      if (!menu || !event.senderFrame || event.senderFrame !== menu.frame) return;
      armedMenu = undefined;
      const isCurrentMenu = () => this.getWebContents(tabId) === wc && wc.mainFrame === menu.frame &&
        currentOwner() === menu.owner && credentialGuard.getDocumentGeneration() === menu.generation;
      if (Date.now() > menu.until || !isCurrentMenu()) return;
      const action = msg.data?.action;
      const exportsPageData = action === 'copy' || action === 'cut' || action === 'copy-image' ||
        action === 'copy-link' || action === 'copy-image-address' || action === 'save-image' || action === 'view-source';
      const refuseExport = () => {
        if (!exportsPageData || !credentialGuard.isCredentialFillTainted()) return false;
        console.warn('[BrowserTabView] credential-filled-context-menu-export-refused');
        return true;
      };
      if (refuseExport()) return;

      // Always remove the menu element first to avoid it interfering
      // with actions like select-all or DOM-based operations.
      wc.executeJavaScript(
        'var m=document.querySelector("sulla-context-menu");if(m)m.remove();', true,
      ).catch(() => {}).then(() => {
        if (!isCurrentMenu() || refuseExport()) return;
        const data = msg.data || {};
        switch (action) {
        case 'copy': wc.copy(); break;
        case 'cut': wc.cut(); break;
        case 'paste': wc.paste(); break;
        case 'select-all': wc.selectAll(); break;
        case 'undo': wc.undo(); break;
        case 'redo': wc.redo(); break;
        case 'go-back': wc.navigationHistory.goBack(); break;
        case 'go-forward': wc.navigationHistory.goForward(); break;
        case 'reload': wc.reload(); break;
        case 'copy-image': wc.copyImageAt(data.x ?? 0, data.y ?? 0); break;
        case 'inspect': wc.inspectElement(data.x ?? 0, data.y ?? 0); break;
        case 'replace-selection': wc.replace(data.text ?? ''); break;
        case 'add-to-dictionary': wc.session.addWordToSpellCheckerDictionary(data.word ?? ''); break;

        case 'copy-link':
          if (menu.linkURL) clipboard.writeText(menu.linkURL);
          break;

        case 'copy-image-address':
          if (menu.srcURL) clipboard.writeText(menu.srcURL);
          break;

        case 'save-image':
          if (menu.srcURL) wc.downloadURL(menu.srcURL);
          break;

        case 'view-source':
          if (credentialGuard.isCredentialFillTainted()) break;
          wc.executeJavaScript('document.documentElement.outerHTML', true).then((html) => {
            if (!isCurrentMenu() || credentialGuard.isCredentialFillTainted()) return;
            const { BrowserWindow: BW } = require('electron');
            const win = new BW({ width: 800, height: 600, title: `Source: ${ wc.getURL() }` });

            win.loadURL(`data:text/plain;charset=utf-8,${ encodeURIComponent(html as string) }`);
          }).catch(() => {});
          break;

        // Renderer routing is always bound to the source WebContents. Build
        // action-specific payloads; never forward guest routing fields.
        case 'open-link-tab':
        case 'ai-ask':
        case 'ai-summarize':
        case 'ai-translate':
        case 'ai-explain-page':
        case 'ai-screenshot': {
          if (credentialGuard.isCredentialFillTainted() || 'tabId' in data) break;
          const fields: { url?: string; text?: string; lang?: string } = {};
          if (action === 'open-link-tab') {
            if (typeof data.url !== 'string' || !data.url ||
              (data.url !== menu.linkURL && data.url !== menu.srcURL)) break;
            fields.url = data.url;
          }
          if (action === 'ai-ask' || action === 'ai-summarize' || action === 'ai-translate') {
            if (!menu.selectionText) break;
            fields.text = menu.selectionText;
          }
          if (action === 'ai-translate') {
            if (!['Spanish', 'French', 'German', 'Japanese', 'Chinese', 'Portuguese'].includes(data.lang)) break;
            fields.lang = data.lang;
          }
          safeSend(menu.owner.webContents, 'browser-context-menu:ai-action', { ...fields, tabId, action });
          break;
        }

        default:
          console.warn('[BrowserTabView] unknown-context-menu-action');
        }
      });
    });

    // Chrome-style certificate error handling: show a warning page with an
    // "Advanced > Proceed" option instead of silently accepting or hard-blocking.
    wc.on('certificate-error', (event, url, error, certificate, callback) => {
      // If user previously accepted this host, proceed silently
      try {
        const host = new URL(url).host;

        if (this.acceptedCertHosts.has(host)) {
          event.preventDefault();
          callback(true);

          return;
        }
      } catch { /* fall through to warning page */ }

      // Block the load and show the certificate warning page
      callback(false);

      const certPage = buildCertErrorPage(url, error, certificate);

      wc.loadURL(`data:text/html;charset=utf-8,${ encodeURIComponent(certPage) }`).catch(() => {});
      this.failedUrls.set(tabId, url);
      if (credentialGuard.isCredentialFillTainted()) {
        console.warn('[BrowserTabView] credential-filled-certificate-error');
      } else {
        console.warn(`[BrowserTabView] certificate-error tabId=${ tabId } error=${ error } url=${ redactUrl(url) }`);
      }
    });

    // Intercept the "Proceed anyway" action from the certificate warning page.
    // The page navigates to sulla://accept-cert which we catch here.
    wc.on('will-navigate', (event, url) => {
      if (url === 'sulla://accept-cert') {
        event.preventDefault();
        this.acceptCertificate(tabId);
      }
    });

    // Clear failed URL and stop retry polling on successful navigation.
    wc.on('did-navigate', () => {
      const url = wc.getURL();

      if (!url.startsWith('data:')) {
        this.failedUrls.delete(tabId);
        this.stopRetry(tabId);
      }
    });

    // Previously we forwarded sulla:injected / sulla:routeChanged / sulla:click
    // / sulla:pageContent / sulla:contentAdded / sulla:dialog to the renderer
    // for the WebviewHostBridge state machine. That machine is gone; no
    // consumer left. Vault and context-menu events still have dedicated
    // wc.ipc.on handlers below — those stay.

    // ── Vault: handle bridge events from guest pages ──
    // Route vault-related events from the guest bridge to the renderer.
    // Uses wc.ipc.on() which receives the payload as { type, data } directly,
    // matching the preload's ipcRenderer.send('browser-tab-view:bridge-event', { type, data }).
    wc.ipc.on('browser-tab-view:bridge-event', (event: Electron.IpcMainEvent, msg: { type: string; data: any }) => {
      if (!msg?.type?.startsWith('sulla:vault:')) return;

      // Pages can call __sullaBridgeEmit themselves (contextIsolation is off),
      // so the payload's `origin` is attacker-controlled. Vault access is
      // scoped to the origin the browser process says the SENDING frame has.
      const frame = event.senderFrame;
      const origin = trustedFrameOrigin(frame);
      if (!frame || !origin) return;

      const { type, data } = msg;

      if (type === 'sulla:vault:getMatches' || type === 'sulla:vault:loginFormDetected') {
        this.sendVaultMatchesToFrame(frame);
      }

      if (type === 'sulla:vault:credentialsPending') {
        if (typeof data?.username !== 'string' || typeof data?.password !== 'string') return;
        this.setPendingCredentials(tabId, origin, data.username, data.password, typeof data.title === 'string' ? data.title : undefined, frame);
      }

      if (type === 'sulla:vault:credentialsCaptured') {
        // User clicked "Save" or "Update" — retrieve password from pending store
        const pending = this.pendingCredentials.get(tabId);

        if (pending?.origin === origin) {
          if (pending.existingAccountId) {
            this.updateVaultPassword(pending.existingAccountId, pending.password);
          } else {
            this.saveVaultCredential(pending.origin, pending.username, pending.password, pending.pageTitle);
          }
          this.clearPendingCredentials(tabId);
        }
      }

      if (type === 'sulla:vault:credentialsDismissed') {
        this.clearPendingCredentials(tabId);
      }

      if (type === 'sulla:vault:autofillRequest' && typeof data?.accountId === 'string') {
        this.autofillVaultCredential(tabId, data.accountId, frame);
      }
    });

    // Also check vault on successful navigation (for pages where the login
    // form is already rendered in the initial HTML, not SPA-injected)
    // Re-show the save toast after a post-login navigation. (The old
    // per-load vault lookup here fed an IPC nothing listened to.)
    wc.on('did-stop-loading', () => {
      const pending = this.pendingCredentials.get(tabId);
      if (pending) {
        this.pushSaveToastToPage(tabId, !!pending.existingAccountId);
      }
    });

    // Show a Chrome-style error page when a site can't be reached,
    // then silently poll the URL and auto-reload when it becomes available.
    wc.on('did-fail-load', (_event, errorCode, errorDescription, validatedURL, isMainFrame) => {
      if (!isMainFrame) return;
      // -3 = ABORTED (user cancelled / navigated away) — don't show error
      if (errorCode === -3) return;

      // Remember the original URL so the address bar stays readable
      this.failedUrls.set(tabId, validatedURL);

      const errorPage = buildErrorPage(validatedURL, errorCode, errorDescription);

      wc.loadURL(`data:text/html;charset=utf-8,${ encodeURIComponent(errorPage) }`).catch(() => {});
      if (credentialGuard.isCredentialFillTainted()) {
        console.warn('[BrowserTabView] credential-filled-load-failed');
      } else {
        console.warn(`[BrowserTabView] did-fail-load tabId=${ tabId } code=${ errorCode } desc=${ errorDescription } url=${ redactUrl(validatedURL) }`);
      }

      // Start polling — check every 5 seconds if the site is back up
      this.startRetry(tabId, validatedURL);
    });
  }
}

/**
 * Strip query string and fragment before a URL is logged — they routinely
 * carry session tokens, OAuth codes and signed-URL secrets.
 */
export function redactUrl(url: string): string {
  try {
    const parsed = new URL(url);

    if (parsed.protocol === 'data:') return 'data:(redacted)';

    return `${ parsed.origin }${ parsed.pathname }${ parsed.search || parsed.hash ? '?…' : '' }`;
  } catch {
    return '(unparseable url)';
  }
}

/** Escape text for safe interpolation into HTML element content and quoted attributes. */
export function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Only http(s) URLs may become clickable links on the generated pages. */
function safeHref(url: string): string {
  try {
    const { protocol } = new URL(url);

    return protocol === 'http:' || protocol === 'https:' ? escapeHtml(url) : '#';
  } catch {
    return '#';
  }
}

/**
 * Generates a Chrome-style error page. Every interpolated value is escaped:
 * URLs, hostnames and error text are attacker-influenced, and this page runs
 * with the tab preload (bridge + vault hooks) attached.
 */
export function buildErrorPage(url: string, errorCode: number, errorDescription: string): string {
  // Map common Chromium network error codes to user-friendly messages
  const messages: Record<number, { title: string; detail: string }> = {
    [-2]:   { title: 'Network error', detail: 'A network error occurred.' },
    [-6]:   { title: 'File not found', detail: 'The file could not be found.' },
    [-7]:   { title: 'Too many redirects', detail: 'The page redirected too many times.' },
    [-15]:  { title: 'Connection reset', detail: 'The connection was reset.' },
    [-21]:  { title: 'Network changed', detail: 'A network change was detected.' },
    [-100]: { title: 'Connection closed', detail: 'The connection was closed unexpectedly.' },
    [-101]: { title: 'Connection reset', detail: 'The connection was reset.' },
    [-102]: { title: 'Connection refused', detail: 'The server refused the connection.' },
    [-103]: { title: 'Connection failed', detail: 'Could not connect to the server.' },
    [-104]: { title: 'Connection failed', detail: 'Could not connect to the server.' },
    [-105]: { title: 'Name not resolved', detail: 'The server\'s DNS address could not be found.' },
    [-106]: { title: 'Internet disconnected', detail: 'You are not connected to the internet.' },
    [-109]: { title: 'Address unreachable', detail: 'The server address is unreachable.' },
    [-110]: { title: 'SSL protocol error', detail: 'An SSL protocol error occurred.' },
    [-112]: { title: 'Connection timed out', detail: 'The connection to the server timed out.' },
    [-118]: { title: 'Connection timed out', detail: 'The connection to the server timed out.' },
    [-130]: { title: 'Proxy connection failed', detail: 'Could not connect through the proxy server.' },
    [-200]: { title: 'Certificate error', detail: 'The server\'s certificate is not trusted.' },
    [-201]: { title: 'Certificate date invalid', detail: 'The server\'s certificate has expired or is not yet valid.' },
    [-202]: { title: 'Certificate authority invalid', detail: 'The server\'s certificate authority is not trusted.' },
  };

  const info = messages[errorCode] || { title: 'This page can\u2019t be reached', detail: errorDescription || 'An unexpected error occurred.' };

  let hostname = '';

  try {
    hostname = new URL(url).hostname;
  } catch {
    hostname = url;
  }

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>${ escapeHtml(info.title) }</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      background: #0d1117;
      color: #c9d1d9;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 40px;
    }
    .error-container {
      max-width: 480px;
      text-align: center;
    }
    .error-icon {
      width: 64px;
      height: 64px;
      margin: 0 auto 24px;
      border-radius: 50%;
      background: #161b22;
      display: flex;
      align-items: center;
      justify-content: center;
      font-size: 28px;
    }
    h1 {
      font-size: 20px;
      font-weight: 600;
      margin-bottom: 8px;
      color: #e6edf3;
    }
    .hostname {
      font-size: 14px;
      color: #8b949e;
      margin-bottom: 16px;
      word-break: break-all;
    }
    .detail {
      font-size: 14px;
      color: #8b949e;
      line-height: 1.5;
      margin-bottom: 24px;
    }
    .error-code {
      font-size: 12px;
      color: #484f58;
      font-family: monospace;
    }
    .retry-btn {
      display: inline-block;
      padding: 8px 20px;
      border-radius: 6px;
      border: 1px solid #30363d;
      background: #21262d;
      color: #c9d1d9;
      font-size: 14px;
      cursor: pointer;
      margin-bottom: 16px;
      text-decoration: none;
    }
    .retry-btn:hover { background: #30363d; }
  </style>
</head>
<body>
  <div class="error-container">
    <div class="error-icon">\u26A0\uFE0F</div>
    <h1>${ escapeHtml(info.title) }</h1>
    <p class="hostname">${ escapeHtml(hostname) }</p>
    <p class="detail">${ escapeHtml(info.detail) }</p>
    <a class="retry-btn" href="${ safeHref(url) }">Reload</a>
    <p class="error-code">ERR_${ escapeHtml(errorDescription.replace(/^net::ERR_/i, '').replace(/\s+/g, '_').toUpperCase()) } (${ Number(errorCode) })</p>
  </div>
</body>
</html>`;
}

/**
 * Generates a Chrome-style certificate warning page with Advanced / Proceed
 * option. Certificate subject/issuer come straight from the (untrusted)
 * server, so every interpolated value is escaped.
 */
export function buildCertErrorPage(url: string, error: string, certificate: Electron.Certificate): string {
  let hostname = '';

  try {
    hostname = new URL(url).hostname;
  } catch {
    hostname = url;
  }

  const issuer = certificate.issuerName || 'Unknown';
  const subject = certificate.subjectName || hostname;
  const validFrom = certificate.validStart ? new Date(certificate.validStart * 1000).toLocaleDateString() : 'Unknown';
  const validTo = certificate.validExpiry ? new Date(certificate.validExpiry * 1000).toLocaleDateString() : 'Unknown';
  const fingerprint = certificate.fingerprint || 'Unknown';

  return `<!DOCTYPE html>
<html>
<head>
  <meta charset="utf-8">
  <title>Your connection is not private</title>
  <style>
    * { margin: 0; padding: 0; box-sizing: border-box; }
    body {
      font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, Helvetica, Arial, sans-serif;
      background: #0d1117;
      color: #c9d1d9;
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      padding: 40px;
    }
    .error-container { max-width: 560px; text-align: center; }
    .error-icon {
      width: 72px; height: 72px; margin: 0 auto 24px;
      border-radius: 50%; background: #3b1d1d;
      display: flex; align-items: center; justify-content: center;
      font-size: 32px;
    }
    h1 { font-size: 22px; font-weight: 600; margin-bottom: 8px; color: #f85149; }
    .hostname { font-size: 14px; color: #8b949e; margin-bottom: 16px; word-break: break-all; }
    .detail { font-size: 14px; color: #8b949e; line-height: 1.6; margin-bottom: 24px; text-align: left; }
    .btn {
      display: inline-block; padding: 8px 20px; border-radius: 6px;
      border: 1px solid #30363d; background: #21262d; color: #c9d1d9;
      font-size: 14px; cursor: pointer; margin: 4px; text-decoration: none;
    }
    .btn:hover { background: #30363d; }
    .btn-proceed { border-color: #f8514966; color: #f85149; }
    .btn-proceed:hover { background: #3b1d1d; }
    .advanced-toggle {
      font-size: 13px; color: #58a6ff; cursor: pointer;
      margin-top: 16px; display: inline-block; background: none; border: none;
    }
    .advanced-toggle:hover { text-decoration: underline; }
    .advanced-section {
      display: none; margin-top: 20px; text-align: left;
      background: #161b22; border: 1px solid #30363d; border-radius: 8px; padding: 16px;
    }
    .advanced-section.open { display: block; }
    .cert-table { width: 100%; font-size: 13px; }
    .cert-table td { padding: 4px 0; vertical-align: top; }
    .cert-table td:first-child { color: #8b949e; width: 110px; white-space: nowrap; }
    .cert-table td:last-child { color: #c9d1d9; word-break: break-all; font-family: monospace; font-size: 12px; }
    .proceed-warning {
      font-size: 13px; color: #8b949e; margin: 16px 0 12px;
      line-height: 1.5; text-align: left;
    }
    .error-code { font-size: 12px; color: #484f58; font-family: monospace; margin-top: 12px; }
  </style>
</head>
<body>
  <div class="error-container">
    <div class="error-icon">\uD83D\uDD12</div>
    <h1>Your connection is not private</h1>
    <p class="hostname">${ escapeHtml(hostname) }</p>
    <p class="detail">
      Attackers might be trying to steal your information from <strong>${ escapeHtml(hostname) }</strong>
      (for example, passwords, messages, or credit cards). The server's security certificate
      is not trusted by this application.
    </p>
    <a class="btn" href="${ safeHref(url) }">Back to safety</a>
    <button class="advanced-toggle" onclick="document.getElementById('adv').classList.toggle('open')">
      Advanced
    </button>
    <div id="adv" class="advanced-section">
      <table class="cert-table">
        <tr><td>Subject</td><td>${ escapeHtml(subject) }</td></tr>
        <tr><td>Issuer</td><td>${ escapeHtml(issuer) }</td></tr>
        <tr><td>Valid from</td><td>${ escapeHtml(validFrom) }</td></tr>
        <tr><td>Valid until</td><td>${ escapeHtml(validTo) }</td></tr>
        <tr><td>Fingerprint</td><td>${ escapeHtml(fingerprint) }</td></tr>
        <tr><td>Error</td><td>${ escapeHtml(error) }</td></tr>
      </table>
      <p class="proceed-warning">
        This server could not prove that it is <strong>${ escapeHtml(hostname) }</strong>; its security
        certificate is not trusted. Proceeding may expose your data to third parties.
      </p>
      <a class="btn btn-proceed" href="sulla://accept-cert">Proceed to ${ escapeHtml(hostname) } (unsafe)</a>
    </div>
    <p class="error-code">NET::${ escapeHtml(error.toUpperCase().replace(/\s+/g, '_')) }</p>
  </div>
</body>
</html>`;
}
