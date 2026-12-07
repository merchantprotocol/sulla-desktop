// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import { EventEmitter } from 'node:events';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { createdWindows } = vi.hoisted(() => ({ createdWindows: [] as any[] }));

vi.mock('electron', () => {
  class MockBrowserWindow {
    readonly options: any;
    visible = false;
    readonly webContents = new EventEmitter();
    readonly show = vi.fn(() => { this.visible = true; });
    readonly showInactive = vi.fn(() => { this.visible = true; });
    readonly focus = vi.fn();
    readonly on = vi.fn();
    readonly setContentProtection = vi.fn();
    readonly loadFile = vi.fn().mockResolvedValue(undefined);

    constructor(options: any) {
      this.options = options;
      createdWindows.push(this);
    }

    isDestroyed() { return false; }
    isVisible() { return this.visible; }
  }

  return {
    BrowserWindow: MockBrowserWindow,
    app: { getAppPath: () => '/app', isPackaged: false },
    ipcMain: { handle: vi.fn() },
    screen: {
      getCursorScreenPoint: () => ({ x: 0, y: 0 }),
      getDisplayNearestPoint: () => ({ workArea: { x: 0, y: 0, width: 800, height: 600 } }),
    },
  };
});
vi.mock('@pkg/utils/logging', () => ({ default: { background: { log: vi.fn(), error: vi.fn() } } }));

describe('Teleprompter native window provenance', () => {
  beforeEach(() => {
    vi.resetModules();
    createdWindows.length = 0;
  });

  it('shows new agent prompters inactive and does not raise an existing one', async() => {
    // risk: an agent teleprompter call can take focus from the human's current app
    const { openTeleprompterWindow } = await import('./teleprompterWindow');
    const agentWindow = openTeleprompterWindow({ origin: 'agent' }) as any;

    expect(agentWindow.options.focusable).toBe(true);
    agentWindow.webContents.emit('did-finish-load');
    expect(agentWindow.showInactive).toHaveBeenCalledOnce();
    expect(agentWindow.show).not.toHaveBeenCalled();
    expect(agentWindow.focus).not.toHaveBeenCalled();

    openTeleprompterWindow({ origin: 'agent' });
    expect(agentWindow.showInactive).toHaveBeenCalledOnce();
    expect(agentWindow.focus).not.toHaveBeenCalled();

    openTeleprompterWindow();
    expect(agentWindow.show).toHaveBeenCalledOnce();
    expect(agentWindow.focus).toHaveBeenCalledOnce();
  });

  it('keeps the human new-window show path unchanged', async() => {
    // risk: an agent-only foreground guard accidentally makes a human teleprompter invisible
    const { openTeleprompterWindow } = await import('./teleprompterWindow');
    const humanWindow = openTeleprompterWindow() as any;

    expect(humanWindow.options.focusable).toBe(true);
    humanWindow.webContents.emit('did-finish-load');
    expect(humanWindow.show).toHaveBeenCalledOnce();
    expect(humanWindow.showInactive).not.toHaveBeenCalled();
  });
});
