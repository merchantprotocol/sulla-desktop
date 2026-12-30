// SPDX-License-Identifier: GPL-2.0-or-later
// Sulla Desktop · https://sulladesktop.com
// Portions Copyright SUSE LLC and the Rancher Desktop contributors, licensed under
// the Apache License 2.0 (LICENSES/Apache-2.0.txt).
// Modifications Copyright (c) 2025-2026 Praxeic Inc, licensed under the
// GPL-2.0-or-later (LICENSE).
// "Sulla" is a trademark. See TRADEMARK.md.

import Electron, { BrowserWindow, Menu, MenuItem, MenuItemConstructorOptions, ipcMain, shell } from 'electron';

import { ConversationHistoryModel } from '@pkg/agent/database/models/ConversationHistoryModel';
import type { ConversationHistoryRecord } from '@pkg/agent/database/models/ConversationHistoryModel';
import { PublicLinks } from '@pkg/config/publicLinks';
import mainEvents from '@pkg/main/mainEvents';
import { requestApplicationRestart } from '@pkg/main/restartCoordinator';
import { updateManager } from '@pkg/main/update/UpdateManager';
import Logging from '@pkg/utils/logging';
import { openDocker, openPreferences, openUrlInApp } from '@pkg/window';
import { ensureAgentWindow, getActiveAgentWindow, getAgentWindows, isAgentWebContents, newAgentWindow } from '@pkg/window/agentWindows';
import { agentWindowFromSender } from '@pkg/window/agentWindowTrust';
import { openProcessManager } from '@pkg/window/processManager';
import { initSupportCenterIpc, openSupportCenter } from '@pkg/window/supportCenter';
import { loopbackOrigin } from '@pkg/utils/instance';
import { BuildIdentityDisplay } from '@pkg/utils/buildIdentity';

const console = Logging.mainmenu;

/**
 * Current routine-surface context, pushed from the renderer via
 * `app-state:set-routine-context` whenever the user navigates to or
 * away from a routine/template. Drives enable/disable on the File →
 * Routines submenu items.
 */
type RoutineContext =
  | { mode: 'routine';  id: string;   name: string }
  | { mode: 'template'; slug: string; name: string }
  | null;

/** Routine context per agent window, keyed by BrowserWindow id. */
const routineContextByWindow = new Map<number, RoutineContext>();

/** The routine context of the focused (or last-focused) agent window. */
function focusedRoutineContext(): RoutineContext {
  const win = getActiveAgentWindow();

  return win ? (routineContextByWindow.get(win.id) ?? null) : null;
}

/** Set by the app-state IPC listener (registered below). */
function setRoutineContext(win: BrowserWindow, ctx: RoutineContext): void {
  if (!routineContextByWindow.has(win.id)) {
    win.once('closed', () => {
      routineContextByWindow.delete(win.id);
      refreshApplicationMenu();
    });
  }
  routineContextByWindow.set(win.id, ctx);
  rebuildMenu();
}

// Listen for context updates from the renderer. Renderers send this
// fire-and-forget whenever the visible surface changes (navigate into
// the editor, open a template, return to the routines home, etc.).
ipcMain.on('app-state:set-routine-context', (event, ctx: RoutineContext) => {
  if (!isAgentWebContents(event.sender)) {
    return;
  }
  const win = agentWindowFromSender(event.sender);

  if (!win) {
    return;
  }
  setRoutineContext(win, ctx && typeof ctx === 'object' ? ctx : null);
});

/** Broadcast vault state changes to renderer windows. */
export function setUserLoggedIn(unlocked: boolean): void {
  // Broadcast to ALL renderer windows so every login/lock screen reacts
  const channel = unlocked ? 'vault:logged-in' : 'vault:logged-out';

  for (const win of BrowserWindow.getAllWindows()) {
    if (!win.isDestroyed()) {
      sendWhenReady(win, channel, {});
    }
  }
}

export default function buildApplicationMenu(): void {
  initSupportCenterIpc();
  const menuItems: MenuItem[] = getApplicationMenu();
  const menu = Menu.buildFromTemplate(menuItems);

  Menu.setApplicationMenu(menu);

  // Focus decides which window the File menu acts on (routine context, targets),
  // so re-derive the menu whenever a different window takes focus.
  Electron.app.on('browser-window-focus', () => refreshApplicationMenu());

  // Set up event listeners for dynamic menu updates
  // Rebuild history menu when history changes
  mainEvents.on('conversation-history:changed' as any, () => {
    rebuildMenu();
  });

  // Refresh extensions list for the menu.
  // Listen to the same event the tray uses — 'settings-update' fires reliably
  // whenever extensions change, whereas 'extensions/changed' may not fire.
  refreshExtensions();
  mainEvents.on('extensions/changed' as any, () => refreshExtensions());
  mainEvents.on('settings-update' as any, () => refreshExtensions());
}

/** Rebuild the menu structure without re-querying history (cheap, used on focus changes). */
function refreshApplicationMenu(): void {
  Menu.setApplicationMenu(Menu.buildFromTemplate(getApplicationMenu()));
}

function rebuildMenu(): void {
  // Rebuild immediately with whatever we have cached
  const menuItems: MenuItem[] = getApplicationMenu();
  const menu = Menu.buildFromTemplate(menuItems);

  Menu.setApplicationMenu(menu);

  // Then refresh history cache and rebuild again if it changed
  refreshHistoryCache().then(() => {
    const updated: MenuItem[] = getApplicationMenu();
    const updatedMenu = Menu.buildFromTemplate(updated);

    Menu.setApplicationMenu(updatedMenu);
  }).catch(() => {
    // DB not ready — menu already built with stale/empty cache, that's fine
  });
}

function getApplicationMenu(): MenuItem[] {
  switch (process.platform) {
  case 'darwin':
    return getMacApplicationMenu();
  case 'linux':
    return getWindowsApplicationMenu();
  default:
    throw new Error(`Unsupported platform: ${ process.platform }`);
  }
}

function restartApplication(): void {
  requestApplicationRestart();
}

/**
 * Navigate the main Agent window to a given route path.
 * Opens the main window first if it isn't already visible.
 */
function navigateAgent(routePath: string): void {
  sendWhenReady(ensureAgentWindow(), 'route', { path: routePath });
}

/**
 * Send a message to a window, waiting for load if necessary.
 */
function sendWhenReady(window: Electron.BrowserWindow, channel: string, data: unknown): void {
  if (!window.webContents.isLoading()) {
    window.webContents.send(channel, data);
  } else {
    window.webContents.once('did-finish-load', () => {
      window.webContents.send(channel, data);
    });
  }
}

/**
 * Send a command to the Agent window renderer (e.g. to create tabs).
 */
export function sendAgentCommand(command: string, payload?: Record<string, unknown>): void {
  sendWhenReady(ensureAgentWindow(), 'agent-command', { command, ...payload });
}

// ── Dynamic extension data for menu ──

interface ExtensionData {
  version:    string;
  metadata:   any;
  labels:     Record<string, string>;
  extraUrls?: { label: string; url: string }[];
}

let installedExtensions: Record<string, ExtensionData> = {};

let refreshTimer: ReturnType<typeof setTimeout> | null = null;

async function refreshExtensions(): Promise<void> {
  try {
    const credentials = await mainEvents.invoke('api-get-credentials');

    if (!credentials) {
      // API server not ready yet — retry in a few seconds
      scheduleRetry();

      return;
    }

    const authHeader = `Basic ${ Buffer.from(`${ credentials.user }:${ credentials.password }`).toString('base64') }`;
    const response = await fetch(`${ loopbackOrigin('http', 6107) }/v1/extensions`, {
      headers: { Authorization: authHeader },
    });

    if (!response.ok) {
      scheduleRetry();

      return;
    }

    installedExtensions = await response.json();
    rebuildMenu();

    // Success — cancel any pending retry
    if (refreshTimer) {
      clearTimeout(refreshTimer);
      refreshTimer = null;
    }
  } catch {
    // Extensions API may not be available yet — retry
    scheduleRetry();
  }
}

function scheduleRetry(): void {
  if (refreshTimer) return; // already scheduled
  refreshTimer = setTimeout(() => {
    refreshTimer = null;
    refreshExtensions();
  }, 5_000);
}

function getExtensionsSubmenu(): MenuItemConstructorOptions[] {
  const entries = Object.entries(installedExtensions);

  if (entries.length === 0) {
    return [{ label: 'No extensions installed', enabled: false }];
  }

  return entries.map(([id, ext]) => {
    const title = ext.labels?.['org.opencontainers.image.title'] || id;
    const urls = ext.extraUrls ?? [];

    if (urls.length === 0) {
      return { label: title, enabled: false };
    }

    return {
      label:   title,
      submenu: urls.map(link => ({
        label: link.label,
        click: () => {
          openUrlInApp(link.url);
        },
      })),
    };
  });
}

// ── Menu builders ──

function getFileMenu(): MenuItem {
  return new MenuItem({
    label:   '&File',
    submenu: [
      {
        label:       'New Agent Tab',
        accelerator: 'CmdOrCtrl+N',
        click:       () => sendAgentCommand('new-chat-tab'),
      },
      {
        label:       'New Agent Window',
        accelerator: 'CmdOrCtrl+Shift+N',
        click:       () => {
          newAgentWindow();
        },
      },
      {
        label:       'New Browser Tab',
        accelerator: 'CmdOrCtrl+T',
        click:       () => sendAgentCommand('new-browser-tab'),
      },
      { type: 'separator' },
      {
        label:       'Open Integrations',
        accelerator: 'CmdOrCtrl+2',
        click:       () => sendAgentCommand('open-tab', { mode: 'integrations' }),
      },
      {
        label:       'Open Password Manager',
        accelerator: 'CmdOrCtrl+3',
        click:       () => sendAgentCommand('open-tab', { mode: 'vault' }),
      },
      {
        label:       'Open Abilities',
        accelerator: 'CmdOrCtrl+4',
        click:       () => sendAgentCommand('open-tab', { mode: 'marketplace' }),
      },
      {
        label:   'Workflow File',
        submenu: [
          {
            label:       'Import Workflow…',
            accelerator: 'CmdOrCtrl+Shift+I',
            click:       () => sendAgentCommand('routines:import'),
          },
          {
            label:       'Export Current Workflow…',
            accelerator: 'CmdOrCtrl+Shift+E',
            enabled:     focusedRoutineContext()?.mode === 'routine',
            click:       () => {
              const ctx = focusedRoutineContext();

              if (ctx?.mode === 'routine') {
                sendAgentCommand('routines:export', { id: ctx.id });
              }
            },
          },
        ],
      },
      { type: 'separator' },
      {
        id:      'extensions-list',
        label:   'Installed Extensions',
        submenu: getExtensionsSubmenu(),
      },
      { type: 'separator' },
      { role: 'close', label: 'Close Window' },
    ],
  });
}

function getEditMenu(isMac: boolean): MenuItem {
  return new MenuItem({
    label:   '&Edit',
    submenu: [
      { role: 'undo', label: '&Undo' },
      { role: 'redo', label: '&Redo' },
      { type: 'separator' },
      { role: 'cut', label: 'Cu&t' },
      { role: 'copy', label: '&Copy' },
      { role: 'paste', label: '&Paste' },
      { role: 'delete', label: 'De&lete' },
      ...(!isMac ? [{ type: 'separator' } as MenuItemConstructorOptions] : []),
      { role: 'selectAll', label: 'Select &All' },
      { type: 'separator' },
      // Keep the shortcut visible without registering it on the whole window:
      // browser tabs must receive ⌘P, while ChatPage handles it in chat.
      { label: 'Find Chat…', accelerator: 'CmdOrCtrl+P', registerAccelerator: false, click: () => sendAgentCommand('find-chat') },
    ],
  });
}

function getInspectMenu(): MenuItem {
  // The renderer already handles Cmd+U and Cmd+`; on Windows and Linux the
  // menu only shows those shortcuts so a key press doesn't open two tabs.
  return new MenuItem({
    label:   '&Inspect',
    submenu: [
      {
        label: 'Live Agents',
        click: () => sendAgentCommand('open-tab', { mode: 'marketplace', studioSection: 'live' }),
      },
      {
        label:               'Token Usage',
        accelerator:         'CmdOrCtrl+U',
        registerAccelerator: false,
        click:               () => sendAgentCommand('open-tab', { mode: 'marketplace', studioSection: 'usage' }),
      },
      { type: 'separator' },
      {
        label: 'Process Manager…',
        click: openProcessManager,
      },
      {
        label: 'Docker',
        click: () => openDocker(),
      },
      {
        label:               'Terminal',
        accelerator:         'CmdOrCtrl+`',
        registerAccelerator: false,
        click:               () => sendAgentCommand('open-tab', { mode: 'terminal' }),
      },
      { type: 'separator' },
      {
        label: 'Troubleshooting',
        click: () => openPreferences('troubleshooting'),
      },
      ...(!Electron.app.isPackaged
        ? [
          { type: 'separator' } as MenuItemConstructorOptions,
          { role: 'toggleDevTools', label: 'Toggle &Developer Tools' } as MenuItemConstructorOptions,
        ]
        : []),
    ],
  });
}

/** Real channel + running version; was a hard-coded "LTS · v1.7.5". */
function updateChannelLabel(): string {
  let channel = 'LTS';
  try {
    channel = updateManager.getState().channel === 'nightly' ? 'Nightly' : 'LTS';
  } catch {
    // The update manager may not be initialised yet; LTS is its default.
  }

  return `Update channel: ${ channel } · v${ Electron.app.getVersion() } · ${ new BuildIdentityDisplay().shortSha }`;
}

async function starSullaOnGitHubFromMenu(): Promise<void> {
  try {
    const [{ GitHubStarRepoService }, { createGitHubServiceOctokit }] = await Promise.all([
      import('@pkg/agent/tools/github/GitHubStarRepoService'),
      import('@pkg/agent/tools/github/octokit'),
    ]);
    await new GitHubStarRepoService({
      createOctokit: () => createGitHubServiceOctokit('support-menu'),
    }).starDefault();
  } catch (err) {
    console.warn('[MainMenu] Star Sulla on GitHub failed:', err);
  }
}

function getSupportMenu(): MenuItem {
  return new MenuItem({
    label: '&Support',
    submenu: [
      { label: 'Support Center…', accelerator: 'Alt+CmdOrCtrl+H', click: () => openSupportCenter('home') },
      { type: 'separator' },
      { label: 'Logs', accelerator: 'Alt+CmdOrCtrl+L', click: () => openSupportCenter('logs') },
      { label: 'Send Feedback…', click: () => openSupportCenter('feedback') },
      { label: 'Share a Testimonial…', click: () => openSupportCenter('testimonial') },
      { label: 'Refer a Friend…', click: () => openSupportCenter('referral') },
      { label: 'Star Sulla on GitHub', click: () => { void starSullaOnGitHubFromMenu(); } },
      { type: 'separator' },
      { label: 'Open a Ticket…', click: () => openSupportCenter('tickets') },
      { label: 'My Tickets', click: () => openSupportCenter('tickets') },
      { type: 'separator' },
      { label: 'Request Remote Support…', click: () => openSupportCenter('remote') },
      { type: 'separator' },
      { label: 'Privacy and Metrics…', click: () => openSupportCenter('privacy') },
      { label: updateChannelLabel(), enabled: false },
    ],
  });
}

function getHelpMenu(isMac: boolean): MenuItem {
  const helpMenuItems: MenuItemConstructorOptions[] = [
    ...(!isMac
      ? [
        {
          role:  'about',
          label: `&About ${ Electron.app.name }`,
          click() {
            Electron.app.showAboutPanel();
          },
        } as MenuItemConstructorOptions,
        { type: 'separator' } as MenuItemConstructorOptions,
      ]
      : []),
    {
      label: '&Documentation',
      click() {
        openUrlInApp(PublicLinks.documentation);
      },
    },
    {
      label: '&Release Notes',
      click() {
        openUrlInApp(PublicLinks.releaseNotes);
      },
    },
    { type: 'separator' },
    {
      label: 'Report an &Issue…',
      click() {
        openUrlInApp(PublicLinks.support);
      },
    },
    { type: 'separator' },
    {
      label: 'P&roject Page',
      click() {
        openUrlInApp(PublicLinks.website);
      },
    },
  ];

  return new MenuItem({
    role:    'help',
    label:   '&Help',
    submenu: helpMenuItems,
  });
}

// ── History menu ──

/** Cached history entries for the menu — refreshed on each build. */
let cachedHistoryEntries: ConversationHistoryRecord[] = [];

/**
 * Refresh cached history entries from the database.
 * Called before building the menu.
 */
async function refreshHistoryCache(): Promise<void> {
  try {
    cachedHistoryEntries = await ConversationHistoryModel.getRecent(100);
  } catch {
    cachedHistoryEntries = [];
  }
}

/**
 * Build a history entry menu item label with a type icon prefix.
 */
function historyEntryLabel(entry: ConversationHistoryRecord): string {
  const icon = entry.type === 'chat' ? '\uD83D\uDCAC' : '\uD83C\uDF10'; // chat bubble or globe
  const title = entry.title || entry.url || 'Untitled';
  const maxLen = 50;
  const truncated = title.length > maxLen ? title.slice(0, maxLen) + '...' : title;

  return `${ icon } ${ truncated }`;
}

/**
 * Build a click handler for a history entry that navigates/reopens in the renderer.
 */
function historyEntryClick(entry: ConversationHistoryRecord): () => void {
  return () => {
    sendWhenReady(ensureAgentWindow(), 'conversation-history:navigate', {
      id:        entry.id,
      type:      entry.type,
      url:       entry.url,
      title:     entry.title,
      tab_id:    entry.tab_id,
      thread_id: entry.thread_id,
    });
  };
}

/**
 * Filter history entries by date range.
 */
function filterByDate(entries: ConversationHistoryRecord[], startOfDay: Date, endOfDay: Date): ConversationHistoryRecord[] {
  return entries.filter((e) => {
    const d = new Date(e.last_active_at || e.created_at);

    return d >= startOfDay && d < endOfDay;
  });
}

function getHistoryMenu(): MenuItem {
  const now = new Date();
  const todayStart = new Date(now.getFullYear(), now.getMonth(), now.getDate());
  const todayEnd = new Date(todayStart.getTime() + 86_400_000);
  const yesterdayStart = new Date(todayStart.getTime() - 86_400_000);
  const weekAgoStart = new Date(todayStart.getTime() - 7 * 86_400_000);

  const todayEntries = filterByDate(cachedHistoryEntries, todayStart, todayEnd);
  const yesterdayEntries = filterByDate(cachedHistoryEntries, yesterdayStart, todayStart);
  const last7DaysEntries = filterByDate(cachedHistoryEntries, weekAgoStart, yesterdayStart);

  const submenu: MenuItemConstructorOptions[] = [
    {
      label:       'Show All History',
      accelerator: 'CmdOrCtrl+Y',
      click:       () => sendWhenReady(ensureAgentWindow(), 'conversation-history:show-all', undefined),
    },
    { type: 'separator' },
    {
      label:       'Reopen Last Closed Tab',
      accelerator: 'CmdOrCtrl+Shift+T',
      click:       () => {
        const existing = getActiveAgentWindow();

        if (existing) {
          sendWhenReady(existing, 'conversation-history:restore-last-closed', undefined);
        }
      },
    },
    { type: 'separator' },
  ];

  // Today section
  if (todayEntries.length > 0) {
    submenu.push({ label: 'Today', enabled: false });
    for (const entry of todayEntries.slice(0, 10)) {
      submenu.push({
        label:   historyEntryLabel(entry),
        click:   historyEntryClick(entry),
      });
    }
    submenu.push({ type: 'separator' });
  }

  // Yesterday section
  if (yesterdayEntries.length > 0) {
    submenu.push({ label: 'Yesterday', enabled: false });
    for (const entry of yesterdayEntries.slice(0, 10)) {
      submenu.push({
        label:   historyEntryLabel(entry),
        click:   historyEntryClick(entry),
      });
    }
    submenu.push({ type: 'separator' });
  }

  // Last 7 days submenu
  if (last7DaysEntries.length > 0) {
    submenu.push({
      label:   'Last 7 Days',
      submenu: last7DaysEntries.slice(0, 20).map(entry => ({
        label:   historyEntryLabel(entry),
        click:   historyEntryClick(entry),
      })),
    });
    submenu.push({ type: 'separator' });
  }

  // Clear History submenu
  submenu.push({
    label:   'Clear History...',
    submenu: [
      {
        label:   'Clear Last Hour',
        click:   () => {
          const cutoff = new Date(Date.now() - 3_600_000).toISOString();
          for (const existing of getAgentWindows()) sendWhenReady(existing, 'conversation-history:cleared', cutoff);
          // Also trigger main-process clear
          import('./conversationHistoryIpc').catch(() => {});
          mainEvents.emit('conversation-history:clear-request' as any, cutoff);
        },
      },
      {
        label:   'Clear Today',
        click:   () => {
          const cutoff = new Date(new Date().setHours(0, 0, 0, 0)).toISOString();
          for (const existing of getAgentWindows()) sendWhenReady(existing, 'conversation-history:cleared', cutoff);
          mainEvents.emit('conversation-history:clear-request' as any, cutoff);
        },
      },
      {
        label:   'Clear All History',
        click:   () => {
          for (const existing of getAgentWindows()) sendWhenReady(existing, 'conversation-history:cleared', undefined);
          mainEvents.emit('conversation-history:clear-request' as any, undefined);
        },
      },
    ],
  });

  return new MenuItem({
    label: '&History',
    submenu,
  });
}

// ── Platform-specific menus ──

function getMacApplicationMenu(): MenuItem[] {
  return [
    new MenuItem({
      label:   Electron.app.name,
      submenu: [
        { role: 'about' },
        { type: 'separator' },
        {
          label: 'Check for Updates…',
          async click() {
            await updateManager.checkForUpdates('manual');
          },
        },
        { type: 'separator' },
        {
          label:       'Preferences…',
          accelerator: 'CmdOrCtrl+,',
          click:       () => openPreferences(),
        },
        { type: 'separator' },
        { role: 'services' },
        { type: 'separator' },
        { role: 'hide' },
        { role: 'hideOthers' },
        { role: 'unhide' },
        { type: 'separator' },
        {
          label:       'Restart Sulla Desktop',
          accelerator: 'CmdOrCtrl+Shift+R',
          click:       restartApplication,
        },
        { role: 'quit' },
      ],
    }),
    getFileMenu(),
    getEditMenu(true),
    getHistoryMenu(),
    getInspectMenu(),
    getSupportMenu(),
    new MenuItem({
      label:   '&Window',
      submenu: [
        { role: 'minimize' },
        { role: 'zoom' },
        { role: 'togglefullscreen', label: 'Toggle Full &Screen' },
        { type: 'separator' },
        {
          label:       '&Actual Size',
          accelerator: 'CmdOrCtrl+0',
          click(_item, focusedWindow) {
            adjustZoomLevel(focusedWindow, 0);
          },
        },
        {
          label:       'Zoom &In',
          accelerator: 'CmdOrCtrl+Plus',
          click(_item, focusedWindow) {
            adjustZoomLevel(focusedWindow, 0.5);
          },
        },
        {
          label:       'Zoom &Out',
          accelerator: 'CmdOrCtrl+-',
          click(_item, focusedWindow) {
            adjustZoomLevel(focusedWindow, -0.5);
          },
        },
        { type: 'separator' },
        { role: 'front' },
        { type: 'separator' },
        // NOT role: 'reload' — the built-in roles always reload the focused
        // BrowserWindow's own renderer. When the user is looking at a browser
        // tab (a WebContentsView overlaying the main window), Cmd+R must
        // reload THAT page, not blow away the whole app renderer under it.
        {
          label:       '&Reload',
          accelerator: 'CmdOrCtrl+R',
          click:       (_item, focusedWindow) => reloadFocusedSurface(focusedWindow, false),
        },
        {
          label:       '&Force Reload',
          accelerator: 'Shift+CmdOrCtrl+R',
          click:       (_item, focusedWindow) => reloadFocusedSurface(focusedWindow, true),
        },
      ],
    }),
    new MenuItem({
      label:   'Profile',
      submenu: [
        {
          label:   'My Account',
          click:   () => openPreferences('account'),
        },
      ],
    }),
    getHelpMenu(true),
  ];
}

function getWindowsApplicationMenu(): MenuItem[] {
  return [
    new MenuItem({
      label:   '&File',
      submenu: [
        {
          label:       'New &Agent Tab',
          accelerator: 'CmdOrCtrl+N',
          click:       () => sendAgentCommand('new-chat-tab'),
        },
        {
          label:       'New Agent &Window',
          accelerator: 'CmdOrCtrl+Shift+N',
          click:       () => {
            newAgentWindow();
          },
        },
        {
          label:       'New &Browser Tab',
          accelerator: 'CmdOrCtrl+T',
          click:       () => sendAgentCommand('new-browser-tab'),
        },
        { type: 'separator' },
        {
          label: 'Open Integrations',
          click: () => sendAgentCommand('open-tab', { mode: 'integrations' }),
        },
        {
          label: 'Open Password Manager',
          click: () => sendAgentCommand('open-tab', { mode: 'vault' }),
        },
        {
          label: 'Open Abilities',
          click: () => sendAgentCommand('open-tab', { mode: 'marketplace' }),
        },
        { type: 'separator' },
        {
          id:      'extensions-list',
          label:   'Installed Extensions',
          submenu: getExtensionsSubmenu(),
        },
        { type: 'separator' },
        {
          label:       '&Preferences…',
          accelerator: 'CmdOrCtrl+,',
          click:       () => openPreferences(),
        },
        { type: 'separator' },
        {
          label:       '&Restart',
          accelerator: 'CmdOrCtrl+Shift+R',
          click:       restartApplication,
        },
        {
          role:  'quit',
          label: 'E&xit',
        },
      ],
    }),
    getEditMenu(false),
    getHistoryMenu(),
    getInspectMenu(),
    getSupportMenu(),
    getHelpMenu(false),
  ];
}

/**
 * Cmd+R / Cmd+Shift+R target for the View menu. If a browser tab's
 * WebContentsView currently has focus (the user is looking at a web page),
 * reload that page. Otherwise reload the internal tab (chat, settings, …)
 * shown in the focused window: each runs in its own WebContentsView, so
 * reloading the window renderer would only refresh the shell under it.
 * Only when no internal tab is shown, reload the focused window's renderer,
 * the behavior of the built-in 'reload'/'forceReload' roles.
 */
async function reloadFocusedSurface(focusedWindow: Electron.BaseWindow | undefined, force: boolean): Promise<void> {
  try {
    const { BrowserTabViewManager } = await import('@pkg/window/browserTabViewManager');
    const mgr = BrowserTabViewManager.getInstance();
    const focusedTabId = mgr.getFocusedTab();
    const tabWc = focusedTabId ? mgr.getWebContents(focusedTabId) : null;

    if (tabWc && !tabWc.isDestroyed()) {
      if (force) {
        tabWc.reloadIgnoringCache();
      } else {
        tabWc.reload();
      }

      return;
    }
  } catch (err) {
    console.error('[MainMenu] scoped reload failed, falling back to window reload:', err);
  }

  const win = (focusedWindow instanceof Electron.BrowserWindow) ? focusedWindow : BrowserWindow.getFocusedWindow();

  if (win && !win.isDestroyed()) {
    try {
      const { InternalTabViewManager } = await import('@pkg/window/internalTabViewManager');

      if (InternalTabViewManager.getInstance().reloadVisibleTab(win, force)) {
        return;
      }
    } catch (err) {
      console.error('[MainMenu] internal tab reload failed, falling back to window reload:', err);
    }
  }

  if (win && !win.webContents.isDestroyed()) {
    if (force) {
      win.webContents.reloadIgnoringCache();
    } else {
      win.webContents.reload();
    }
  }
}

/**
 * Adjusts the zoom level for the focused window by the desired increment.
 */
function adjustZoomLevel(focusedWindow: Electron.BaseWindow | undefined, zoomLevelAdjustment: number) {
  if (!focusedWindow || !(focusedWindow instanceof Electron.BrowserWindow)) {
    return;
  }

  const { webContents } = focusedWindow;
  const currentZoomLevel = webContents.getZoomLevel();
  const desiredZoomLevel = zoomLevelAdjustment === 0 ? zoomLevelAdjustment : currentZoomLevel + zoomLevelAdjustment;

  webContents.setZoomLevel(desiredZoomLevel);
}
