// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { app, BrowserWindow, dialog, session, WebContentsView } from 'electron';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

const windowMocks = vi.hoisted(() => ({ openUrlInApp: vi.fn() }));

vi.mock('@pkg/window', async(importOriginal) => ({
  ...await importOriginal<typeof import('@pkg/window')>(),
  openUrlInApp: windowMocks.openUrlInApp,
}));

vi.mock('./vaultPermissionPolicy', () => ({ VaultPermissionPolicy: class { } }));
vi.mock('@pkg/main/vaultTls', () => ({ configureVaultPinnedSession: vi.fn(), VAULT_HTTPS_ORIGIN: 'https://vault.test' }));
vi.mock('electron', () => {
  // window/index.ts registers app.on('before-quit') at module load, so the import chain needs app.
  const app = { on: () => {}, off: () => {}, getPath: vi.fn(() => '/tmp'), quit: () => {}, isPackaged: false, dock: undefined };
  const dialog = { showMessageBox: vi.fn().mockResolvedValue({ response: 1 }) };
  const BrowserWindow = Object.assign(vi.fn(() => ({ show: vi.fn(), focus: vi.fn() })), {
    fromWebContents: vi.fn(() => null),
    getFocusedWindow: vi.fn(() => null),
  });
  return {
    default: { app, screen: { getDisplayMatching: (b: { x: number }) => ({ scaleFactor: b.x > 0 ? 2 : 1 }) }, BrowserWindow, dialog },
    app,
    BrowserWindow,
    dialog,
    session: { fromPartition: vi.fn() },
    WebContentsView: vi.fn(),
  };
});

import { BrowserTabCdpIpc } from '../main/startup/BrowserTabCdpIpc';
import { AgentScreenshotCapture, type CaptureOptions, type CaptureOverlays } from '../main/browserTabs/AgentScreenshotCapture';
import { AgentViewportPolicy } from '../main/browserTabs/AgentViewportPolicy';
import { ParkedViewportEmulation } from '../main/browserTabs/ParkedViewportEmulation';
import { markSyntheticInput } from '../main/browserTabs/syntheticInput';
import { TabCaller } from '../main/browserTabs/TabCaller';
import { tabRegistry } from '../main/browserTabs/TabRegistry';
import { ChromeApiService } from '../main/chromeApi/ChromeApiService';
import { HiddenTabLayout } from '../main/chromeApi/HiddenTabLayout';
import { BrowserTabViewManager } from './browserTabViewManager';
import { VaultViewManager } from './vaultViewManager';
import { WindowOverlayLayers } from './WindowOverlayLayers';

const ownerWindow = (id: number) => ({
  id,
  isDestroyed: () => false,
  show: vi.fn(),
  focus: vi.fn(),
  once: vi.fn(),
  contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
});

const managerWith = (tabId: string, view: any, owner: any) => {
  const manager = Object.create(BrowserTabViewManager.prototype) as any;
  manager.agentViewports = new AgentViewportPolicy();
  manager.parkedEmulation = new ParkedViewportEmulation();
  manager.overlays = new WindowOverlayLayers();
  manager.sleepingTabs = new Set();
  manager.views = new Map([[tabId, view]]);
  manager.owners = new Map([[tabId, owner]]);
  manager.focusedTabIds = new Map([[owner.id, tabId]]);
  manager.trackedOwnerWindowIds = new Set<number>();
  manager.awaitingOwnerBounds = new Set<string>();
  manager.transferringTabs = new Set<string>();
  manager.latestBounds = new Map([[tabId, { x: 12, y: 24, width: 640, height: 480 }]]);
  manager.captureBounds = new WeakMap();
  manager.appliedPlacement = new WeakMap();
  manager.retryTimers = new Map();
  manager.healthMonitor = null;
  manager.viewHealth = new Map([[tabId, { captureFailures: 0, stuckScrolls: 0, probeInFlight: false, recovering: false, lastRecoveryAt: 0, recoveryStage: null }]]);
  manager.lastActiveAt = new Map();
  manager.reconcileVisibility = vi.fn();
  return manager;
};

describe('BrowserTabViewManager window ownership', () => {
  it('moves the existing WebContents between windows without loading or reloading it', () => {
    // risk: session/history/CDP continuity during tab tear-off
    const source = ownerWindow(1);
    const target = ownerWindow(2);
    const webContents = { ...new CaptureEdge().contents, id: 91, loadURL: vi.fn(), reload: vi.fn() };
    const view = { webContents, setBounds: vi.fn() };
    const manager = managerWith('tab-a', view, source);

    manager.agentViewports.set(webContents, { width: 1280, height: 800 });
    expect(manager.moveViewToWindow('tab-a', target, { focus: true })).toBe(true);

    expect(source.contentView.removeChildView).toHaveBeenCalledWith(view);
    expect(target.contentView.addChildView).toHaveBeenCalledWith(view, 0);
    expect(manager.getWebContents('tab-a')).toBe(webContents);
    expect(manager.getOwnerWindow('tab-a')).toBe(target);
    expect(manager.getFocusedTab(source)).toBeNull();
    expect(manager.getFocusedTab(target)).toBe('tab-a');
    expect(view.setBounds).toHaveBeenCalledWith({ x: -1380, y: 0, width: 1280, height: 800 });
    expect(webContents.loadURL).not.toHaveBeenCalled();
    expect(webContents.reload).not.toHaveBeenCalled();
  });

  it('detaches browser tabs at shutdown and blocks transfer or visibility reconciliation', () => {
    // risk: native browser pages must not cover the shutdown overlay or reattach during shutdown
    const owner = ownerWindow(20);
    const target = ownerWindow(21);
    const view = { webContents: { id: 95 }, setBounds: vi.fn() };
    const manager = managerWith('tab-shutdown', view, owner);

    manager.beginShutdown();
    expect(owner.contentView.removeChildView).toHaveBeenCalledWith(view);
    expect(manager.moveViewToWindow('tab-shutdown', target)).toBe(false);
    delete manager.reconcileVisibility;
    expect((BrowserTabViewManager.prototype as any).reconcileVisibility.call(manager)).toBe(0);
    expect(target.contentView.addChildView).not.toHaveBeenCalled();
  });

  it('ignores stale bounds from the former window without changing the view placement', () => {
    // risk: cross-window tab control; late IPC must never reposition another window's view
    const oldOwner = ownerWindow(31);
    const newOwner = ownerWindow(32);
    const view = { webContents: { id: 93 }, setBounds: vi.fn() };
    const manager = managerWith('transferred-tab', view, newOwner);
    manager.reconcileVisibility = vi.fn();
    const oldBounds = { x: 12, y: 24, width: 640, height: 480 };
    const staleBounds = { x: 90, y: 110, width: 900, height: 700 };

    expect(manager.setBounds('transferred-tab', staleBounds, oldOwner)).toBe(false);
    expect(manager.latestBounds.get('transferred-tab')).toEqual(oldBounds);
    expect(manager.reconcileVisibility).not.toHaveBeenCalled();
    expect(view.setBounds).not.toHaveBeenCalled();
  });

  it('keeps focus independent per owner and refuses another window focusing a tab', () => {
    // risk: cross-window tab control and focus isolation
    const first = ownerWindow(11);
    const second = ownerWindow(12);
    const manager = Object.create(BrowserTabViewManager.prototype) as any;
    manager.views = new Map([['first-tab', {}], ['second-tab', {}]]);
    manager.owners = new Map([['first-tab', first], ['second-tab', second]]);
    manager.focusedTabIds = new Map();
    manager.trackedOwnerWindowIds = new Set<number>();
    manager.awaitingOwnerBounds = new Set<string>();
    manager.transferringTabs = new Set<string>();
    manager.viewHealth = new Map();
    manager.lastActiveAt = new Map();
    manager.newViewHealth = () => ({ captureFailures: 0 });
    manager.reconcileVisibility = vi.fn();

    manager.setFocusedTab('first-tab', undefined, undefined, first);
    manager.setFocusedTab('second-tab', undefined, undefined, second);

    expect(manager.getFocusedTab(first)).toBe('first-tab');
    expect(manager.getFocusedTab(second)).toBe('second-tab');
    expect(() => manager.setFocusedTab('first-tab', undefined, undefined, second)).toThrow('not owned');
  });

  it('destroys views when their owner closes but preserves views marked as transferring', () => {
    // risk: losing a live tab during a cross-window handoff
    const owner = ownerWindow(21);
    const transferringOwner = ownerWindow(22);
    const manager = Object.create(BrowserTabViewManager.prototype) as any;
    manager.owners = new Map([['owned', owner], ['handoff', transferringOwner]]);
    manager.transferringTabs = new Set(['handoff']);
    manager.awaitingOwnerBounds = new Set<string>();
    manager.focusedTabIds = new Map([[owner.id, 'owned'], [transferringOwner.id, 'handoff']]);
    manager.trackedOwnerWindowIds = new Set([owner.id, transferringOwner.id]);
    manager.destroyView = vi.fn();

    manager.destroyWindowViews(owner);
    manager.destroyWindowViews(transferringOwner);

    expect(manager.destroyView).toHaveBeenCalledTimes(1);
    expect(manager.destroyView).toHaveBeenCalledWith('owned');
    expect(manager.destroyView).not.toHaveBeenCalledWith('handoff');
    expect(manager.focusedTabIds.has(owner.id)).toBe(false);
  });
});

describe('agent viewport lifecycle', () => {
  it('never intersects the window, or leaks an override to a different tab', () => {
    const policy = new AgentViewportPolicy();
    const first = {} as Electron.WebContents, other = {} as Electron.WebContents;
    const original = policy.resolve(other);
    fc.assert(fc.property(fc.integer({ min: 320, max: 3840 }), fc.integer({ min: 320, max: 2160 }), (width, height) => {
      policy.set(first, { width, height });
      const rect = policy.parked(first);
      expect(rect.x + rect.width).toBeLessThan(0);
      expect([rect.width, rect.height]).toEqual([width, height]);
      expect(policy.resolve(other)).toEqual(original);
    }));
    const valid = policy.resolve(first);
    for (const bad of [{ width: 12.5, height: 900 }, { width: 800, height: Infinity }, { width: 99999, height: 844 }]) {
      expect(() => policy.set(first, bad)).toThrow();
    }
    expect(policy.resolve(first)).toEqual(valid);
  });

  it('restores the latest human pane on focus, even after changing the agent viewport', () => {
    const owner = ownerWindow(10);
    const { view } = new CaptureEdge();
    const manager = managerWith('tab', view, owner);
    delete manager.reconcileVisibility;
    const pane = { x: 37, y: 19, width: 157, height: 3982 };
    manager.setBounds('tab', pane, owner);
    manager.setAgentViewport('tab', { width: 390, height: 844 });
    expect(view.setBounds).toHaveBeenLastCalledWith(pane);
    manager.setFocusedTab(null, undefined, undefined, owner);
    expect(view.setBounds).toHaveBeenLastCalledWith({ x: -490, y: 0, width: 390, height: 844 });
    const newPane = { ...pane, width: 682 };
    manager.setBounds('tab', newPane, owner);
    manager.setFocusedTab('tab', undefined, undefined, owner);
    expect(view.setBounds).toHaveBeenLastCalledWith(newPane);
  });

  it('parks the hidden surface before attaching it and releases it from that same owner on close', () => {
    const layout = new HiddenTabLayout(new AgentViewportPolicy(), new ParkedViewportEmulation());
    const window = ownerWindow(1);
    const { view } = new CaptureEdge();
    layout.prepare(view as any, window as any, { width: 1280, height: 800 });
    expect(view.setBounds).toHaveBeenCalledWith({ x: -1380, y: 0, width: 1280, height: 800 });
    expect(view.setBounds.mock.invocationCallOrder[0]).toBeLessThan(window.contentView.addChildView.mock.invocationCallOrder[0]);
    expect(view.setVisible).toHaveBeenCalledWith(true);
    expect(layout.owner(view as any)).toBe(window);
    expect(window.contentView.removeChildView).not.toHaveBeenCalled();
    layout.detach(view as any);
    expect(window.contentView.removeChildView).toHaveBeenCalledWith(view);
    expect(layout.owner(view as any)).toBeNull();
  });
});

const phone = { width: 390, height: 844 };
const laptop = { width: 1280, height: 800 };
const pane = { x: 23, y: 99, width: 157, height: 3982 };

class CaptureEdge extends EventEmitter {
  constructor(public live = true) { super() }

  crashed = false;
  destroyed = false;

  private requireWidget(): void {
    if (!this.live || this.crashed || this.destroyed) throw new Error('native emulation without a renderer widget');
  }

  attached = false;
  contentHeight = 1;
  rect = { ...pane };
  emulated?: { width: number; height: number };
  throttled = true;
  get size() {
    return this.emulated ?? (this.rect.x < 0 ? { width: 0, height: 0 } : { width: this.rect.width, height: this.rect.height });
  }
  readonly captureFrame = vi.fn(async() => ({ data: 'encoded' }));
  readonly isAttached = () => this.attached;
  readonly attach = () => { this.attached = true };
  readonly detach = vi.fn(() => { this.attached = false; this.emit('detach') });
  readonly sendCommand = vi.fn(async(name: string, _params?: unknown) => {
    if (name === 'Page.captureScreenshot') return this.captureFrame();
    if (name === 'Page.getLayoutMetrics') return {
      cssContentSize: { width: 1, height: this.contentHeight }, cssVisualViewport: { pageX: 0, pageY: 123 },
    };
    throw new Error(`Disallowed capture command: ${ name }`);
  });
  readonly executeJavaScript = vi.fn(async(_code: string) => this.size);
  readonly contents = {
    debugger: this, isDestroyed: () => this.destroyed, isCrashed: () => this.crashed,
    isLoadingMainFrame: () => false, getURL: () => this.live ? 'about:blank' : '', getOSProcessId: () => 42,
    executeJavaScript: this.executeJavaScript,
    isFocused: vi.fn(() => false), focus: vi.fn(),
    on: this.on.bind(this),
    getBackgroundThrottling: () => this.throttled,
    setBackgroundThrottling: vi.fn((enabled: boolean) => { this.throttled = enabled }),
    enableDeviceEmulation: vi.fn((params: { viewSize: typeof laptop }) => { this.requireWidget(); this.emulated = params.viewSize }),
    disableDeviceEmulation: vi.fn(() => { this.requireWidget(); this.emulated = undefined }),
  };
  readonly view = {
    webContents: this.contents, setVisible: vi.fn(), setBounds: vi.fn((rect: typeof pane) => { this.rect = rect }),
  };
}

function fixture(focused = false, displayDpr = 1, persisted: typeof laptop | null = laptop, edge = new CaptureEdge()) {
  const owner = { ...ownerWindow(101), getBounds: () => ({ x: displayDpr === 2 ? 2000 : 0 }) };
  const wc = edge.contents as unknown as Electron.WebContents;
  const service = new AgentScreenshotCapture();
  const manager: BrowserTabViewManager = Reflect.construct(BrowserTabViewManager as any, [new AgentViewportPolicy(), service, new ParkedViewportEmulation()]);
  // Seed Electron's registered view and owner without launching Chromium.
  (manager as any).views.set('tab', edge.view);
  (manager as any).owners.set('tab', owner);
  const focus = (selected: boolean) => manager.setFocusedTab(selected ? 'tab' : null, undefined, undefined, owner as any);
  if (persisted) manager.setAgentViewport('tab', persisted);
  else (manager as any).reconcileVisibility(owner);
  manager.setBounds('tab', pane, owner as any);
  if (focused) focus(true);
  edge.view.setBounds.mockClear();
  edge.contents.enableDeviceEmulation.mockClear();
  edge.contents.disableDeviceEmulation.mockClear();
  const capture = (options?: CaptureOptions, overlays?: CaptureOverlays) =>
    service.capture(wc, once => manager.beginTabCapture('tab', wc, once), options, overlays);
  return { edge, wc, owner, manager, service, focus, capture };
}

describe('parked renderer liveness', () => {
  it('creates and parks a tab before the first commit without calling native emulation', () => {
    const edge = new CaptureEdge(false);
    const owner = ownerWindow(1);
    const webContents = { ...edge.contents, session: {}, ipc: new EventEmitter(), setWindowOpenHandler: vi.fn(),
      loadURL: vi.fn(async() => {}) };
    vi.mocked(WebContentsView).mockImplementationOnce(() => ({ ...edge.view, webContents }) as unknown as Electron.WebContentsView);
    const manager: BrowserTabViewManager = Reflect.construct(BrowserTabViewManager as any, [
      new AgentViewportPolicy(), new AgentScreenshotCapture(), new ParkedViewportEmulation(),
    ]);
    vi.spyOn(manager as any, 'ensureSession').mockReturnValue(webContents.session);
    try {
      manager.createView('tab', 'about:blank', pane, owner as any, laptop);
      expect(webContents.loadURL).toHaveBeenCalledWith('about:blank');
      expect(edge.rect.x + edge.rect.width).toBeLessThan(0);
      expect(webContents.enableDeviceEmulation).not.toHaveBeenCalled();
      edge.live = true;
      edge.emit('dom-ready');
      expect(edge.emulated).toEqual(laptop);
    } finally {
      manager.beginShutdown();
    }
  });

  it('cancels pending emulation on focus, even for a never-live hidden view', () => {
    const emulation = new ParkedViewportEmulation();
    const edge = new CaptureEdge(false);
    new HiddenTabLayout(new AgentViewportPolicy(), emulation).prepare(edge.view as any, null, phone);
    emulation.clear(edge.contents as unknown as Electron.WebContents);
    edge.live = true;
    edge.emit('dom-ready');
    expect(edge.contents.enableDeviceEmulation).not.toHaveBeenCalled();
    expect(edge.contents.disableDeviceEmulation).not.toHaveBeenCalled();
  });

  it.each(['dom-ready', 'did-navigate', 'did-finish-load'])('restores only the latest parked size on %s after renderer loss', event => {
    const edge = new CaptureEdge();
    const wc = edge.contents as unknown as Electron.WebContents;
    const emulation = new ParkedViewportEmulation();
    emulation.apply(wc, laptop);
    expect(edge.emulated).toEqual(laptop);
    edge.crashed = true;
    edge.live = false;
    edge.emulated = undefined;
    emulation.apply(wc, phone, true); // crash flag can precede notification
    edge.emit('render-process-gone');
    edge.crashed = false; // replacement has started but hasn't committed
    emulation.clear(wc);
    emulation.apply(wc, phone);
    expect(edge.contents.enableDeviceEmulation).toHaveBeenCalledTimes(1);
    expect(edge.contents.disableDeviceEmulation).not.toHaveBeenCalled();
    edge.live = true;
    edge.emit(event);
    expect(edge.emulated).toEqual(phone);
    edge.emulated = undefined;
    edge.emit(event);
    expect(edge.emulated).toEqual(phone);
  });

  it('never calls native emulation on destroyed contents, even before the destroyed notification', () => {
    const edge = new CaptureEdge();
    const wc = edge.contents as unknown as Electron.WebContents;
    const emulation = new ParkedViewportEmulation();
    emulation.apply(wc, laptop);
    edge.destroyed = true;
    emulation.apply(wc, phone);
    emulation.clear(wc);
    edge.emit('destroyed');
    emulation.apply(wc, laptop);
    emulation.clear(wc);
    expect(edge.contents.enableDeviceEmulation).toHaveBeenCalledTimes(1);
    expect(edge.contents.disableDeviceEmulation).not.toHaveBeenCalled();
  });

  it('defers late observation during main-frame load or without a renderer process', () => {
    for (const facts of [{ isLoadingMainFrame: () => true }, { getOSProcessId: () => 0 }]) {
      const edge = new CaptureEdge(false);
      const wc = { ...edge.contents, getURL: () => 'about:blank', ...facts } as unknown as Electron.WebContents;
      new ParkedViewportEmulation().apply(wc, laptop);
      expect(edge.contents.enableDeviceEmulation).not.toHaveBeenCalled();
      edge.live = true;
      edge.emit('did-finish-load');
      expect(edge.emulated).toEqual(laptop);
    }
  });

  it('never enters native emulation without a widget across renderer, parking and focus transitions', () => {
    const actions = fc.constantFrom('park', 'capture-size', 'focus', 'dom-ready', 'did-navigate', 'crash', 'destroy');
    fc.assert(fc.property(fc.array(actions, { minLength: 1, maxLength: 60 }), steps => {
      const edge = new CaptureEdge(false);
      const wc = edge.contents as unknown as Electron.WebContents;
      const emulation = new ParkedViewportEmulation();
      let desired: typeof laptop | undefined;
      emulation.track(wc);
      for (const step of steps) {
        if (step === 'park' || step === 'capture-size') {
          desired = step === 'park' ? laptop : phone;
          emulation.apply(wc, desired, step === 'capture-size');
        } else if (step === 'focus') {
          desired = undefined;
          emulation.clear(wc);
        } else if (!edge.destroyed) {
          edge.emulated = undefined;
          edge.live = step === 'dom-ready' || step === 'did-navigate';
          edge.destroyed = step === 'destroy';
          edge.crashed = step === 'crash';
          edge.emit(edge.destroyed ? 'destroyed' : edge.crashed ? 'render-process-gone' : step);
        }
        expect(edge.emulated).toEqual(edge.live ? desired : undefined);
      }
    }));
  });
});

describe('native screenshot transactions', () => {
  it('never mutates a selected pane, even for a one-shot request with overlays and a borrowed debugger', async() => {
    const { edge, capture } = fixture(true, 2);
    edge.attached = true;
    const overlays = { prepare: vi.fn(), remove: vi.fn() };
    const { metadata } = await capture({ viewport: phone }, overlays);
    expect(metadata).toMatchObject({ liveHumanView: true, viewport: edge.size, displayDpr: 2, devicePixelRatio: 1 });
    expect(edge.sendCommand).toHaveBeenCalledWith('Page.captureScreenshot', expect.objectContaining({
      clip: { x: 0, y: 123, width: pane.width, height: pane.height, scale: 0.5 },
    }));
    expect(edge.view.setBounds).not.toHaveBeenCalled();
    expect(edge.contents.enableDeviceEmulation).not.toHaveBeenCalled();
    expect(edge.contents.disableDeviceEmulation).not.toHaveBeenCalled();
    expect(overlays.prepare).not.toHaveBeenCalled();
    expect(overlays.remove).not.toHaveBeenCalled();
    expect(edge.detach).not.toHaveBeenCalled();
  });

  it.each([[1, 1], [2, 1], [1, 2], [2, 2]] as const)('clips native CSS pixels on DPR %i at requested scale %i', async(dpr, scale) => {
    const { edge, capture } = fixture(false, dpr);
    const { metadata } = await capture({ scale });
    expect(metadata).toMatchObject({ liveHumanView: false, viewport: laptop, displayDpr: dpr, devicePixelRatio: scale });
    expect(edge.sendCommand).toHaveBeenCalledWith('Page.captureScreenshot', expect.objectContaining({
      clip: { x: 0, y: 123, ...laptop, scale: scale / dpr }, fromSurface: true, captureBeyondViewport: false,
    }));
    expect(edge.view.setBounds).not.toHaveBeenCalled();
  });

  it('waits for native layout and paint, survives reconcile, and restores the latest persisted size', async() => {
    const { edge, capture, manager } = fixture();
    let frames = 0;
    edge.executeJavaScript.mockImplementation(async(code: string) => {
      if (code.includes('requestAnimationFrame')) frames++;
      return frames < 2 ? laptop : edge.size;
    });
    const updated = { width: 1024, height: 768 };
    edge.captureFrame.mockImplementationOnce(async() => {
      expect(frames).toBeGreaterThanOrEqual(3);
      manager.setAgentViewport('tab', updated);
      expect(edge.rect).toEqual({ ...phone, x: -490, y: 0 });
      return { data: 'encoded' };
    });
    expect((await capture({ viewport: phone })).metadata.viewport).toEqual(phone);
    expect(edge.rect).toEqual({ ...updated, x: -1124, y: 0 });
  });

  it.each([false, true])('restores bounds and decorations after a compositor error (borrowed=%s)', async(borrowed) => {
    const { edge, capture } = fixture();
    edge.attached = borrowed;
    const overlays = { prepare: vi.fn(), remove: vi.fn() };
    edge.captureFrame.mockRejectedValueOnce(new Error('compositor failure'));
    await expect(capture({ viewport: phone }, overlays)).rejects.toThrow('compositor failure');
    expect(overlays.remove).toHaveBeenCalledOnce();
    expect(edge.size).toEqual(laptop);
    expect(edge.detach).toHaveBeenCalledTimes(borrowed ? 0 : 1);
    expect(edge.isAttached()).toBe(borrowed);
  });

  it.each(['zero frames', 'no rAF', 'no initial reply'])('falls back by 3 seconds (%s), leaving no late capture', async(mode) => {
    vi.useFakeTimers();
    const { edge, capture } = fixture(false, 1, laptop, new CaptureEdge(mode !== 'no initial reply'));
    let resume: (() => void) | undefined;
    const zero = { width: 0, height: 0 };
    edge.executeJavaScript.mockImplementation(async code => {
      if (mode === 'no initial reply' || (mode === 'no rAF' && code.includes('requestAnimationFrame'))) {
        await new Promise<void>(resolve => { resume = resolve });
      } else if (code.includes('requestAnimationFrame')) {
        await new Promise(resolve => setTimeout(resolve, 16));
      }
      return zero;
    });
    try {
      const pending = capture({ viewport: phone, fullPage: true });
      await vi.advanceTimersByTimeAsync(2999);
      expect(edge.captureFrame).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(2);
      expect(edge.captureFrame).toHaveBeenCalledOnce();
      expect((await pending).metadata).toMatchObject({ viewport: phone, viewportSettled: false,
        observedViewport: mode === 'no initial reply' ? null : zero, fullPage: false });
      expect(edge.sendCommand).toHaveBeenCalledWith('Page.captureScreenshot', expect.objectContaining({
        clip: { x: 0, y: 123, ...phone, scale: 1 }, captureBeyondViewport: true,
      }));
      if (!edge.live) {
        expect(edge.contents.enableDeviceEmulation).not.toHaveBeenCalled();
        edge.live = true;
        edge.emit('dom-ready');
      }
      expect(edge.size).toEqual(laptop);
      resume?.();
      await vi.advanceTimersByTimeAsync(100);
      expect(edge.captureFrame).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports both sizes if the fallback capture also fails', async() => {
    vi.useFakeTimers();
    const { edge, capture } = fixture();
    edge.executeJavaScript.mockResolvedValueOnce({ width: 0, height: 0 }).mockImplementationOnce(() => new Promise(() => {}));
    edge.captureFrame.mockRejectedValueOnce(new Error('no surface'));
    try {
      const failed = expect(capture()).rejects.toThrow('Agent viewport did not settle: expected 1280x800, page reports 0x0');
      await vi.advanceTimersByTimeAsync(3001);
      await failed;
      expect(edge.size).toEqual(laptop);
    } finally {
      vi.useRealTimers();
    }
  });

  it('lays out a never-shown tab at 1440x900, including after a one-shot capture and renderer swaps', async() => {
    const { edge, capture, focus } = fixture(false, 1, null);
    const defaultSize = { width: 1440, height: 900 };
    expect(edge.size).toEqual(defaultSize);
    edge.captureFrame.mockImplementationOnce(async() => {
      edge.emulated = undefined;
      edge.emit('did-navigate');
      expect(edge.size).toEqual(phone); // navigation honors even the transient size
      return { data: 'encoded' };
    });
    expect((await capture({ viewport: phone })).metadata.viewportSettled).toBe(true);
    expect(edge.size).toEqual(defaultSize);
    edge.emulated = undefined;
    edge.emit('dom-ready');
    expect(edge.size).toEqual(defaultSize);
    focus(true);
    expect(edge.contents.disableDeviceEmulation.mock.invocationCallOrder[0]).toBeLessThan(edge.view.setBounds.mock.invocationCallOrder.at(-1)!);
    edge.emit('did-navigate');
    edge.emit('dom-ready');
    expect(edge.emulated).toBeUndefined();
    expect(edge.size).toEqual({ width: pane.width, height: pane.height });
  });

  it('lets focus win synchronously during an in-flight parked capture and rejects the stale image', async() => {
    const { edge, capture, focus } = fixture();
    edge.captureFrame.mockImplementationOnce(async() => {
      expect(edge.size).toEqual(phone);
      focus(true);
      expect(edge.rect).toEqual(pane);
      return { data: 'stale' };
    });
    await expect(capture({ viewport: phone })).rejects.toThrow('placement changed');
    expect(edge.rect).toEqual(pane);
    expect(edge.emulated).toBeUndefined();
    expect((await capture()).metadata.liveHumanView).toBe(true);
  });

  it('also rejects a parked result if the tab gains focus during overlay cleanup', async() => {
    const { capture, focus, edge } = fixture();
    await expect(capture({ viewport: phone }, {
      prepare: async() => {},
      remove: async() => { focus(true) },
    })).rejects.toThrow('placement changed');
    expect(edge.rect).toEqual(pane);
  });

  it('does not detach a replacement debugger session', async() => {
    const { edge, capture } = fixture();
    edge.captureFrame.mockImplementationOnce(async() => {
      edge.emit('detach');
      edge.attached = true;
      throw new Error('session replaced');
    });
    await expect(capture()).rejects.toThrow('session replaced');
    expect(edge.detach).not.toHaveBeenCalled();
  });

  it('bounds full-page height in output pixels while preserving scroll origin for a normal capture', async() => {
    const { edge, capture } = fixture(false, 2);
    for (const h of [4900, 10 ** 8]) {
      edge.contentHeight = h;
      edge.captureFrame.mockImplementationOnce(async() => {
        edge.emulated = undefined; // Chromium may drop widget emulation when restoring a beyond-viewport clip
        return { data: 'encoded' };
      });
      const { metadata } = await capture({ fullPage: true, scale: 2 });
      expect(edge.size).toEqual(laptop);
      expect(metadata.cssHeight).toEqual(Math.min(h, 8192, Math.floor(32 * 1024 ** 2 / (4 * laptop.width))));
      expect(metadata.capped).toBe(metadata.cssHeight < h);
      expect(edge.sendCommand).toHaveBeenCalledWith('Page.captureScreenshot', expect.objectContaining({
        captureBeyondViewport: true, clip: { x: 0, y: 0, width: laptop.width, height: metadata.cssHeight, scale: 1 },
      }));
    }
  });

  it('queues the real human screenshot IPC behind the agent transaction without blocking another tab', async() => {
    const { manager, service, edge, wc, capture } = fixture();
    const handlers = new Map();
    await new BrowserTabCdpIpc().register({ ipc: { handle: (name: string, cb: unknown) => handlers.set(name, cb) } } as any);
    const instance = vi.spyOn(BrowserTabViewManager, 'getInstance').mockReturnValue(manager);
    let resume!: () => void, start!: () => void;
    const pending = new Promise<void>(resolve => { resume = resolve });
    const started = new Promise<void>(resolve => { start = resolve });
    edge.captureFrame.mockImplementationOnce(async() => { start(); await pending; return { data: 'agent' } });
    try {
      const agent = capture({ viewport: phone });
      await started;
      const human = handlers.get('browser-tab:capture-screenshot')({ sender: wc }, { format: 'png' });
      const other = new CaptureEdge();
      await service.capturePane(other.contents as unknown as Electron.WebContents, () => {});
      expect(edge.captureFrame).toHaveBeenCalledTimes(1);
      edge.captureFrame.mockImplementationOnce(async() => {
        expect(edge.size).toEqual(laptop);
        return { data: 'live' };
      });
      resume();
      expect((await agent).metadata.viewport).toEqual(phone);
      expect(await human).toEqual({ base64: 'live', mediaType: 'image/png' });
      expect(edge.sendCommand).toHaveBeenLastCalledWith('Page.captureScreenshot', {
        format: 'png', quality: 80, captureBeyondViewport: false,
      });
    } finally {
      resume();
      instance.mockRestore();
    }
  });

  it('lays out windowless hidden pages and keeps overlapping operations awake until the last finishes', async() => {
    const layout = new HiddenTabLayout(new AgentViewportPolicy(), new ParkedViewportEmulation());
    const edge = new CaptureEdge();
    const wc = edge.contents as unknown as Electron.WebContents;
    layout.prepare(edge.view as any, null, phone);
    expect(edge.size).toEqual(phone);
    let finishRead!: () => void;
    const read = layout.whileAwake(wc, () => new Promise<void>(resolve => { finishRead = resolve }));
    expect(edge.throttled).toBe(false);
    await expect(layout.whileAwake(wc, async() => { throw new Error('capture failed') })).rejects.toThrow('capture failed');
    expect(edge.throttled).toBe(false);
    finishRead();
    await read;
    expect(edge.throttled).toBe(true);
  });

  it('captures attached hidden views without reparenting, restoring their native bounds', async() => {
    const { owner, manager, service } = fixture();
    const edge = new CaptureEdge();
    const wc = edge.contents as unknown as Electron.WebContents;
    const layout = new HiddenTabLayout(manager.agentViewports, manager.parkedEmulation);
    layout.prepare(edge.view as any, owner as any, laptop);
    expect(edge.size).toEqual(laptop);
    const captureHidden = () => service.capture(wc, once => manager.beginHiddenCapture(edge.view as any, owner as any, once), { viewport: phone });
    expect((await captureHidden()).metadata.viewport).toEqual(phone);
    expect(edge.size).toEqual(laptop);
    edge.captureFrame.mockRejectedValueOnce(new Error('closed'));
    await expect(captureHidden()).rejects.toThrow('closed');
    expect(edge.size).toEqual(laptop);
    expect(owner.contentView.removeChildView).not.toHaveBeenCalled();
    expect(edge.emulated).toEqual(laptop);
  });
});

describe('hidden mount bounds ordering', () => {
  it('preserves drawable geometry when repeated create arrives with zero layout', () => {
    // risk: hidden renderer initialization overwrites the agent compositor with 0x0
    const owner = ownerWindow(101);
    const view = { webContents: { getURL: () => 'https://example.com' }, setBounds: vi.fn() };
    const manager = managerWith('tab', view, owner);
    manager.reconcileVisibility = vi.fn();
    const original = manager.latestBounds.get('tab');
    manager.awaitingOwnerBounds.add('tab');
    manager.createView('tab', 'https://example.com', { x: 0, y: 0, width: 0, height: 900 }, owner);
    expect(manager.latestBounds.get('tab')).toEqual(original);
    expect(manager.awaitingOwnerBounds.has('tab')).toBe(true);
    expect(manager.setBounds('tab', { x: 0, y: 0, width: 0, height: 0 }, owner)).toBe(false);
    expect(manager.awaitingOwnerBounds.has('tab')).toBe(true);
    expect(view.setBounds).not.toHaveBeenCalled();
    expect(manager.setBounds('tab', { x: 0, y: 0, width: 900, height: 600 }, owner)).toBe(true);
    expect(manager.latestBounds.get('tab').width).toBe(900);
    expect(manager.awaitingOwnerBounds.has('tab')).toBe(false);
    expect(manager.setBounds('tab', { x: 0, y: 0, width: 0, height: 0 }, owner)).toBe(false);
    expect(manager.latestBounds.get('tab').width).toBe(900);
  });
});

describe('parked agent viewport and drawable bounds together', () => {
  it('keeps a parked agent tab at its agent viewport when the pane reports zero size', () => {
    // risk: a hidden pane's 0x0 layout collapses the agent compositor or unlocks a transfer early
    const { edge, manager, owner, focus } = fixture(false);
    const parked = { x: -1380, y: 0, ...laptop };
    expect(edge.rect).toEqual(parked);
    (manager as any).awaitingOwnerBounds.add('tab');
    expect(manager.setBounds('tab', { x: 0, y: 0, width: 0, height: 0 }, owner as any)).toBe(false);
    manager.createView('tab', 'about:blank', { x: 0, y: 0, width: Number.NaN, height: 900 }, owner as any);
    expect(edge.view.setBounds).not.toHaveBeenCalled();
    expect(edge.rect).toEqual(parked);
    expect(edge.emulated).toEqual(laptop);
    expect((manager as any).awaitingOwnerBounds.has('tab')).toBe(true);
    expect((manager as any).latestBounds.get('tab')).toEqual(pane);
    // A real pane releases the gate; the tab stays parked until it is focused.
    expect(manager.setBounds('tab', pane, owner as any)).toBe(true);
    expect(edge.rect).toEqual(parked);
    focus(true);
    expect(edge.rect).toEqual(pane);
    expect(edge.emulated).toBeUndefined();
  });

  it('keeps the last drawable size on the focused tab when the pane reports zero size', () => {
    // risk: a collapsing layout pass blanks the page the human is looking at
    const { edge, manager, owner } = fixture(true);
    expect(edge.rect).toEqual(pane);
    expect(manager.setBounds('tab', { x: 5, y: 5, width: 0, height: 0 }, owner as any)).toBe(false);
    manager.createView('tab', 'about:blank', { x: 0, y: 0, width: 300, height: Number.POSITIVE_INFINITY }, owner as any);
    expect(edge.view.setBounds).not.toHaveBeenCalled();
    expect(edge.rect).toEqual(pane);
    const resized = { ...pane, width: 640 };
    expect(manager.setBounds('tab', resized, owner as any)).toBe(true);
    expect(edge.rect).toEqual(resized);
  });

  it('falls back to the tab agent viewport, not a fixed size, when created without layout', () => {
    // risk: two competing default sizes; a focused never-laid-out tab opens at the wrong geometry
    const edge = new CaptureEdge();
    const owner = ownerWindow(7);
    const webContents = { ...edge.contents, session: {}, ipc: new EventEmitter(), setWindowOpenHandler: vi.fn(),
      loadURL: vi.fn(async() => {}) };
    vi.mocked(WebContentsView).mockImplementationOnce(() => ({ ...edge.view, webContents }) as unknown as Electron.WebContentsView);
    const manager: BrowserTabViewManager = Reflect.construct(BrowserTabViewManager as any, [
      new AgentViewportPolicy(), new AgentScreenshotCapture(), new ParkedViewportEmulation(),
    ]);
    vi.spyOn(manager as any, 'ensureSession').mockReturnValue(webContents.session);
    try {
      manager.createView('tab', 'about:blank', { x: 0, y: 0, width: 0, height: 0 }, owner as any, phone);
      expect(edge.rect).toEqual({ x: -490, y: 0, ...phone });
      expect((manager as any).latestBounds.get('tab')).toEqual({ x: 0, y: 0, ...phone });
      manager.setFocusedTab('tab', undefined, undefined, owner as any);
      expect(edge.rect).toEqual({ x: 0, y: 0, ...phone });
    } finally {
      manager.beginShutdown();
    }
  });
});

describe('foreground authority for visible browser tabs', () => {
  function setup() {
    const owner = ownerWindow(142) as unknown as Electron.BrowserWindow;
    const browserSession = {
      webRequest: {
        onBeforeSendHeaders: vi.fn(), onHeadersReceived: vi.fn(), onSendHeaders: vi.fn(),
        onCompleted: vi.fn(), onErrorOccurred: vi.fn(),
      },
      getUserAgent: () => 'Chrome/140.0', setUserAgent: vi.fn(),
      cookies: { on: vi.fn(), flushStore: async() => {} }, on: vi.fn(),
      setPermissionCheckHandler: vi.fn(), setPermissionRequestHandler: vi.fn(),
    } as unknown as Electron.Session;
    vi.mocked(session.fromPartition).mockReturnValue(browserSession);
    const manager = BrowserTabViewManager.getInstance();

    function nextView() {
      const edge = new CaptureEdge();
      const setWindowOpenHandler = vi.fn<(handler: (details: Electron.HandlerDetails) => Electron.WindowOpenHandlerResponse) => void>();
      const webContents = {
        ...edge.contents, session: browserSession, ipc: new EventEmitter(), setWindowOpenHandler,
        once: edge.once.bind(edge), close: vi.fn(),
        navigationHistory: { canGoBack: () => false, canGoForward: () => false },
        inspectElement: vi.fn(),
        loadURL: async() => {}, getTitle: () => '', isLoading: () => false,
      } as unknown as Electron.WebContents;
      vi.mocked(WebContentsView).mockImplementationOnce(() => ({ ...edge.view, webContents }) as unknown as Electron.WebContentsView);
      return { edge, webContents, openPopup: (details: Partial<Electron.HandlerDetails> = {}) => setWindowOpenHandler.mock.calls[0][0]({
        url: 'https://login.example.test/', disposition: 'new-window', features: 'width=500,height=600', ...details,
      } as Electron.HandlerDetails) };
    }

    function cleanup() {
      for (const tab of tabRegistry.list()) tabRegistry.close(tab.assetId);
      vi.mocked(session.fromPartition).mockReset();
    }
    return { manager, owner, nextView, cleanup };
  }

  it('denies popups from parked tabs or synthetic input, but allows a native popup after human selection', () => {
    const { manager, owner, nextView, cleanup } = setup();
    try {
      const { edge, openPopup, webContents } = nextView();
      const { assetId } = tabRegistry.open({ assetId: 'popup-tab', url: 'https://example.test', origin: 'user', ownerWindow: owner });

      expect(manager.getFocusedTab(owner)).toBeNull();
      expect(openPopup()).toEqual({ action: 'deny' });
      tabRegistry.setActive(assetId);
      manager.setFocusedTab(assetId, undefined, undefined, owner);
      expect(openPopup()).toMatchObject({ action: 'allow', outlivesOpener: false });

      const nestedWebContents = Object.assign(new EventEmitter(), { setWindowOpenHandler: vi.fn() });
      const nestedPopup = Object.assign(new EventEmitter(), {
        webContents: nestedWebContents, isDestroyed: () => false, close: vi.fn(), focus: vi.fn(),
      });
      edge.emit('did-create-window', nestedPopup, { url: 'https://login.example.test/', frameName: '', disposition: 'new-window', features: '' });
      const openNested = nestedWebContents.setWindowOpenHandler.mock.calls[0][0];
      expect(openNested({ url: 'https://idp.example.test/', disposition: 'new-window', features: 'width=400,height=500' })).toMatchObject({ action: 'allow' });

      markSyntheticInput(webContents);
      expect(openPopup()).toEqual({ action: 'deny' });
    } finally {
      cleanup();
    }
  });

  it('denies every popup from an agent tab, even when focused and moved to another window', () => {
    const { manager, owner, nextView, cleanup } = setup();
    try {
      const { openPopup } = nextView();
      const { assetId } = tabRegistry.open({ assetId: 'agent-popup-tab', url: 'https://agent.example.test', origin: 'agent', ownerWindow: owner });
      manager.setFocusedTab(assetId, undefined, undefined, owner);
      expect(openPopup({ disposition: 'foreground-tab' })).toEqual({ action: 'deny' });

      const otherWindow = ownerWindow(143);
      expect(manager.moveViewToWindow(assetId, otherWindow as any, { focus: true })).toBe(true);
      expect(tabRegistry.get(assetId)?.origin).toBe('agent');
      expect(manager.getFocusedTab(otherWindow as any)).toBe(assetId);
      expect(openPopup({ disposition: 'new-window', features: 'width=500,height=600' })).toEqual({ action: 'deny' });
    } finally {
      cleanup();
    }
  });

  it('denies plain links from a focused agent tab without routing or foregrounding a window', () => {
    const { manager, owner, nextView, cleanup } = setup();
    const focusedWindow = vi.spyOn(BrowserWindow, 'getFocusedWindow').mockReturnValue(owner);
    windowMocks.openUrlInApp.mockClear();
    (BrowserWindow as any).mockClear();
    try {
      const { openPopup } = nextView();
      const { assetId } = tabRegistry.open({ assetId: 'agent-plain-link-tab', url: 'https://agent.example.test', origin: 'agent', ownerWindow: owner });
      manager.setFocusedTab(assetId, undefined, undefined, owner);
      expect(BrowserWindow.getFocusedWindow()).toBe(owner);
      expect(manager.getFocusedTab(owner)).toBe(assetId);

      for (const disposition of ['foreground-tab', 'background-tab'] as const) {
        expect(openPopup({ url: 'https://plain-link.example.test', disposition, features: '' })).toEqual({ action: 'deny' });
      }

      expect(windowMocks.openUrlInApp).not.toHaveBeenCalled();
      expect(BrowserWindow).not.toHaveBeenCalled();
      for (const window of [owner, ...(BrowserWindow as any).mock.results.map((result: { value: any }) => result.value)]) {
        expect(window.show).not.toHaveBeenCalled();
        expect(window.focus).not.toHaveBeenCalled();
      }
    } finally {
      focusedWindow.mockRestore();
      cleanup();
    }
  });

  it('routes a plain link from a focused user tab exactly once', () => {
    const { manager, owner, nextView, cleanup } = setup();
    const focusedWindow = vi.spyOn(BrowserWindow, 'getFocusedWindow').mockReturnValue(owner);
    windowMocks.openUrlInApp.mockClear();
    try {
      const { openPopup } = nextView();
      const { assetId } = tabRegistry.open({ assetId: 'user-plain-link-tab', url: 'https://user.example.test', origin: 'user', ownerWindow: owner });
      manager.setFocusedTab(assetId, undefined, undefined, owner);
      expect(BrowserWindow.getFocusedWindow()).toBe(owner);
      expect(manager.getFocusedTab(owner)).toBe(assetId);

      for (const disposition of ['foreground-tab', 'background-tab'] as const) {
        windowMocks.openUrlInApp.mockClear();
        expect(openPopup({ url: 'https://plain-link.example.test', disposition, features: '' })).toEqual({ action: 'deny' });
        expect(windowMocks.openUrlInApp).toHaveBeenCalledOnce();
        expect(windowMocks.openUrlInApp).toHaveBeenCalledWith('https://plain-link.example.test');
      }
    } finally {
      focusedWindow.mockRestore();
      cleanup();
    }
  });

  it('requires a trusted human selection before a guest context-menu message can open foreground surfaces', async() => {
    // risk: guest JavaScript can forge a menu action after the native menu was legitimately armed
    const { manager, owner, nextView, cleanup } = setup();
    const focusedWindow = vi.spyOn(BrowserWindow, 'getFocusedWindow').mockReturnValue(owner);
    (BrowserWindow as any).mockClear();
    const ownerContents = { isDestroyed: () => false, send: vi.fn() };
    (owner as any).webContents = ownerContents;
    try {
      const { edge, webContents } = nextView();
      const { assetId } = tabRegistry.open({ assetId: 'human-context-menu-tab', url: 'https://human-context.example.test', origin: 'user', ownerWindow: owner, active: true });
      tabRegistry.setActive(assetId);
      manager.setFocusedTab(assetId, undefined, undefined, owner);
      expect(manager.getWebContents(assetId)).toBe(webContents);
      expect(edge.listenerCount('context-menu')).toBeGreaterThan(0);
      expect(webContents.ipc.listenerCount('browser-tab-view:bridge-event')).toBeGreaterThan(0);
      expect(manager.getFocusedTab(owner)).toBe(assetId);

      const context = {
        x: 24, y: 32, selectionText: '', linkURL: 'https://link.example.test', srcURL: '', mediaType: '', isEditable: false,
        misspelledWord: '', dictionarySuggestions: [],
      };
      const sendPageAction = async(action: string, data: Record<string, unknown> = {}) => {
        webContents.ipc.emit('browser-tab-view:bridge-event', {}, { type: 'context-menu-action', data: { action, ...data } });
        await new Promise<void>(resolve => setImmediate(resolve));
      };
      const armNativeContextMenu = async() => {
        edge.emit('input-event', {}, { type: 'mouseDown', button: 'right', x: context.x, y: context.y });
        edge.emit('context-menu', {}, context);
        expect(webContents.executeJavaScript).toHaveBeenCalled();
        ownerContents.send.mockClear(); // disregard the regular human-input notification from the right-click
        await new Promise<void>(resolve => setImmediate(resolve));
        vi.mocked(webContents.executeJavaScript).mockClear();
      };

      // This is a real, user-selected tab and native right-click, so the menu is genuinely armed.
      await armNativeContextMenu();
      // The guest page tries to substitute actions without a human selecting a menu item.
      await sendPageAction('view-source');
      expect(webContents.executeJavaScript).not.toHaveBeenCalledWith('document.documentElement.outerHTML', true);

      await armNativeContextMenu();
      await sendPageAction('inspect', { x: context.x, y: context.y });
      expect(webContents.inspectElement).not.toHaveBeenCalled();

      await armNativeContextMenu();
      await sendPageAction('open-link-tab', { url: context.linkURL });
      expect(ownerContents.send).not.toHaveBeenCalled();

      // A native left click is the trusted human selection that keeps the actual menu usable.
      await armNativeContextMenu();
      edge.emit('input-event', {}, { type: 'mouseDown', button: 'left', x: context.x + 12, y: context.y + 20 });
      await sendPageAction('open-link-tab', { url: context.linkURL });
      expect(ownerContents.send).toHaveBeenCalledWith('browser-context-menu:ai-action', expect.objectContaining({
        tabId: assetId, action: 'open-link-tab', url: context.linkURL,
      }));
    } finally {
      focusedWindow.mockRestore();
      cleanup();
    }
  });

  it('keeps the base popup path for legacy views without a registry record', () => {
    const { manager, owner, nextView, cleanup } = setup();
    try {
      const { openPopup } = nextView();
      manager.createView('legacy-popup-tab', 'https://legacy.example.test', { x: 0, y: 0, width: 640, height: 480 }, owner);
      manager.setFocusedTab('legacy-popup-tab', undefined, undefined, owner);

      expect(tabRegistry.get('legacy-popup-tab')).toBeNull();
      expect(openPopup()).toMatchObject({ action: 'allow', outlivesOpener: false });
    } finally {
      manager.destroyView('legacy-popup-tab');
      cleanup();
    }
  });

  it('keeps Chrome API create and update from stealing focus in either window for a top-level agent', async() => {
    const { manager, owner, nextView, cleanup } = setup();
    const secondOwner = ownerWindow(144) as unknown as Electron.BrowserWindow;
    const chrome = ChromeApiService.getInstance(manager);
    // Supply the native window without bootstrapping Desktop's window registry.
    let currentOwner = owner;
    const ownerLookup = vi.spyOn(chrome as any, 'ownerWindow').mockImplementation(() => currentOwner);
    const topLevelAgent = TabCaller.fromToolState({ metadata: { threadId: 'top-level-chat', desktopChatVisible: true } });
    try {
      nextView();
      const firstHuman = await chrome.tabs.create({ url: 'https://human-a.test', active: true });
      expect(firstHuman.active).toBe(true);

      currentOwner = secondOwner;
      nextView();
      const secondHuman = await chrome.tabs.create({ url: 'https://human-b.test', active: true });
      expect(secondHuman.active).toBe(true);
      expect(tabRegistry.getActiveAssetId()).toBe(secondHuman.id);
      expect(manager.getFocusedTab(owner)).toBe(firstHuman.id);
      expect(manager.getFocusedTab(secondOwner)).toBe(secondHuman.id);

      nextView();
      const agent = await chrome.tabs.create({ url: 'https://agent.test', active: true }, topLevelAgent);
      expect(agent.active).toBe(false);
      expect(tabRegistry.getActiveAssetId()).toBe(secondHuman.id);
      expect(manager.getFocusedTab(owner)).toBe(firstHuman.id);
      expect(manager.getFocusedTab(secondOwner)).toBe(secondHuman.id);

      expect((await chrome.tabs.update(agent.id, { active: true }, topLevelAgent))?.active).toBe(false);
      expect(tabRegistry.getActiveAssetId()).toBe(secondHuman.id);
      expect(manager.getFocusedTab(owner)).toBe(firstHuman.id);
      expect(manager.getFocusedTab(secondOwner)).toBe(secondHuman.id);

      expect((await chrome.tabs.update(agent.id, { active: true }))?.active).toBe(true);
      expect(tabRegistry.getActiveAssetId()).toBe(agent.id);
      expect(manager.getFocusedTab(owner)).toBe(firstHuman.id);
      expect(manager.getFocusedTab(secondOwner)).toBe(agent.id);

      // The agent owns this tab, but still can't clear it after UI selection.
      await chrome.tabs.update(agent.id, { active: false }, topLevelAgent);
      expect(tabRegistry.getActiveAssetId()).toBe(agent.id);
      expect(manager.getFocusedTab(secondOwner)).toBe(agent.id);

      await chrome.tabs.update(firstHuman.id, { active: true });
      expect(manager.getFocusedTab(owner)).toBe(firstHuman.id);
      const foreground = new TabCaller(topLevelAgent.threadId, undefined, true);
      expect((await chrome.tabs.update(agent.id, { active: true }, foreground))?.active).toBe(true);
      expect(tabRegistry.getActiveAssetId()).toBe(agent.id);
      expect(manager.getFocusedTab(secondOwner)).toBe(agent.id);
    } finally {
      ownerLookup.mockRestore();
      cleanup();
    }
  });

  it('denies window opens on every hidden Chrome API view', async() => {
    const { manager, owner, nextView, cleanup } = setup();
    const chrome = ChromeApiService.getInstance(manager);
    const ownerLookup = vi.spyOn(chrome as any, 'ownerWindow').mockReturnValue(owner);
    try {
      const hiddenView = nextView();
      const hidden = await chrome.tabs.create({ url: 'https://hidden.example.test', hidden: true });

      expect(hidden.hidden).toBe(true);
      expect(hiddenView.openPopup()).toEqual({ action: 'deny' });
      await chrome.tabs.remove(hidden.id);
    } finally {
      ownerLookup.mockRestore();
      cleanup();
    }
  });
});

/** Records native child order like Electron: re-adding an attached view moves it, the last child is on top. */
class OrderedContentView {
  readonly children: unknown[] = [];
  readonly addChildView = vi.fn((view: unknown, index?: number) => {
    this.drop(view);
    if (index === undefined) this.children.push(view);
    else this.children.splice(index, 0, view);
  });

  readonly removeChildView = vi.fn((view: unknown) => this.drop(view));
  top(): unknown { return this.children[this.children.length - 1] }
  private drop(view: unknown): void {
    const at = this.children.indexOf(view);
    if (at >= 0) this.children.splice(at, 1);
  }
}

describe('vault popup stays above the page view', () => {
  const vaultBounds = { x: 400, y: 40, width: 360, height: 420 };

  async function openVaultOverPage() {
    const contentView = new OrderedContentView();
    const owner = { ...ownerWindow(141), contentView, setContentProtection: vi.fn(), getBounds: () => ({ x: 0 }) };
    const page = new CaptureEdge();
    const manager: BrowserTabViewManager = Reflect.construct(BrowserTabViewManager as any, [
      new AgentViewportPolicy(), new AgentScreenshotCapture(), new ParkedViewportEmulation(),
    ]);
    (manager as any).views.set('page', page.view);
    (manager as any).owners.set('page', owner);
    manager.setBounds('page', pane, owner as any);
    manager.setFocusedTab('page', undefined, undefined, owner as any);

    const vault = new VaultViewManager() as any;
    const vaultView = { setBounds: vi.fn(), webContents: {
      loadURL: vi.fn().mockResolvedValue(undefined), isDestroyed: () => false, close: vi.fn(), on: vi.fn(),
      insertCSS: vi.fn().mockResolvedValue('k'), removeInsertedCSS: vi.fn().mockResolvedValue(undefined),
    } };
    vault.createView = vi.fn().mockResolvedValue({ view: vaultView, session: { clearStorageData: vi.fn(() => Promise.resolve()) } });
    manager.overlays.add(vault);
    const reservation = vault.reserve(owner, 'popup-owner');
    await expect(vault.show(reservation, owner, 'https://vault.test/vault/popup.html', vaultBounds)).resolves.toBe(true);
    expect(contentView.top()).toBe(vaultView);
    return { manager, owner, page, vault, vaultView, contentView };
  }

  it('keeps the open vault view on top when an agent creates a background tab', async() => {
    // risk: the human's vault popup is hidden behind the page, so it never appears
    const { manager, owner, page, vaultView, contentView } = await openVaultOverPage();
    const agentTab = new CaptureEdge();
    const webContents = { ...agentTab.contents, session: {}, ipc: new EventEmitter(), setWindowOpenHandler: vi.fn(), loadURL: vi.fn(async() => {}) };
    vi.mocked(WebContentsView).mockImplementationOnce(() => ({ ...agentTab.view, webContents }) as unknown as Electron.WebContentsView);
    vi.spyOn(manager as any, 'ensureSession').mockReturnValue(webContents.session);
    try {
      manager.createView('agent-bg', 'about:blank', pane, owner as any, laptop);
      expect(contentView.children).toContain(page.view);
      expect(contentView.top()).toBe(vaultView);
    } finally {
      manager.beginShutdown();
    }
  });

  it('keeps the open vault view on top when the focused page is resized', async() => {
    // risk: the human's vault popup is hidden behind the page, so it never appears
    const { manager, owner, vaultView, contentView } = await openVaultOverPage();
    manager.setBounds('page', { ...pane, width: pane.width + 1 }, owner as any);
    expect(contentView.top()).toBe(vaultView);
  });

  it('keeps the open vault view on top after wedge recovery re-attaches the page', async() => {
    // risk: the human's vault popup is hidden behind the page, so it never appears
    const { manager, page, vaultView, contentView } = await openVaultOverPage();
    await (manager as any).recoverWedgedView('page', 'test');
    expect(contentView.children).toContain(page.view);
    expect(contentView.top()).toBe(vaultView);
  });

  it('does not re-attach the vault view after the popup closes', async() => {
    // risk: a closed vault popup must not reappear over the page
    const { manager, owner, page, vault, vaultView, contentView } = await openVaultOverPage();
    expect(vault.hide('popup-owner', owner)).toBe(true);
    manager.setBounds('page', { ...pane, width: pane.width + 2 }, owner as any);
    expect(contentView.children).not.toContain(vaultView);
    expect(contentView.top()).toBe(page.view);
    vault.destroy();
  });
});

describe('wedged-view recovery focus restoration', () => {
  it.each([false, true])('restores webContents keyboard focus only when it had focus (%s)', async(hadFocus) => {
    // risk: a background tab recovery steals keyboard focus from the human's current app
    const edge = new CaptureEdge();
    (edge.contents as any).isFocused = vi.fn(() => hadFocus);
    (edge.contents as any).focus = vi.fn();
    const { manager } = fixture(true, 1, laptop, edge);

    await (manager as any).recoverWedgedView('tab', 'test');

    expect((edge.contents as any).focus).toHaveBeenCalledTimes(hadFocus ? 1 : 0);
  });
});

describe('agent-origin native browser surfaces', () => {
  function useRegistryManager(manager: any) {
    const previous = (BrowserTabViewManager as any).instance;
    (BrowserTabViewManager as any).instance = manager;
    return () => { (BrowserTabViewManager as any).instance = previous; };
  }

  it('denies undecided agent permissions across windows while preserving the human prompt path', async() => {
    // risk: an agent-selected tab in window B can raise a native sheet over the human's window A
    vi.mocked(dialog.showMessageBox).mockReset().mockResolvedValue({ response: 1 } as any);
    const restoreGetPath = vi.spyOn(app, 'getPath').mockImplementation(() => { throw new Error('no persisted permissions in this test'); });
    const humanWindow = ownerWindow(501);
    const agentOwner = ownerWindow(502);
    const manager = Object.create(BrowserTabViewManager.prototype) as any;
    manager.createView = vi.fn();
    manager.destroyView = vi.fn();
    manager.views = new Map();
    manager.owners = new Map();
    manager.focusedTabIds = new Map();
    manager.activeAgentWindow = () => humanWindow;
    const restore = useRegistryManager(manager);
    const agentId = `native-permission-agent-${ Date.now() }`;
    const humanId = `${ agentId }-human`;
    const handlers: Record<string, (handler: (...args: any[]) => void) => void> = {};
    const permissionSession = {
      setPermissionCheckHandler: (handler: (...args: any[]) => void) => { handlers.check = handler; },
      setPermissionRequestHandler: (handler: (...args: any[]) => void) => { handlers.request = handler; },
    };
    try {
      tabRegistry.open({ assetId: agentId, url: 'https://agent-permission.example', origin: 'agent', ownerWindow: agentOwner, active: false });
      const agentContents = { getURL: () => 'https://agent-permission.example/' };
      manager.views.set(agentId, { webContents: agentContents });
      manager.owners.set(agentId, agentOwner);
      manager.focusedTabIds.set(agentOwner.id, agentId);
      (manager as any).installPermissionPolicy(permissionSession);

      const agentDecision = vi.fn();
      handlers.request(agentContents, 'geolocation', agentDecision, { requestingUrl: 'https://agent-permission.example/' });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(agentDecision).toHaveBeenCalledWith(false);
      expect(dialog.showMessageBox).not.toHaveBeenCalled();

      tabRegistry.open({ assetId: humanId, url: 'https://human-permission.example', origin: 'user', ownerWindow: agentOwner, active: false });
      const humanContents = { getURL: () => 'https://human-permission.example/' };
      manager.views.set(humanId, { webContents: humanContents });
      manager.owners.set(humanId, agentOwner);
      manager.focusedTabIds.set(agentOwner.id, humanId);
      const humanDecision = vi.fn();
      handlers.request(humanContents, 'geolocation', humanDecision, { requestingUrl: 'https://human-permission.example/' });
      await new Promise(resolve => setTimeout(resolve, 0));
      expect(dialog.showMessageBox).toHaveBeenCalledWith(humanWindow, expect.objectContaining({ buttons: ['Block', 'Allow'] }));
      expect(humanDecision).toHaveBeenCalledWith(true);
    } finally {
      tabRegistry.close(agentId);
      tabRegistry.close(humanId);
      restore();
      restoreGetPath.mockRestore();
    }
  });

  it('disables JavaScript dialogs before agent views load and keeps human views enabled', () => {
    // risk: page alert/confirm/prompt can interrupt the human even when an agent tab never opens a window
    const previous = (BrowserTabViewManager as any).instance;
    const owner = ownerWindow(503);
    const browserSession = {};
    const options: any[] = [];
    const manager = Object.create(BrowserTabViewManager.prototype) as any;
    manager.views = new Map();
    manager.owners = new Map();
    manager.focusedTabIds = new Map();
    manager.trackedOwnerWindowIds = new Set();
    manager.awaitingOwnerBounds = new Set();
    manager.transferringTabs = new Set();
    manager.latestBounds = new Map();
    manager.viewHealth = new Map();
    manager.lastActiveAt = new Map();
    manager.retryTimers = new Map();
    manager.sleepingTabs = new Set();
    manager.captureBounds = new WeakMap();
    manager.appliedPlacement = new WeakMap();
    manager.faviconUrls = new Map();
    manager.pendingCredentials = new Map();
    manager.viewCreatedListeners = new Set();
    manager.agentViewports = new AgentViewportPolicy();
    manager.parkedEmulation = { track: vi.fn(), apply: vi.fn() };
    manager.ensureSession = () => browserSession;
    manager.activeAgentWindow = () => owner;
    manager.attachListeners = vi.fn();
    manager.startHealthMonitor = vi.fn();
    manager.trackOwnerWindow = vi.fn();
    manager.reconcileVisibility = vi.fn();
    manager.destroyView = vi.fn();
    manager.newViewHealth = () => ({ captureFailures: 0, stuckScrolls: 0, probeInFlight: false, recovering: false, lastRecoveryAt: 0, recoveryStage: null });
    vi.mocked(WebContentsView).mockReset().mockImplementation((viewOptions: any) => {
      options.push(viewOptions);
      return {
        webContents: {
          session: browserSession,
          setBackgroundThrottling: vi.fn(),
          on: vi.fn(),
          loadURL: vi.fn().mockResolvedValue(undefined),
        },
        setBounds: vi.fn(),
      } as any;
    });
    const restore = useRegistryManager(manager);
    const baseId = `native-dialogs-${ Date.now() }`;
    const agentId = `${ baseId }-agent`;
    const humanId = `${ baseId }-human`;
    try {
      tabRegistry.open({ assetId: agentId, url: 'https://agent-dialog.example', origin: 'agent', ownerWindow: owner, bounds: { x: 0, y: 0, width: 640, height: 480 }, active: false });
      tabRegistry.open({ assetId: humanId, url: 'https://human-dialog.example', origin: 'user', ownerWindow: owner, bounds: { x: 0, y: 0, width: 640, height: 480 }, active: false });
      expect(options.map(option => option.webPreferences.disableDialogs)).toEqual([true, false]);
    } finally {
      tabRegistry.close(agentId);
      tabRegistry.close(humanId);
      restore();
      vi.mocked(WebContentsView).mockReset();
    }
  });

  it('disables JavaScript dialogs when ChromeApiService constructs a hidden view', async() => {
    // risk: a hidden agent tab can otherwise block the browser session with a page modal
    const options: any[] = [];
    const contents: any = {
      session: undefined,
      once: vi.fn(),
      setWindowOpenHandler: vi.fn(),
      loadURL: vi.fn().mockResolvedValue(undefined),
      close: vi.fn(),
      getURL: () => 'https://hidden-dialog.example/',
      getTitle: () => 'Hidden tab',
      isLoading: () => false,
    };
    vi.mocked(WebContentsView).mockReset().mockImplementation((viewOptions: any) => {
      options.push(viewOptions);
      return { webContents: { ...contents, session: viewOptions.webPreferences.session } } as any;
    });
    const service = Reflect.construct(ChromeApiService as any, [
      { getWebRequestFixer: () => new EventEmitter() },
      { prepare: vi.fn(), detach: vi.fn() },
    ]) as any;
    service.ownerWindow = () => null;
    service.attachWebNavigationListeners = vi.fn();
    service.buildTabInfo = vi.fn().mockResolvedValue({ id: 'hidden-tab', url: 'https://hidden-dialog.example/' });
    try {
      await service.tabs.create({ url: 'https://hidden-dialog.example/', hidden: true });
      expect(options[0].webPreferences.disableDialogs).toBe(true);
    } finally {
      vi.mocked(WebContentsView).mockReset();
    }
  });

  it('cancels agent and hidden page downloads without changing human tab downloads', () => {
    // risk: attachment navigation on an agent page can trigger Electron's native Save dialog
    vi.mocked(BrowserWindow.fromWebContents).mockReturnValue(null);
    const manager = Object.create(BrowserTabViewManager.prototype) as any;
    manager.createView = vi.fn();
    manager.destroyView = vi.fn();
    manager.views = new Map();
    const restore = useRegistryManager(manager);
    const baseId = `native-download-${ Date.now() }`;
    const agentId = `${ baseId }-agent`;
    const humanId = `${ baseId }-human`;
    const agentContents = { id: 901 };
    const humanContents = { id: 902 };
    try {
      tabRegistry.open({ assetId: agentId, url: 'https://agent-download.example', origin: 'agent', active: false });
      tabRegistry.open({ assetId: humanId, url: 'https://human-download.example', origin: 'user', active: false });
      manager.views.set(agentId, { webContents: agentContents });
      manager.views.set(humanId, { webContents: humanContents });

      const agentEvent = { preventDefault: vi.fn() };
      const agentItem = { cancel: vi.fn() };
      manager.handleWillDownload(agentEvent, agentItem, agentContents);
      expect(agentEvent.preventDefault).toHaveBeenCalledOnce();
      expect(agentItem.cancel).toHaveBeenCalledOnce();

      const hiddenEvent = { preventDefault: vi.fn() };
      const hiddenItem = { cancel: vi.fn() };
      manager.handleWillDownload(hiddenEvent, hiddenItem, { id: 903 });
      expect(hiddenEvent.preventDefault).toHaveBeenCalledOnce();
      expect(hiddenItem.cancel).toHaveBeenCalledOnce();

      const humanEvent = { preventDefault: vi.fn() };
      const humanItem = { cancel: vi.fn() };
      manager.handleWillDownload(humanEvent, humanItem, humanContents);
      expect(humanEvent.preventDefault).not.toHaveBeenCalled();
      expect(humanItem.cancel).not.toHaveBeenCalled();

      const explicitApiEvent = { preventDefault: vi.fn() };
      const explicitApiItem = { cancel: vi.fn() };
      manager.handleWillDownload(explicitApiEvent, explicitApiItem, null);
      expect(explicitApiEvent.preventDefault).not.toHaveBeenCalled();
      expect(explicitApiItem.cancel).not.toHaveBeenCalled();
    } finally {
      tabRegistry.close(agentId);
      tabRegistry.close(humanId);
      restore();
    }
  });

  it('cancels Chrome API downloads without a save path and keeps explicit-path downloads noninteractive', async() => {
    // risk: agent chrome.downloads.download without a filename can enter the native Save dialog
    const downloadSession = new EventEmitter() as any;
    downloadSession.downloadURL = vi.fn();
    vi.mocked(session.fromPartition).mockReset().mockReturnValue(downloadSession);
    const service = Reflect.construct(ChromeApiService as any, [
      { getWebRequestFixer: () => new EventEmitter() },
      { prepare: vi.fn(), detach: vi.fn() },
    ]) as any;
    const makeDownload = (url: string) => ({
      getURL: () => url,
      getURLChain: () => [url],
      getTotalBytes: () => 12,
      getFilename: () => 'payload.bin',
      getReceivedBytes: () => 12,
      setSavePath: vi.fn(),
      cancel: vi.fn(),
      on: vi.fn(),
      once: vi.fn(),
    });
    try {
      const explicitUrl = 'https://agent-download.example/explicit.bin';
      await service.downloads.download({ url: explicitUrl, filename: '/tmp/agent-explicit.bin' });
      const explicitEvent = { preventDefault: vi.fn() };
      const explicitItem = makeDownload(explicitUrl);
      downloadSession.emit('will-download', explicitEvent, explicitItem, null);
      expect(explicitEvent.preventDefault).not.toHaveBeenCalled();
      expect(explicitItem.setSavePath).toHaveBeenCalledWith('/tmp/agent-explicit.bin');

      const implicitUrl = 'https://agent-download.example/implicit.bin';
      await service.downloads.download({ url: implicitUrl });
      const implicitEvent = { preventDefault: vi.fn() };
      const implicitItem = makeDownload(implicitUrl);
      downloadSession.emit('will-download', implicitEvent, implicitItem, null);
      expect(implicitEvent.preventDefault).toHaveBeenCalledOnce();
      expect(implicitItem.cancel).toHaveBeenCalledOnce();
    } finally {
      vi.mocked(session.fromPartition).mockReset();
    }
  });

});
