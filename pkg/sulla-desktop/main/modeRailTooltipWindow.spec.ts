// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { ModeRailTooltipRequest } from '@pkg/shared/ModeRailTooltip';

const electron = vi.hoisted(() => ({
  screen: { getDisplayNearestPoint: vi.fn() },
}));
const ipcMain = new EventEmitter();
const popups: FakeWindow[] = [];
let nextWindowId = 1;

class FakeContents extends EventEmitter {
  send = vi.fn();
  mainFrame = {};
  getZoomFactor = () => 1;
  isDestroyed = () => this.owner.destroyed;

  constructor(readonly owner: FakeWindow) { super(); }
}

class FakeWindow extends EventEmitter {
  readonly id = nextWindowId++;
  readonly webContents = new FakeContents(this);
  visible = false;
  destroyed = false;
  options: Record<string, unknown> = {};
  setBounds = vi.fn();
  setIgnoreMouseEvents = vi.fn();
  loadFile = vi.fn(async() => undefined);
  isVisible = () => this.visible;
  isDestroyed = () => this.destroyed;
  isFocused = () => this.visible;
  getContentBounds = () => ({ x: 20, y: 30, width: 800, height: 600 });
  showInactive = vi.fn(() => { this.visible = true; });
  hide = vi.fn(() => { this.visible = false; });

  constructor(popup = false, options: Record<string, unknown> = {}) {
    super();
    this.options = options;
    if (popup) popups.push(this);
  }

  destroy(): void {
    this.destroyed = true;
    this.visible = false;
    this.emit('closed');
  }
}

vi.mock('electron', () => ({
  BrowserWindow: class extends FakeWindow { constructor(options: Record<string, unknown>) { super(true, options); } },
  app: { isPackaged: false, getAppPath: () => '/app' },
  ipcMain,
  screen: electron.screen,
}));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: (sender: FakeContents) => sender.owner }));

function request(requestId: string, text = 'Browser'): ModeRailTooltipRequest {
  return {
    requestId,
    text,
    anchor: { x: 70, centerY: 40 },
    width: 82,
    height: 28,
    style: {
      color: 'rgb(10, 20, 30)', backgroundColor: 'rgb(240, 240, 240)', borderColor: 'rgb(80, 80, 80)',
      borderRadius: '5px', boxShadow: 'none', font: '11px monospace', letterSpacing: '1px', padding: '5px 10px',
      transition: 'opacity .12s ease', transitionDelay: '0s',
    },
  };
}

describe('ModeRailTooltipWindow', () => {
  beforeEach(() => {
    electron.screen.getDisplayNearestPoint.mockReset().mockReturnValue({ workArea: { x: 0, y: 0, width: 800, height: 600 } });
  });
  afterEach(() => {
    ipcMain.removeAllListeners();
    for (const popup of popups.splice(0)) if (!popup.destroyed) popup.destroy();
  });

  it('shows a Browser tooltip above native content without focusing or intercepting input', async() => {
    // risk: interaction-routing — a rail label must not steal focus or consume tab input.
    const { ModeRailTooltipWindow } = await import('./modeRailTooltipWindow');
    const owner = new FakeWindow();
    owner.showInactive();
    const manager = new ModeRailTooltipWindow();

    await manager.show(owner as any, request('browser-1'));

    const popup = popups[0]!;
    expect(popup.options).toMatchObject({ parent: owner, focusable: false, show: false, transparent: true });
    expect(popup.setIgnoreMouseEvents).toHaveBeenCalledExactlyOnceWith(true);
    expect(popup.setBounds).toHaveBeenCalledOnce();
    expect(popup.webContents.send).toHaveBeenCalledExactlyOnceWith('mode-rail-tooltip:data', expect.objectContaining({ requestId: 'browser-1' }));
    expect(popup.showInactive).toHaveBeenCalledOnce();
  });

  it('replaces stale quick-hover requests and only hides the current label', async() => {
    // risk: navigation — a rapid hover exit/switch must not leave a stale label on screen.
    const { ModeRailTooltipWindow } = await import('./modeRailTooltipWindow');
    const owner = new FakeWindow();
    owner.showInactive();
    const manager = new ModeRailTooltipWindow();

    await Promise.all([manager.show(owner as any, request('old', 'Chat')), manager.show(owner as any, request('new', 'Files'))]);
    const popup = popups[0]!;

    expect(popup.webContents.send).toHaveBeenCalledExactlyOnceWith('mode-rail-tooltip:data', expect.objectContaining({ requestId: 'new' }));
    manager.hide(owner as any, 'old');
    expect(popup.visible).toBe(true);
    manager.hide(owner as any, 'new');
    expect(popup.visible).toBe(false);
  });

  it('keeps overlays isolated per window and dismisses them on blur, resize, and owner close', async() => {
    // risk: isolation — one window lifecycle must not dismiss another window's tooltip.
    const { ModeRailTooltipWindow } = await import('./modeRailTooltipWindow');
    const first = new FakeWindow();
    const second = new FakeWindow();
    first.showInactive();
    second.showInactive();
    const manager = new ModeRailTooltipWindow();

    await manager.show(first as any, request('first'));
    await manager.show(second as any, request('second'));
    const [firstPopup, secondPopup] = popups;

    first.emit('blur');
    expect(firstPopup?.visible).toBe(false);
    expect(secondPopup?.visible).toBe(true);
    second.emit('resize');
    expect(secondPopup?.visible).toBe(false);
    second.destroy();
    expect(secondPopup?.destroyed).toBe(true);
  });

  it('does not create a stale popup when the owner has lost focus', async() => {
    // risk: navigation — background windows must not resurrect labels after blur.
    const { ModeRailTooltipWindow } = await import('./modeRailTooltipWindow');
    const owner = new FakeWindow();
    const manager = new ModeRailTooltipWindow();

    await manager.show(owner as any, request('unfocused'));

    expect(popups).toHaveLength(0);
  });

  it('accepts tooltip requests only from a trusted top-level agent renderer', async() => {
    // risk: permissions — an untrusted frame must not create native windows.
    const { registerModeRailTooltipIpc } = await import('./modeRailTooltipWindow');
    const owner = new FakeWindow();
    owner.showInactive();
    registerModeRailTooltipIpc();

    ipcMain.emit('mode-rail-tooltip:show', { sender: owner.webContents, senderFrame: {} }, request('subframe'));
    expect(popups).toHaveLength(0);
    ipcMain.emit('mode-rail-tooltip:show', { sender: owner.webContents, senderFrame: owner.webContents.mainFrame }, request('main-frame'));
    await vi.waitFor(() => expect(popups).toHaveLength(1));
    expect(popups[0]?.visible).toBe(true);
  });
});
