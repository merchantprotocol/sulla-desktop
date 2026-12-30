// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Praxeic Inc, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

import os from 'os';
import path from 'path';

import Electron, {
  BrowserWindow, app, shell, ipcMain, screen, nativeTheme,
} from 'electron';

import { STARTUP_BACKGROUND } from '@pkg/config/theme';

import { WindowBoundsStore } from './WindowBoundsStore';
import { AgentWindowPersistence } from './AgentWindowPersistence';
import { shouldQuitOnAgentWindowClosed } from './agentWindowClose';
import { agentWindowRegistry, initialTabsQuery, setAgentWindowCreator, setAgentWindowMapping, type AgentWindowOptions } from './agentWindows';
import { supportWindowHost } from './SupportWindowHost';
import { TabTransferService } from '@pkg/main/tabs/TabTransferService';
import { FilesPreviewFrameNavigationGuard } from '@pkg/main/FilesPreviewFrameNavigationGuard';
import { IntegrationPanelFrameNavigationGuard } from '@pkg/main/IntegrationPanelFrameNavigationGuard';
import { InternalTabViewManager } from './internalTabViewManager';

import type { FailureDetails } from '@pkg/backend/backend';
import { getSettings } from '@pkg/config/settingsImpl';
import { FIRST_RUN_LAST_STEP, getFirstRunState } from '@pkg/main/firstRun/firstRunState';
import { firstRunTrace } from '@pkg/utils/firstRunTraceSink';
import { IpcRendererEvents } from '@pkg/typings/electron-ipc';
import Logging from '@pkg/utils/logging';
import paths from '@pkg/utils/paths';
import { isFirstRunTestInstance } from '@pkg/utils/instance';
import { AppStartupTelemetry } from '@pkg/main/startup/AppStartupTelemetry';
import { ChatRunStateIpcController } from '@pkg/main/chatRunStateIpc';
import { CommandOrControl, Shortcuts } from '@pkg/utils/shortcuts';

const console = Logging[`window_${ process.type || 'unknown' }`];
const rendererConsoleLog = Logging['renderer-console'];

/** Tracks successful first-run loads so late startup listeners can replay readiness safely. */
type FirstRunWindowWithLoadState = Electron.BrowserWindow & { firstRunWindowLoaded?: boolean };

/**
 * A mapping of window key (which is our own construct) to a window ID (which is
 * assigned by electron).
 */
export const windowMapping: Record<string, number> = {};
setAgentWindowMapping(windowMapping);

export { webRoot, mainUrl, agentWindowUrl } from './agentWindowUrl';
import { webRoot, mainUrl } from './agentWindowUrl';

supportWindowHost.register({ getWindow, createWindow, send, webRoot });

/**
 * Restore or focus a window if it is already open
 * @param window The Electron Browser window to show or restore
 * @returns Boolean: True if the browser window is shown or restored
 */
export const restoreWindow = (window: Electron.BrowserWindow | null): window is Electron.BrowserWindow => {
  if (window) {
    if (!window.isFocused()) {
      if (window.isMinimized()) {
        window.restore();
      }
      window.show();
    }

    return true;
  }

  return false;
};

/**
 * Return an existing window of the given ID.
 */
export function getWindow(name: string): Electron.BrowserWindow | null {
  return (name in windowMapping) ? BrowserWindow.fromId(windowMapping[name]) : null;
}

function isInternalURL(url: string) {
  return url.startsWith(`${ webRoot }/`);
}

/**
 * Open a given window; if it is already open, focus it.
 * @param name The window identifier; this controls window re-use.
 * @param url The URL to load into the window.
 * @param options A hash of options used by `new BrowserWindow(options)`
 */
export function createWindow(name: string, url: string, options: Electron.BrowserWindowConstructorOptions) {
  console.log('[createWindow] Called with name:', name, 'url:', url);
  let window = getWindow(name);

  if (restoreWindow(window)) {
    console.log('[createWindow] Restoring existing window:', name, '- NOT loading new URL');

    return window;
  }
  console.log('[createWindow] Creating NEW window:', name, 'url:', url);

  window = new BrowserWindow(options);
  const firstRunWindow = name === 'first-run' ? window as FirstRunWindowWithLoadState : undefined;
  if (firstRunWindow) firstRunWindow.firstRunWindowLoaded = false;
  const windowBootCreatedAt = Date.now(); // wall-clock timestamp for the created-at log
  const windowBootStartedAt = performance.now(); // monotonic start for elapsed durations
  const startupWindowKey = name === 'main-agent' ? 'main' : name.startsWith('agent:') ? name.slice('agent:'.length) : undefined;
  if (startupWindowKey) AppStartupTelemetry.emit('window-created', 'end', startupWindowKey);
  else console.info(`[WindowBoot] ${ name } created at ${ windowBootCreatedAt }`);
  window.once('ready-to-show', () => {
    const durationMs = Math.round(performance.now() - windowBootStartedAt);
    if (startupWindowKey) AppStartupTelemetry.emit('window-ready-to-show', 'end', startupWindowKey, { durationMs, elapsedSource: 'main' });
    else console.info(`[WindowBoot] ${ name } ready-to-show after ${ durationMs }ms`);
  });
  window.webContents.once('did-finish-load', () => {
    if (firstRunWindow) firstRunWindow.firstRunWindowLoaded = true;
    const durationMs = Math.round(performance.now() - windowBootStartedAt);
    if (startupWindowKey) AppStartupTelemetry.emit('window-did-finish-load', 'end', startupWindowKey, { durationMs, elapsedSource: 'main' });
    else console.info(`[WindowBoot] ${ name } did-finish-load after ${ durationMs }ms`);
  });
  window.webContents.on('console-message', (event) => {
    const { level, lineNumber, message } = event;
    const method = level === 'warning' ? 'warn' : level;

    console[method](`${ name }@${ lineNumber }: ${ message }`);
    if (level === 'warning' || level === 'error') {
      rendererConsoleLog[method](`${ name }@${ lineNumber }: ${ message }`);
    }
  });
  // Intercept navigation on the main window to prevent it from leaving
  // the app. Agent asset cards use <webview> tags with their own
  // webContents, so their navigations are handled separately in the
  // webview's own new-window/will-navigate events.
  window.webContents.on('will-navigate', (event, input) => {
    if (isInternalURL(input)) {
      return;
    }
    openUrlInApp(input);
    event.preventDefault();
  });
  new FilesPreviewFrameNavigationGuard().attach(window.webContents);
  const integrationPanelFrameGuard = new IntegrationPanelFrameNavigationGuard();
  integrationPanelFrameGuard.attach(window.webContents);
  window.webContents.setWindowOpenHandler((details) => {
    if (integrationPanelFrameGuard.shouldBlockWindowOpen(window.webContents, details)) {
      return { action: 'deny' };
    }
    if (isInternalURL(details.url)) {
      window?.webContents.loadURL(details.url);
    } else {
      openUrlInApp(details.url);
    }

    return { action: 'deny' };
  });
  window.webContents.on('did-fail-load', (event, errorCode, errorDescription, url) => {
    console.log(`Failed to load ${ url }: ${ errorCode } (${ errorDescription })`, event);
  });

  // Renderer crashed (OOM, uncaught exception, killed). Without this handler,
  // the window stays blank and any timer/observer still holding a reference
  // to webContents spams "Render frame was disposed" errors. Auto-reload so
  // the user gets a usable window back instead of having to quit and relaunch.
  window.webContents.on('render-process-gone', (_event, details) => {
    console.error(`[createWindow] renderer gone for "${ name }": reason=${ details.reason } exitCode=${ details.exitCode }`);
    if (details.reason === 'clean-exit' || details.reason === 'killed') {
      // Clean exits are expected during app quit; killed can be user action.
      return;
    }
    // Attempt auto-reload once. The window shell stays; we just replace the
    // renderer. loadURL is a no-op if the window is already being destroyed.
    try {
      if (!window?.isDestroyed()) {
        console.log(`[createWindow] auto-reloading "${ name }" after renderer crash`);
        window?.webContents.reload();
      }
    } catch (err) {
      console.error(`[createWindow] auto-reload of "${ name }" failed:`, err);
    }
  });

  // Renderer is alive but wedged (tight loop, sync XHR, etc.). Log for
  // diagnostics. Don't auto-kill — the user may have slow work running.
  window.webContents.on('unresponsive', () => {
    console.warn(`[createWindow] renderer unresponsive for "${ name }"`);
  });
  window.webContents.on('responsive', () => {
    console.log(`[createWindow] renderer responsive again for "${ name }"`);
  });

  console.debug('createWindow() name:', name, ' url:', url);
  window.loadURL(url);
  windowMapping[name] = window.id;

  return window;
}

/** The main window's last position and size, kept across restarts. */
const mainBounds = new WindowBoundsStore(path.join(paths.config, 'main-window-bounds.json'));
let agentWindowPersistence: AgentWindowPersistence | undefined;
function getAgentWindowPersistence(): AgentWindowPersistence {
  agentWindowPersistence ??= new AgentWindowPersistence(path.join(paths.config, 'agent-windows.json'), path.join(paths.config, 'main-window-bounds.json'));
  return agentWindowPersistence;
}
const updatesUrl = `${ webRoot }/updates.html`;
const firstRunUrl = `${ webRoot }/first-run.html`;

console.log('[window/index] URLs configured:', { webRoot, mainUrl });

/**
 * Open the main window (Agent); if it is already open, focus it.
 */
function createAgentWindow(name = 'main-agent', windowKey = 'main', requestedBounds?: AgentWindowOptions['bounds'], initialTabs: AgentWindowOptions['initialTabs'] = 'restore') {
  console.log('[openMain] Called. mainUrl:', mainUrl, 'webRoot:', webRoot);

  const fullSize = screen.getPrimaryDisplay().size;
  const workArea = screen.getPrimaryDisplay().workAreaSize;

  const defaultWidth = Math.trunc(fullSize.width * 0.9);
  const defaultHeight = workArea.height;
  // Where the user left it last time, if that spot is still on a connected display.
  const restoredMainBounds = windowKey === 'main' ? mainBounds.restore(screen.getAllDisplays().map(display => display.workArea)) : null;
  const saved = requestedBounds ?? restoredMainBounds;
  const persistedWindow = getAgentWindowPersistence().all().find(record => record.windowKey === windowKey);

  console.log('[openMain] Creating window with name: main-agent, url:', mainUrl);
  const knownKeys = getAgentWindowPersistence().all().map(record => record.windowKey);
  const url = `${ mainUrl }?windowKey=${ encodeURIComponent(windowKey) }&startupId=${ encodeURIComponent(AppStartupTelemetry.startupId) }&knownWindowKeys=${ encodeURIComponent(JSON.stringify([...knownKeys, windowKey])) }`;
  const windowURL = `${ url }${ initialTabsQuery(initialTabs) }`;
  const window = createWindow(
    name,
    windowURL,
    {
      title:           'Sulla Agent',
      x:               saved?.x ?? 0,
      y:               saved?.y ?? 0,
      width:           saved?.width ?? defaultWidth,
      height:          saved?.height ?? defaultHeight,
      resizable:       true,
      icon:            path.join(paths.resources, 'icons', 'sulla-app-icon.png'),
      backgroundColor: STARTUP_BACKGROUND,
      // macOS: hide native title bar, keep traffic lights overlaid on content
      ...(os.platform() === 'darwin'
        ? {
          titleBarStyle:        'hiddenInset',
          trafficLightPosition: { x: 16, y: 14 },
        }
        : {}),
      webPreferences: {
        devTools:         !app.isPackaged,
        nodeIntegration:  true,
        contextIsolation: false,
        webviewTag:       true,
        webSecurity:      false, // Allow fetch to localhost services (Ollama)
      },
    });

  guardCaptureStudioWindowClose(window);

  const persistGeometry = () => {
    const key = agentWindowRegistry.windowKeyOf(window);
    if (key) getAgentWindowPersistence().update(key, window.getNormalBounds(), window.isMaximized());
  };
  window.on('move', persistGeometry);
  window.on('resize', persistGeometry);
  window.on('maximize', persistGeometry);
  window.on('unmaximize', persistGeometry);
  window.on('close', () => { persistGeometry(); getAgentWindowPersistence().flush(); });
  if (mainBounds.track(window)) {
    if (restoredMainBounds?.fullScreen) window.setFullScreen(true);
    else if (persistedWindow?.maximized ?? restoredMainBounds?.maximized) window.maximize();
  }

  if (!Shortcuts.isRegistered(window)) {
    Shortcuts.register(
      window,
      {
        ...CommandOrControl,
        key: ',',
      },
      () => openPreferences(),
      'open preferences',
    );

    // ── File menu accelerators ──────────────────────────────────
    // Electron menu accelerators don't fire when an iframe/webview has
    // focus (the iframe swallows the keydown). Register them here via
    // before-input-event so they work regardless of focus target.

    Shortcuts.register(
      window,
      { ...CommandOrControl, key: 'N' },
      () => window.webContents.send('agent-command', { command: 'new-chat-tab' }),
      'new chat tab',
    );

    Shortcuts.register(
      window,
      { ...CommandOrControl, shift: true, key: 'N' },
      () => newAgentWindow(),
      'new agent window',
    );

    Shortcuts.register(
      window,
      { ...CommandOrControl, key: 'T' },
      () => window.webContents.send('agent-command', { command: 'new-browser-tab' }),
      'new browser tab',
    );

    Shortcuts.register(
      window,
      { ...CommandOrControl, key: '1' },
      () => window.webContents.send('agent-command', { command: 'open-tab', mode: 'chat' }),
      'open sulla agent',
    );

    Shortcuts.register(
      window,
      { ...CommandOrControl, key: '2' },
      () => window.webContents.send('agent-command', { command: 'open-tab', mode: 'integrations' }),
      'open integrations',
    );

    Shortcuts.register(
      window,
      { ...CommandOrControl, key: '3' },
      () => window.webContents.send('agent-command', { command: 'open-tab', mode: 'vault' }),
      'open password manager',
    );

    Shortcuts.register(
      window,
      { ...CommandOrControl, key: '4' },
      () => window.webContents.send('agent-command', { command: 'open-tab', mode: 'marketplace' }),
      'open abilities',
    );

    Shortcuts.register(
      window,
      { ...CommandOrControl, key: 'L' },
      () => openPreferences('models'),
      'open AI model preferences',
    );

    Shortcuts.register(
      window,
      { ...CommandOrControl, shift: true, key: 'U' },
      () => openPreferences('voice'),
      'open voice and audio preferences',
    );

  }

  window.on('closed', () => {
    const key = agentWindowRegistry.windowKeyOf(window);
    if (key) getAgentWindowPersistence().remove(key);
    const remainingAgentWindows = agentWindowRegistry.getAgentWindows().filter(other => other.id !== window.id).length;
    const quit = shouldQuitOnAgentWindowClosed({
      closingViaLastTab:   windowsClosedByLastTab.delete(window.id),
      remainingAgentWindows,
      quitOnClose:         getSettings().application.window.quitOnClose,
    });

    if (quit) {
      BrowserWindow.getAllWindows().forEach((window) => {
        window.close();
      });
      app.quit();
    }
  });

  app.dock?.show();
  return window;
}

setAgentWindowCreator(createAgentWindow);

export function openAgentWindow(options: AgentWindowOptions = {}) { return agentWindowRegistry.openAgentWindow(createAgentWindow, options); }
export function restoreAgentWindows() {
  const records = getAgentWindowPersistence().all();
  if (!records.length) return ensureAgentWindow();
  const workAreas = screen.getAllDisplays().map(display => display.workArea);
  let first: BrowserWindow | undefined;
  for (const record of records) {
    const bounds = workAreas.some(area => record.bounds.x < area.x + area.width && record.bounds.x + record.bounds.width > area.x && record.bounds.y < area.y + area.height && record.bounds.y + record.bounds.height > area.y) ? record.bounds : undefined;
    const win = openAgentWindow({ windowKey: record.windowKey, bounds, focus: false, initialTabs: 'restore' });
    if (record.maximized) win.maximize();
    first ??= win;
  }
  first?.show(); first?.focus();
  return first!;
}
export function ensureAgentWindow() { return agentWindowRegistry.ensureAgentWindow(createAgentWindow); }
export function newAgentWindow() { return openAgentWindow({ initialTabs: 'fresh-chat' }); }

export function openMain() { return agentWindowRegistry.getAgentWindows().length ? ensureAgentWindow() : restoreAgentWindows(); }

const windowsClosedByLastTab = new Set<number>();
const captureStudioTabsByWindow = new Map<number, Set<string>>();
const pendingCaptureStudioWindowCloses = new Map<number, { requestId: string; remaining: Set<string>; approved: boolean }>();
const approvedCaptureStudioWindowCloses = new Set<number>();
let captureStudioCloseRequestSequence = 0;

function guardCaptureStudioWindowClose(window: BrowserWindow): void {
  window.on('close', (event) => {
    if (approvedCaptureStudioWindowCloses.delete(window.id)) return;
    const tabIds = captureStudioTabsByWindow.get(window.id);
    if (!tabIds?.size) return;
    event.preventDefault();
    if (pendingCaptureStudioWindowCloses.has(window.id)) return;
    const requestId = `capture-window-close-${ ++captureStudioCloseRequestSequence }`;
    pendingCaptureStudioWindowCloses.set(window.id, { requestId, remaining: new Set(tabIds), approved: true });
    window.webContents.send('capture-studio:request-window-close', { requestId, tabIds: [...tabIds] });
  });
  window.on('closed', () => {
    captureStudioTabsByWindow.delete(window.id);
    pendingCaptureStudioWindowCloses.delete(window.id);
    approvedCaptureStudioWindowCloses.delete(window.id);
  });
}

export const getAgentWindows = () => agentWindowRegistry.getAgentWindows();
export const getActiveAgentWindow = () => agentWindowRegistry.getActiveAgentWindow();
export const isAgentWebContents = (wc: Electron.WebContents) => agentWindowRegistry.isAgentWebContents(wc);
export const agentWindowFor = (wc: Electron.WebContents) => agentWindowRegistry.agentWindowFor(wc);
export const windowKeyOf = (win: Electron.BrowserWindow) => agentWindowRegistry.windowKeyOf(win);

/**
 * Open a URL inside the app's browser tab instead of the system browser.
 * Ensures the main agent window is open, then sends an IPC command to
 * create a new browser tab navigating to the given URL.
 */
export function openUrlInApp(url: string, options: { agentOrigin?: boolean; ownerWindow?: BrowserWindow | null } = {}): void {
  if (options.agentOrigin) {
    const target = options.ownerWindow && !options.ownerWindow.isDestroyed() ? options.ownerWindow : getWindow('main-agent');
    if (target && !target.isDestroyed() && !target.webContents.isDestroyed()) {
      target.webContents.send('agent-command', { command: 'open-url', url, agentOrigin: true });
    }
    return;
  }
  if (options.ownerWindow && !options.ownerWindow.isDestroyed() && !options.ownerWindow.webContents.isDestroyed()) {
    options.ownerWindow.webContents.send('agent-command', { command: 'open-url', url });
    return;
  }
  sendToMain({ command: 'open-url', url });
}

/**
 * Open Preferences as a tab in the main window, or focus the one that's open.
 * @param section A section id (`models`, `voice`, `account`…) to show.
 */
export function openPreferences(section?: string): void {
  // Menu items pass their click arguments through; only a string names a section.
  sendToMain({ command: 'open-tab', mode: 'preferences', section: typeof section === 'string' ? section : undefined });
}

/**
 * Open Docker as a tab in the main window, or focus the one that's open.
 * @param section A Docker page (`containers`, `images`, `snapshots`…) to show.
 */
export function openDocker(section?: string): void {
  sendToMain({ command: 'open-tab', mode: 'docker', section: typeof section === 'string' ? section : undefined });
}

/**
 * Make sure the main window is open, then hand an `agent-command` to it.
 */
function sendToMain(payload: Record<string, unknown>): void {
  const existing = ensureAgentWindow();

  const sendCommand = (window: Electron.BrowserWindow) => {
    const send = () => {
      window.webContents.send('agent-command', payload);
    };

    if (window.webContents.isLoading()) {
      window.webContents.once('did-finish-load', send);
    } else {
      send();
    }
  };

  if (existing) {
    sendCommand(existing);
  } else {
    const poll = setInterval(() => {
      const window = getActiveAgentWindow();

      if (window) {
        clearInterval(poll);
        sendCommand(window);
      }
    }, 50);
    setTimeout(() => clearInterval(poll), 5000);
  }
}

// Allow renderer processes to open URLs inside the app via IPC.
if (process.type === 'browser') {
  app.on('before-quit', () => getAgentWindowPersistence().setQuitting());
  void import('./browserTabViewManager').then(({ BrowserTabViewManager }) => {
    new TabTransferService(ipcMain, screen, agentWindowRegistry.agentWindowFor.bind(agentWindowRegistry), agentWindowRegistry.getAgentWindowsByFocusOrder.bind(agentWindowRegistry), openAgentWindow, BrowserTabViewManager.getInstance(), options => new BrowserWindow(options), () => nativeTheme.shouldUseDarkColors, app).install();
  }).catch(error => console.error('[TabTransfer] Could not initialize transfer service', error));
  new ChatRunStateIpcController(ipcMain, agentWindowRegistry, async() => {
    const { getBackendGraphWebSocketService } = await import('@pkg/agent/services/BackendGraphWebSocketService');
    return getBackendGraphWebSocketService();
  }).register();
  ipcMain.on('open-url-in-app', (_event: Electron.IpcMainEvent, url: string) => {
    openUrlInApp(url);
  });
  ipcMain.on('agent-window:open', (event) => {
    if (agentWindowRegistry.isAgentWebContents(event.sender)) openAgentWindow({ initialTabs: 'fresh-chat' });
  });
  ipcMain.on('capture-studio:tab-mounted', (event, payload: { tabId?: string; mounted?: boolean }) => {
    const owner = agentWindowRegistry.agentWindowFor(event.sender);
    if (!owner || typeof payload?.tabId !== 'string') return;
    const tabs = captureStudioTabsByWindow.get(owner.id) ?? new Set<string>();
    if (payload.mounted) tabs.add(payload.tabId);
    else {
      tabs.delete(payload.tabId);
      const pending = pendingCaptureStudioWindowCloses.get(owner.id);
      if (pending?.remaining.delete(payload.tabId)) {
        pending.approved = false;
        if (!pending.remaining.size) {
          pendingCaptureStudioWindowCloses.delete(owner.id);
          windowsClosedByLastTab.delete(owner.id);
        }
      }
    }
    if (tabs.size) captureStudioTabsByWindow.set(owner.id, tabs);
    else captureStudioTabsByWindow.delete(owner.id);
  });
  ipcMain.on('capture-studio:window-close-response', (event, payload: { requestId?: string; tabId?: string; allow?: boolean }) => {
    const owner = agentWindowRegistry.agentWindowFor(event.sender);
    if (!owner || !payload?.requestId || !payload.tabId) return;
    const pending = pendingCaptureStudioWindowCloses.get(owner.id);
    if (!pending || pending.requestId !== payload.requestId || !pending.remaining.has(payload.tabId)) return;
    pending.remaining.delete(payload.tabId);
    if (!payload.allow) {
      pending.approved = false;
      windowsClosedByLastTab.delete(owner.id);
    }
    if (pending.remaining.size > 0) return;
    pendingCaptureStudioWindowCloses.delete(owner.id);
    if (pending.approved && !owner.isDestroyed()) {
      approvedCaptureStudioWindowCloses.add(owner.id);
      owner.close();
    }
  });
  ipcMain.on('agent-window:close-self', (event) => {
    const owner = agentWindowRegistry.agentWindowFor(event.sender);
    if (owner && !owner.isDestroyed()) {
      windowsClosedByLastTab.add(owner.id);
      // Let the close handler ask mounted Capture Studio tabs first. This also
      // prevents stale "close-self" intents from bypassing an active recording guard.
      if (!captureStudioTabsByWindow.get(owner.id)?.size) approvedCaptureStudioWindowCloses.add(owner.id);
      owner.close();
    }
  });
}

/**
 * Open the Updates window; if it is already open, focus it.
 *
 * This window is the single UI surface for all update operations:
 * manual checks, live download progress, and the Install & Restart button.
 */
export function openUpdatesWindow() {
  console.log('[openUpdatesWindow] Called.');

  const { width, height } = screen.getPrimaryDisplay().workAreaSize;

  const defaultWidth = Math.min(Math.trunc(width * 0.55), 640);
  const defaultHeight = Math.min(Math.trunc(height * 0.75), 620);

  const window = createWindow(
    'updates',
    updatesUrl,
    {
      title:          'Sulla Desktop - Updates',
      width:          defaultWidth,
      height:         defaultHeight,
      resizable:      true,
      minimizable:    true,
      maximizable:    false,
      icon:           path.join(paths.resources, 'icons', 'sulla-app-icon.png'),
      backgroundColor: '#0d1117',
      webPreferences: {
        devTools:         !app.isPackaged,
        nodeIntegration:  true,
        contextIsolation: false,
        webSecurity:      false,
      },
    });

  window.on('closed', () => {
    delete windowMapping['updates'];
  });

  app.dock?.show();

  return window;
}

/** Open or focus Capture Studio in the app's transferable tab system. */
export function openCaptureStudio(): void {
  const existing = InternalTabViewManager.getInstance().ownerForDescriptor((value) =>
    !!value && typeof value === 'object' && (value as { mode?: unknown }).mode === 'capture-studio');
  if (existing && !existing.isDestroyed()) {
    restoreWindow(existing);
    const focusStudioTab = () => existing.webContents.send('agent-command', { command: 'open-tab', mode: 'capture-studio' });
    if (existing.webContents.isLoading()) existing.webContents.once('did-finish-load', focusStudioTab);
    else focusStudioTab();
    return;
  }
  sendToMain({ command: 'open-tab', mode: 'capture-studio' });
}

/**
 * Attempts to resize and center window on parent or screen
 * @param window Electron Browser Window that needs to be resized
 * @param width Width of the browser window
 * @param height Height of the browser window
 */
function resizeWindow(window: Electron.BrowserWindow, width: number, height: number): void {
  const parent = window.getParentWindow();

  if (!parent) {
    window.center();
    window.setContentSize(width, height);

    return;
  }

  const { x: prefX, y: prefY, width: prefWidth } = parent.getBounds();
  const centered = prefX + Math.round((prefWidth / 2) - (width / 2));

  window.setContentBounds(
    {
      x: centered, y: prefY, width, height,
    },
  );
}

/**
 * Internal helper function to open a given modal dialog. Note that you
 * may have to send the dialog/ready event from ipcRenderer to get
 * your dialog to show.
 *
 * @param id The URL for the dialog, corresponds to a Nuxt page; e.g. FirstRun.
 * @param opts The usual browser-window options
 * @returns The opened window
 */
export function openDialog(id: string, opts?: Electron.BrowserWindowConstructorOptions, escapeKey = true) {
  console.debug('openDialog() id: ', id);
  const window = createWindow(
    id,
    // We use hash mode for the router, so `index.html#FirstRun` loads
    // pkg/sulla-desktop/pages/FirstRun.vue.
    `${ webRoot }/index.html#${ id }`,
    {
      width:           100,
      height:          100,
      autoHideMenuBar: !app.isPackaged,
      show:            false,
      modal:           true,
      resizable:       false,
      frame:           !(os.platform() === 'linux'),
      ...opts ?? {},
      webPreferences:  {
        devTools:                !app.isPackaged,
        nodeIntegration:         true, // required for ipcRenderer
        contextIsolation:        false,
        enablePreferredSizeMode: true,
        ...opts?.webPreferences ?? {},
      },
    },
  );

  window.menuBarVisible = false;

  window.webContents.on('ipc-message', (_event, channel) => {
    if (channel === 'dialog/ready') {
      window.show();
    }
  });

  window.webContents.on('preferred-size-changed', (_event, { width, height }) => {
    switch (process.platform) {
    case 'linux':
      resizeWindow(window, width, height);
      break;
    default:
      window.setContentSize(width, height);
    }
  });

  if (!Shortcuts.isRegistered(window) && escapeKey) {
    Shortcuts.register(
      window,
      { key: 'Escape' },
      () => {
        window.close();
      },
      'Close dialog',
    );
  }

  return window;
}

/**
 * Bring the first-run window to the front if it is open. Returns false when
 * there is no wizard.
 */
export function showFirstRunWindow(): boolean {
  const window = getWindow('first-run');

  if (!window || window.isDestroyed()) return false;
  Electron.app.dock?.show();
  if (window.isMinimized()) window.restore();
  window.show();
  window.focus();

  return true;
}

// One "Setup isn't finished" box at a time, shared by the close button and Cmd+Q.
let firstRunQuitPrompt: Promise<boolean> | undefined;
// The owner already chose Quit; the quit that follows must not ask again.
let firstRunQuitConfirmed = false;
// The before-quit now being handled was held to ask first; it won't quit.
let firstRunQuitHeld = false;

/**
 * Ask whether to quit an unfinished setup. The box is async, so main keeps
 * running (install progress, IPC, sign-in callbacks) while it is open.
 */
function confirmFirstRunQuit(window: Electron.BrowserWindow): Promise<boolean> {
  firstRunQuitPrompt ??= (async() => {
    // On Finishing, the sign-ins are still only in memory.
    const finishing = getFirstRunState().step >= FIRST_RUN_LAST_STEP;
    const { response } = await Electron.dialog.showMessageBox(window, {
      type: 'question',
      buttons: ['Keep setup open', 'Quit'],
      defaultId: 0,
      cancelId: 0,
      title: 'Setup isn\'t finished',
      message: finishing
        ? 'Setup isn\'t finished. If you quit now, you may need to enter your password again next time.'
        : 'Setup isn\'t finished. Quit and pick up where you left off?',
    });

    firstRunTrace('wizard', response === 1 ? 'close confirmed: quitting setup' : 'close cancelled: keeping setup open', { step: getFirstRunState().step });

    return response === 1;
  })().finally(() => {
    firstRunQuitPrompt = undefined;
  });

  return firstRunQuitPrompt;
}

function quitFirstRunIfConfirmed(quit: boolean): void {
  if (!quit) return;
  // before-quit flips appIsQuitting before Electron closes windows again,
  // so Cmd+Q and the close button share one confirmation and one quit path.
  firstRunQuitConfirmed = true;
  Electron.app.quit();
}

/**
 * Cmd+Q, the Dock or the tray while Finishing still holds sign-ins only in
 * memory: ask first, like the close button does. Returns true when the quit
 * is held for that question; the caller must cancel this quit.
 */
export function holdQuitForFirstRun(): boolean {
  const window = getWindow('first-run');

  if (firstRunQuitConfirmed || !window || window.isDestroyed()) return false;
  const state = getFirstRunState();

  if (state.step < FIRST_RUN_LAST_STEP || state.credentialsSaved !== false) return false;
  firstRunTrace('wizard', 'quit requested on Finishing; asking first');
  firstRunQuitHeld = true;
  void confirmFirstRunQuit(window).then(quitFirstRunIfConfirmed);

  return true;
}

/**
 * Open the first run window, and return once the user has accepted any
 * configuration required.
 */
export async function openFirstRunDialog() {
  console.log('[openFirstRunDialog] Called. mainUrl:', mainUrl, 'webRoot:', webRoot);

  const { x, y, width, height } = screen.getPrimaryDisplay().workArea;

  console.log('[openFirstRunDialog] Creating window with name: first-run, url:', `${ firstRunUrl }#FirstRun`);
  const window = createWindow(
    'first-run',
    `${ firstRunUrl }#FirstRun`,
    {
      title:          isFirstRunTestInstance() ? 'Sulla (first-run test) - First Run' : 'Sulla Desktop - First Run',
      x,
      y,
      width,
      height,
      resizable:      true,
      icon:           path.join(paths.resources, 'icons', 'sulla-app-icon.png'),
      closable:       true,
      webPreferences: {
        devTools:         !app.isPackaged,
        nodeIntegration:  true,
        contextIsolation: false,
        webviewTag:       true,
        webSecurity:      false, // Allow fetch to localhost services (Ollama)
      },
    });

  window.once('ready-to-show', () => {
    window.maximize();
  });

  let appIsQuitting = false;
  const allowCloseForQuit = () => {
    // holdQuitForFirstRun (an earlier before-quit listener) held this quit to
    // ask first; it isn't happening yet.
    if (firstRunQuitHeld) {
      firstRunQuitHeld = false;

      return;
    }
    appIsQuitting = true;
    // Shutdown can take a while; tell the wizard so it stops taking input.
    if (!window.isDestroyed()) window.webContents.send('first-run:quitting');
  };

  Electron.app.on('before-quit', allowCloseForQuit);

  // Closing an unfinished wizard is resumable, but never silent. The normal
  // coordinator close happens only after onboardingComplete is persisted.
  window.on('close', (event) => {
    if (window.isDestroyed() || appIsQuitting) return;
    event.preventDefault();
    void confirmFirstRunQuit(window).then(quitFirstRunIfConfirmed);
  });

  await (new Promise<void>((resolve) => {
    window.on('closed', resolve);
  }));
  Electron.app.off('before-quit', allowCloseForQuit);
}

/**
 * Open a dialog warning the user that RD cannot be run as root/administrator,
 * and return once the user has acknowledged this.
 */
export async function openDenyRootDialog() {
  const window = openDialog('DenyRoot', {
    frame:  true,
    width:  336,
    height: 170,
  });

  await (new Promise<void>((resolve) => {
    window.on('closed', resolve);
  }));
}

export type reqMessageId = 'ok' | 'linux-nested' | 'macOS-release';

/**
 * Open a dialog to show reason Desktop will not start
 * @param reasonId Specifies which message to show in dialog
 */
export async function openUnmetPrerequisitesDialog(reasonId: reqMessageId, ...args: any[]) {
  const window = openDialog('UnmetPrerequisites', { frame: true });

  window.webContents.on('ipc-message', (event, channel) => {
    if (channel === 'dialog/load') {
      window.webContents.send('dialog/populate', reasonId, ...args);
    }
  });
  await (new Promise<void>((resolve) => {
    window.on('closed', resolve);
  }));
}

/**
 * Open the error message window as a modal window.
 */
export async function openKubernetesErrorMessageWindow(titlePart: string, mainMessage: string, failureDetails: FailureDetails) {
  const window = openDialog('KubernetesError', {
    title:  `Sulla Desktop - Error`,
    width:  800,
    height: 494,
    parent: getActiveAgentWindow() ?? undefined,
    frame:  true,
  });

  window.webContents.on('ipc-message', (event, channel) => {
    if (channel === 'dialog/load') {
      window.webContents.send('dialog/populate', titlePart, mainMessage, failureDetails);
    }
  });
  await (new Promise<void>((resolve) => {
    window.on('closed', resolve);
  }));
}

/**
 * Show the prompt describing why we would like sudo permissions.
 *
 * @param explanations A list of reasons why we want sudo permissions.
 * @returns A promise that is resolved when the window closes. It is true if
 *   the user does not want to allow sudo, and never wants to see the prompt
 *   again.
 */
export async function openSudoPrompt(explanations: Record<string, string[]>): Promise<boolean> {
  const window = openDialog('SudoPrompt', { parent: getActiveAgentWindow() ?? undefined });

  /**
   * The result of the dialog; this is true if the user asked to never be
   * prompted again (and therefore we should not attempt to run sudo).
   */
  let result = false;

  window.webContents.on('ipc-message', (event, channel, ...args) => {
    if (channel === 'dialog/load') {
      window.webContents.send('dialog/populate', explanations);
    } else if (channel === 'sudo-prompt/closed') {
      result = args[0] ?? false;
    }
  });
  await (new Promise<void>((resolve) => {
    window.on('closed', resolve);
  }));

  return result;
}

export async function showMessageBox(options: Electron.MessageBoxOptions, couldBeModal = false) {
  const mainWindow = couldBeModal ? getActiveAgentWindow() : null;

  return await (mainWindow ? Electron.dialog.showMessageBox(mainWindow, options) : Electron.dialog.showMessageBox(options));
}

/**
 * Send a message to all windows in the renderer process.
 * @param channel The channel to send on.
 * @param  args Any arguments to pass.
 */
export function send(channel: string, ...args: any[]) {
  for (const windowId of Object.values(windowMapping)) {
    const window = BrowserWindow.fromId(windowId);

    if (window && !window.isDestroyed()) {
      window.webContents.send(channel, ...args);
    }
  }
}

/**
 * Center the dialog window in the middle of parent window - used on Windows / MacOs
 * @param window parent window
 * @param dialog dialog window
 * @param offsetX
 * @param offsetY
 */
export function centerDialog(window: BrowserWindow, dialog: BrowserWindow, offsetX = 0, offsetY = 0) {
  const windowBounds = window.getBounds();
  const dialogBounds = dialog.getBounds();

  const x = Math.floor(windowBounds.x + ((windowBounds.width - dialogBounds.width) / 2) + offsetX);
  const y = Math.floor(windowBounds.y + offsetY);

  dialog.setPosition(x, y);
}
