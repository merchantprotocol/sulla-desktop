// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => {
  interface FakeWebContents {
    isLoading: () => boolean;
    send: ReturnType<typeof vi.fn>;
    once: ReturnType<typeof vi.fn>;
  }
  interface FakeWindow {
    id: number;
    isDestroyed: () => boolean;
    webContents: FakeWebContents;
  }

  const makeWindow = (id: number): FakeWindow => ({
    id,
    isDestroyed: () => false,
    webContents: { isLoading: () => false, send: vi.fn(), once: vi.fn() },
  });

  return {
    makeWindow,
    windows:     [] as FakeWindow[],
    focused:     null as FakeWindow | null,
    lastFocused: null as FakeWindow | null,
    templates:   [] as any[],
    focusedBrowserTab: null as { reload: ReturnType<typeof vi.fn>; reloadIgnoringCache: ReturnType<typeof vi.fn>; isDestroyed: () => boolean } | null,
    reloadVisibleTab:  vi.fn((_owner: unknown, _force: boolean) => false),
  };
});

vi.mock('electron', () => {
  const app = {
    on:             vi.fn(),
    isPackaged:     false,
    name:           'Sulla',
    getVersion:     () => '0.0.0-test',
    showAboutPanel: vi.fn(),
  };
  const Menu = {
    buildFromTemplate: (template: unknown) => {
      state.templates.push(template);

      return template;
    },
    setApplicationMenu: vi.fn(),
  };
  class MenuItem {
    label?: string;
    submenu?: unknown;

    constructor(options: Record<string, unknown>) {
      Object.assign(this, options);
    }
  }
  class BrowserWindow {
    static fromWebContents = vi.fn();
    static getFocusedWindow = vi.fn(() => null);
    static getAllWindows = vi.fn(() => []);
  }
  class WebContentsView {
    webContents = {
      listeners: {} as Record<string, (...args: any[]) => void>,
      loadURL: vi.fn().mockResolvedValue(undefined),
      on: vi.fn((event: string, listener: (...args: any[]) => void) => { (this as any).webContents.listeners[event] = listener; }),
      isDestroyed: () => false,
      isFocused: vi.fn(() => false),
      reload: vi.fn(),
      reloadIgnoringCache: vi.fn(),
      close: vi.fn(),
    };
    setBounds = vi.fn();
    setVisible = vi.fn();
    setBackgroundColor = vi.fn();
  }
  const ipcMain = { on: vi.fn(), handle: vi.fn() };
  const shell = { openExternal: vi.fn() };

  return { default: { app, Menu, MenuItem, BrowserWindow, WebContentsView, ipcMain, shell }, app, Menu, MenuItem, BrowserWindow, WebContentsView, ipcMain, shell };
});

vi.mock('@pkg/agent/database/models/ConversationHistoryModel', () => ({ ConversationHistoryModel: {} }));
vi.mock('@pkg/main/mainEvents', () => ({
  default: { on: vi.fn(), emit: vi.fn(), invoke: vi.fn(async() => undefined) },
}));
vi.mock('@pkg/main/restartCoordinator', () => ({ requestApplicationRestart: vi.fn() }));
vi.mock('@pkg/main/update/UpdateManager', () => ({
  updateManager: { getState: () => ({ channel: 'lts' }), checkForUpdates: vi.fn() },
}));
vi.mock('@pkg/utils/logging', () => {
  const log = { log: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };

  return { default: { mainmenu: log, background: log } };
});
vi.mock('@pkg/utils/instance', () => ({ loopbackOrigin: () => 'http://127.0.0.1:0' }));
vi.mock('@pkg/window', () => ({
  openDocker:      vi.fn(),
  openPreferences: vi.fn(),
  openUrlInApp:    vi.fn(),
}));
vi.mock('@pkg/window/processManager', () => ({ openProcessManager: vi.fn() }));
vi.mock('@pkg/window/supportCenter', () => ({
  initSupportCenterIpc: vi.fn(),
  openSupportCenter:    vi.fn(),
}));
// Focus rule under test: the focused agent window, else the last-focused one.
// The real registry (window/agentWindows.ts) owns how focus is tracked.
vi.mock('@pkg/window/agentWindows', () => ({
  getActiveAgentWindow: () => state.focused ?? state.lastFocused,
  ensureAgentWindow:    () => state.focused ?? state.lastFocused ?? state.windows[0],
  getAgentWindows:      () => state.windows,
  isAgentWebContents:   (wc: unknown) => state.windows.some(w => w.webContents === wc),
  newAgentWindow:       vi.fn(),
}));

// External edges of the Cmd+R routing: the browser-tab registry and the internal-tab registry.
vi.mock('@pkg/window/browserTabViewManager', () => ({
  BrowserTabViewManager: {
    getInstance: () => ({
      getFocusedTab:  () => (state.focusedBrowserTab ? 'browser-1' : null),
      getWebContents: () => state.focusedBrowserTab,
    }),
  },
}));
vi.mock('@pkg/window/internalTabViewManager', () => ({
  InternalTabViewManager: { getInstance: () => ({ reloadVisibleTab: state.reloadVisibleTab }) },
}));

import { BrowserWindow } from 'electron';

import buildApplicationMenu, { sendAgentCommand } from './mainmenu';

describe('sendAgentCommand window targeting', () => {
  beforeEach(() => {
    state.windows.length = 0;
    state.focused = null;
    state.lastFocused = null;
  });

  it('sends the command to the focused agent window when two agent windows exist', () => {
    // risk: a command sent to the wrong window opens tabs in a window the user isn't looking at.
    const first = state.makeWindow(1);
    const second = state.makeWindow(2);

    state.windows.push(first, second);
    state.focused = second;
    state.lastFocused = first;

    sendAgentCommand('new-chat-tab');

    expect(second.webContents.send).toHaveBeenCalledWith('agent-command', { command: 'new-chat-tab' });
    expect(first.webContents.send).not.toHaveBeenCalled();
  });

  it('sends the command to the last-focused agent window when none is focused', () => {
    // risk: with no focus (app in background) the command must still land on the window the user used last.
    const first = state.makeWindow(1);
    const second = state.makeWindow(2);

    state.windows.push(first, second);
    state.focused = null;
    state.lastFocused = first;

    sendAgentCommand('open-tab', { mode: 'integrations' });

    expect(first.webContents.send).toHaveBeenCalledWith('agent-command', { command: 'open-tab', mode: 'integrations' });
    expect(second.webContents.send).not.toHaveBeenCalled();
  });
});

describe('File menu agent entries', () => {
  const labelsOf = (items: any[]): string[] => {
    const fileMenu = items.find(item => item.label === '&File');

    return (fileMenu?.submenu ?? []).map((entry: any) => String(entry.label ?? '').replace(/&/g, ''));
  };

  const buildMenuTemplate = (platform: NodeJS.Platform): any[] => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');

    Object.defineProperty(process, 'platform', { value: platform });
    state.templates.length = 0;
    try {
      buildApplicationMenu();
    } finally {
      if (original) Object.defineProperty(process, 'platform', original);
    }

    return state.templates[0];
  };

  it.each(['darwin', 'linux'] as const)('offers New Agent Tab and New Agent Window, and no Open Sulla Agent (%s)', (platform) => {
    // risk: the user's explicit requirement — multi-window needs a New Agent Window entry, and the old single-agent entry must go.
    const labels = labelsOf(buildMenuTemplate(platform));

    expect(labels).toContain('New Agent Tab');
    expect(labels).toContain('New Agent Window');
    expect(labels).not.toContain('Open Sulla Agent');
  });
});

describe('Cmd+R / Cmd+Shift+R target', () => {
  const shellWindow = () => {
    const win = Object.assign(Object.create(BrowserWindow.prototype), {
      id:          7,
      isDestroyed: () => false,
      webContents: { isDestroyed: () => false, reload: vi.fn(), reloadIgnoringCache: vi.fn() },
    });

    return win;
  };

  const reloadItem = (accelerator: string): any => {
    const original = Object.getOwnPropertyDescriptor(process, 'platform');

    Object.defineProperty(process, 'platform', { value: 'darwin' });
    state.templates.length = 0;
    try {
      buildApplicationMenu();
    } finally {
      if (original) Object.defineProperty(process, 'platform', original);
    }

    for (const menu of state.templates[0]) {
      const hit = (menu.submenu ?? []).find((entry: any) => entry.accelerator === accelerator);

      if (hit) return hit;
    }
    throw new Error(`no menu item for ${ accelerator }`);
  };

  beforeEach(() => {
    state.focusedBrowserTab = null;
    state.reloadVisibleTab.mockReset();
    state.reloadVisibleTab.mockReturnValue(false);
  });

  it('reloads the visible chat tab, not the window shell under it', async() => {
    // risk: the reported bug — Cmd+R on a chat tab refreshed only the shell, so the chat never reloaded.
    const win = shellWindow();

    state.reloadVisibleTab.mockReturnValue(true);
    await reloadItem('CmdOrCtrl+R').click(null, win);

    expect(state.reloadVisibleTab).toHaveBeenCalledWith(win, false);
    expect(win.webContents.reload).not.toHaveBeenCalled();
    expect(win.webContents.reloadIgnoringCache).not.toHaveBeenCalled();
  });

  it('force-reloads the visible chat tab on Cmd+Shift+R', async() => {
    // risk: force reload must bypass the cache in the tab the user sees.
    const win = shellWindow();

    state.reloadVisibleTab.mockReturnValue(true);
    await reloadItem('Shift+CmdOrCtrl+R').click(null, win);

    expect(state.reloadVisibleTab).toHaveBeenCalledWith(win, true);
    expect(win.webContents.reloadIgnoringCache).not.toHaveBeenCalled();
  });

  it.each([
    ['CmdOrCtrl+R', false, 'reload'],
    ['Shift+CmdOrCtrl+R', true, 'reloadIgnoringCache'],
  ] as const)('recovers a crashed selected chat tab instead of reloading the shell (%s)', async(accelerator, force, method) => {
    // risk: when the visible chat renderer crashes it must recover instead of only refreshing the shell beneath it.
    const { InternalTabViewManager: Manager } = await vi.importActual<typeof import('@pkg/window/internalTabViewManager')>('@pkg/window/internalTabViewManager');
    const instance = new (Manager as any)();
    const win = shellWindow();
    const bounds = { x: 0, y: 0, width: 20, height: 20 };

    Object.assign(win, {
      once: vi.fn(),
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    });
    Object.assign(win.webContents, { send: vi.fn(), on: vi.fn() });
    instance.activate(win, 'crashed-chat', 'main', bounds, { id: 'crashed-chat', mode: 'chat' });
    const tab = instance.tabs.get('crashed-chat');

    tab.view.webContents.listeners['render-process-gone']();
    state.reloadVisibleTab.mockImplementation((owner, reloadForce) => instance.reloadVisibleTab(owner as any, reloadForce));
    await reloadItem(accelerator).click(null, win);

    expect(tab.view.webContents[method]).toHaveBeenCalledOnce();
    expect(win.webContents.reload).not.toHaveBeenCalled();
    expect(win.webContents.reloadIgnoringCache).not.toHaveBeenCalled();
  });

  it('a focused browser tab still wins over the internal tab and the shell', async() => {
    // risk: the fix must not steal Cmd+R from a web page the user is looking at.
    const win = shellWindow();
    const page = { reload: vi.fn(), reloadIgnoringCache: vi.fn(), isDestroyed: () => false };

    state.focusedBrowserTab = page;
    state.reloadVisibleTab.mockReturnValue(true);
    await reloadItem('CmdOrCtrl+R').click(null, win);

    expect(page.reload).toHaveBeenCalledOnce();
    expect(state.reloadVisibleTab).not.toHaveBeenCalled();
    expect(win.webContents.reload).not.toHaveBeenCalled();
  });

  it('falls back to the window shell when no internal tab is shown', async() => {
    // risk: windows with no tab view (e.g. the shell alone) must still reload.
    const win = shellWindow();

    await reloadItem('CmdOrCtrl+R').click(null, win);
    expect(win.webContents.reload).toHaveBeenCalledOnce();

    await reloadItem('Shift+CmdOrCtrl+R').click(null, win);
    expect(win.webContents.reloadIgnoringCache).toHaveBeenCalledOnce();
  });
});
