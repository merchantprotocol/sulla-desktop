// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { WebContentsView } from 'electron';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

vi.mock('./vaultPermissionPolicy', () => ({ VaultPermissionPolicy: class { } }));
vi.mock('@pkg/main/vaultTls', () => ({ configureVaultPinnedSession: vi.fn(), VAULT_HTTPS_ORIGIN: 'https://vault.test' }));
vi.mock('electron', () => {
  // window/index.ts registers app.on('before-quit') at module load, so the import chain needs app.
  const app = { on: () => {}, off: () => {}, getPath: () => '/tmp', quit: () => {}, isPackaged: false, dock: undefined };
  return {
    default: { app, screen: { getDisplayMatching: (b: { x: number }) => ({ scaleFactor: b.x > 0 ? 2 : 1 }) }, BrowserWindow: { fromWebContents: () => null } },
    app,
    BrowserWindow: { fromWebContents: () => null },
    WebContentsView: vi.fn(),
  };
});

import { BrowserTabCdpIpc } from '../main/startup/BrowserTabCdpIpc';
import { AgentScreenshotCapture, type CaptureOptions, type CaptureOverlays } from '../main/browserTabs/AgentScreenshotCapture';
import { GuestBridge } from '../main/browserTabs/GuestBridge';
import { AgentViewportPolicy } from '../main/browserTabs/AgentViewportPolicy';
import { ParkedViewportEmulation } from '../main/browserTabs/ParkedViewportEmulation';
import { CredentialFilledDocumentGuard } from '../main/browserTabs/CredentialFilledDocumentGuard';
import { ScreenshotFieldRedaction } from '../main/browserTabs/ScreenshotFieldRedaction';
import { ChromeApiService } from '../main/chromeApi/ChromeApiService';
import { HiddenTabLayout } from '../main/chromeApi/HiddenTabLayout';
import { BrowserTabViewManager } from './browserTabViewManager';
import { VaultViewManager } from './vaultViewManager';
import { WindowOverlayLayers } from './WindowOverlayLayers';

const ownerWindow = (id: number) => ({
  id,
  isDestroyed: () => false,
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
  private nextInsertedCssKey = 0;
  readonly insertedCss = new Map<string, string>();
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
  readonly insertCSS = vi.fn(async(css: string) => {
    const key = `capture-edge-css-${ ++this.nextInsertedCssKey }`;
    this.insertedCss.set(key, css);
    return key;
  });
  readonly removeInsertedCSS = vi.fn(async(key: string) => { this.insertedCss.delete(key) });
  /** Field-mask verification: no field still paints once the mask is in. */
  readonly executeJavaScriptInIsolatedWorld = vi.fn(async() => 0);
  readonly contents = {
    debugger: this, isDestroyed: () => this.destroyed, isCrashed: () => this.crashed,
    isLoadingMainFrame: () => false, getURL: () => this.live ? 'about:blank' : '', getOSProcessId: () => 42,
    executeJavaScript: this.executeJavaScript,
    executeJavaScriptInIsolatedWorld: this.executeJavaScriptInIsolatedWorld,
    insertCSS: this.insertCSS,
    removeInsertedCSS: this.removeInsertedCSS,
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
  const screenshotFieldRedaction = new ScreenshotFieldRedaction({ warn: vi.fn() });
  const manager: BrowserTabViewManager = Reflect.construct(BrowserTabViewManager as any,
    [new AgentViewportPolicy(), service, new ParkedViewportEmulation(), screenshotFieldRedaction]);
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
    service.capture(wc, once => manager.beginTabCapture('tab', wc, once),
      screenshotFieldRedaction.forWebContents(wc, () => false), options, overlays);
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
      new AgentViewportPolicy(), new AgentScreenshotCapture(), new ParkedViewportEmulation(), new ScreenshotFieldRedaction({ warn: vi.fn() }),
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
    const redaction = new ScreenshotFieldRedaction({ warn: vi.fn() });
    const captureHidden = () => service.capture(wc, once => manager.beginHiddenCapture(edge.view as any, owner as any, once),
      redaction.forWebContents(wc, () => false), { viewport: phone });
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
      new AgentViewportPolicy(), new AgentScreenshotCapture(), new ParkedViewportEmulation(), new ScreenshotFieldRedaction({ warn: vi.fn() }),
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
      new AgentViewportPolicy(), new AgentScreenshotCapture(), new ParkedViewportEmulation(), new ScreenshotFieldRedaction({ warn: vi.fn() }),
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

class ScreenshotDebugger extends EventEmitter {
  private attached = false;
  readonly insertedCssAtCapture: Array<Array<{ key: string; css: string }>> = [];
  readonly fieldSelectorsAtCapture: string[][] = [];
  private captureGate: Promise<void> | null = null;
  private signalCaptureStarted: (() => void) | null = null;

  blockNextCapture(): { started: Promise<void>; release: () => void } {
    let release!: () => void;
    const started = new Promise<void>(resolve => { this.signalCaptureStarted = resolve });
    this.captureGate = new Promise<void>(resolve => { release = resolve });
    return { started, release };
  }

  constructor(private readonly contents: ScreenshotWebContents) { super() }

  isAttached(): boolean { return this.attached }
  attach(): void { this.attached = true }
  detach(): void { this.attached = false; this.emit('detach') }

  async sendCommand(name: string): Promise<unknown> {
    if (name === 'Page.getLayoutMetrics') return {
      cssContentSize: { height: 600 }, cssVisualViewport: { pageX: 0, pageY: 0 },
    };
    if (name === 'Page.captureScreenshot') {
      this.signalCaptureStarted?.();
      this.signalCaptureStarted = null;
      if (this.captureGate) {
        const gate = this.captureGate;
        this.captureGate = null;
        await gate;
      }
      this.insertedCssAtCapture.push(Array.from(this.contents.insertedCss, ([key, css]) => ({ key, css })));
      this.fieldSelectorsAtCapture.push([
        ...Array.from(this.contents.insertedCss.values(), css => css.includes('textarea')
          ? 'input, textarea, select'
          : 'input[type="password"], input[data-sulla-password-field]'),
      ]);
      return { data: 'encoded' };
    }
    throw new Error(`Disallowed screenshot command: ${ name }`);
  }
}

class ScreenshotWebContents extends EventEmitter {
  readonly insertedCss = new Map<string, string>();
  private readonly insertedCssOrigins = new Map<string, 'author' | 'user'>();
  readonly debugger = new ScreenshotDebugger(this);
  neverResolveCssInsertion = false;
  rejectNextCssInsertion = false;
  rejectNextCssRemoval = false;
  neverResolveNextCssRemoval = false;
  /** Fields the page still paints after the mask is applied (page rules can outrank it). */
  unmaskedFieldsAfterMask = 0;
  /** Set once the capture placement (agent viewport) is in effect. */
  placed = false;
  /** A page rule that only wins at the capture viewport, e.g. past a responsive breakpoint. */
  leaksAtCaptureViewport = false;
  private nextCssKey = 0;

  readonly executeJavaScriptInIsolatedWorld = vi.fn((_worldId: number, _scripts: Array<{ code: string }>): Promise<unknown> =>
    Promise.resolve(this.insertedCss.size === 0 ? 1 : this.placed && this.leaksAtCaptureViewport ? 1 : this.unmaskedFieldsAfterMask));

  isDestroyed(): boolean { return false }

  readonly insertCSS = vi.fn((css: string, _options?: { cssOrigin?: 'author' | 'user' }): Promise<string> => {
    if (this.neverResolveCssInsertion) return new Promise<string>(() => {});
    if (this.rejectNextCssInsertion) {
      this.rejectNextCssInsertion = false;
      return Promise.reject(new Error('synthetic insertCSS failure'));
    }
    const key = `inserted-css-${ ++this.nextCssKey }`;
    this.insertedCss.set(key, css);
    this.insertedCssOrigins.set(key, _options?.cssOrigin ?? 'author');
    return Promise.resolve(key);
  });

  readonly removeInsertedCSS = vi.fn((key: string): Promise<void> => {
    if (this.rejectNextCssRemoval) {
      this.rejectNextCssRemoval = false;
      return Promise.reject(new Error('synthetic removeInsertedCSS failure'));
    }
    if (this.neverResolveNextCssRemoval) {
      this.neverResolveNextCssRemoval = false;
      return new Promise<void>(() => {});
    }
    // Electron 40 removes with Chromium's default author origin only: a
    // user-origin sheet stays installed and the call still resolves.
    if ((this.insertedCssOrigins.get(key) ?? 'author') === 'author') this.insertedCss.delete(key);
    return Promise.resolve();
  });

  readonly executeJavaScript = vi.fn((code: string): Promise<unknown> => {
    if (code.includes('window.innerWidth')) return Promise.resolve({ width: 800, height: 600 });
    throw new Error(`Unexpected page script: ${ code }`);
  });
}

function createScreenshotBridge(contents: ScreenshotWebContents): GuestBridge {
  const begin = () => {
    contents.placed = true;
    return { resized: false, displayDpr: 1, assertCurrent: () => {}, release: () => { contents.placed = false } };
  };
  return new GuestBridge(contents as any, 'screenshot-test', new AgentScreenshotCapture(), begin as any,
    new ScreenshotFieldRedaction({ warn: vi.fn() }));
}

function createHiddenScreenshotService(contents: ScreenshotWebContents): { chrome: ChromeApiService; logger: { warn: ReturnType<typeof vi.fn> } } {
  const owner = { isDestroyed: () => false };
  const view = { webContents: contents };
  const logger = { warn: vi.fn() };
  const manager = {
    agentScreenshots: new AgentScreenshotCapture(),
    beginHiddenCapture: () => ({ resized: false, displayDpr: 1, assertCurrent: () => {}, release: () => {} }),
  };
  const service = Object.create(ChromeApiService.prototype) as any;
  service.hiddenViews = new Map([['hidden-screenshot-test', view]]);
  service.hiddenTabOperationTails = new Map();
  service.hiddenLayout = {
    owner: () => owner,
    whileAwake: (_wc: unknown, operation: () => unknown) => operation(),
    prepare: vi.fn(),
    detach: vi.fn(),
  };
  service.tabViewManager = manager;
  service.screenshotFieldRedaction = new ScreenshotFieldRedaction(logger);
  return { chrome: service as ChromeApiService, logger };
}

describe('agent screenshot field redaction', () => {
  it('keeps exactly one native mask active for every serialized concurrent capture', async() => {
    const contents = new ScreenshotWebContents();
    const bridge = createScreenshotBridge(contents);

    await Promise.all(Array.from({ length: 3 }, () => bridge.captureScreenshot()));

    expect(contents.debugger.insertedCssAtCapture).toHaveLength(3);
    expect(contents.debugger.insertedCssAtCapture.map(active => active.length)).toEqual([1, 1, 1]);
    const keys = contents.debugger.insertedCssAtCapture.flat().map(style => style.key);
    expect(new Set(keys).size).toBe(3);
    expect(contents.insertCSS.mock.calls.map(([, options]) => options)).toEqual([
      { cssOrigin: 'author' }, { cssOrigin: 'author' }, { cssOrigin: 'author' },
    ]);
    expect(contents.insertedCss.size).toBe(0);
  });

  it('bounds a never-resolving insertCSS and never captures without the mask', async() => {
    vi.useFakeTimers();
    try {
      const contents = new ScreenshotWebContents();
      contents.neverResolveCssInsertion = true;
      const bridge = createScreenshotBridge(contents);
      const startedAt = Date.now();
      let settled = false;
      let failure: unknown;
      const pending = bridge.captureScreenshot().then(() => { settled = true }, error => {
        settled = true;
        failure = error;
      });

      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(10_001);

      expect(settled).toBe(true);
      expect(Date.now() - startedAt).toBeLessThan(15_000);
      expect(failure).toMatchObject({ message: 'Timed out capturing browser viewport' });
      expect(contents.debugger.insertedCssAtCapture).toEqual([]);
      if (settled) await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it('fails closed when native field-redaction insertion rejects', async() => {
    const contents = new ScreenshotWebContents();
    contents.rejectNextCssInsertion = true;
    const bridge = createScreenshotBridge(contents);

    await expect(bridge.captureScreenshot()).rejects.toThrow('Browser screenshot field redaction is unavailable.');
    expect(contents.debugger.insertedCssAtCapture).toEqual([]);
  });

  it('masks every concurrent hidden-tab capture at capture time', async() => {
    const contents = new ScreenshotWebContents();
    const { chrome } = createHiddenScreenshotService(contents);

    await Promise.all([
      chrome.captureHiddenTabScreenshot('hidden-screenshot-test'),
      chrome.captureHiddenTabScreenshot('hidden-screenshot-test'),
    ]);

    expect(contents.debugger.insertedCssAtCapture).toHaveLength(2);
    for (const active of contents.debugger.insertedCssAtCapture) {
      expect(active).toHaveLength(1);
      expect(active[0].css).toContain('input[type="password"], input[data-sulla-password-field]');
    }
    expect(contents.insertedCss.size).toBe(0);
  });

  it('uses the credential-filled scope at the queued capture apply time', async() => {
    const contents = new ScreenshotWebContents();
    const bridge = createScreenshotBridge(contents);
    const firstCapture = contents.debugger.blockNextCapture();
    const first = bridge.captureScreenshot();
    await firstCapture.started;

    const queued = bridge.captureScreenshot();
    bridge.markCredentialFilledDocument();
    firstCapture.release();
    await Promise.all([first, queued]);

    expect(contents.debugger.fieldSelectorsAtCapture).toEqual([
      ['input[type="password"], input[data-sulla-password-field]'],
      ['input, textarea, select'],
    ]);
  });

  it('keeps a foreign insertedCSS key while each GuestBridge capture owns one mask key', async() => {
    const contents = new ScreenshotWebContents();
    contents.insertedCss.set('foreign-style-key', '.foreign { color: red }');
    const bridge = createScreenshotBridge(contents);

    await Promise.all(Array.from({ length: 3 }, () => bridge.captureScreenshot()));

    expect(contents.debugger.insertedCssAtCapture).toHaveLength(3);
    const ownKeys = new Set<string>();
    for (const active of contents.debugger.insertedCssAtCapture) {
      expect(active).toHaveLength(2);
      expect(active.map(style => style.key)).toContain('foreign-style-key');
      expect(active.map(style => style.css).some(css => css.includes('input[type="password"]'))).toBe(true);
      ownKeys.add(active.find(style => style.key !== 'foreign-style-key')!.key);
    }
    expect(ownKeys.size).toBe(3);
    expect(Array.from(contents.insertedCss.keys())).toEqual(['foreign-style-key']);
  });

  it('rejects a never-resolving native CSS insertion at the capture deadline without taking a screenshot', async() => {
    vi.useFakeTimers();
    try {
      const contents = new ScreenshotWebContents();
      contents.neverResolveCssInsertion = true;
      const { chrome } = createHiddenScreenshotService(contents);
      let settled = false;
      let failure: unknown;
      const pending = chrome.captureHiddenTabScreenshot('hidden-screenshot-test').then(() => { settled = true }, error => {
        settled = true;
        failure = error;
      });

      await vi.advanceTimersByTimeAsync(0);
      await vi.advanceTimersByTimeAsync(10_001);

      expect(settled).toBe(true);
      expect(failure).toMatchObject({ message: 'Timed out capturing browser viewport' });
      expect(contents.debugger.insertedCssAtCapture).toEqual([]);
      await pending;
    } finally {
      vi.useRealTimers();
    }
  });

  it('retries a rejected insertedCSS removal on the next capture', async() => {
    const contents = new ScreenshotWebContents();
    contents.rejectNextCssRemoval = true;
    const { chrome, logger } = createHiddenScreenshotService(contents);

    await chrome.captureHiddenTabScreenshot('hidden-screenshot-test');
    const firstKey = contents.debugger.insertedCssAtCapture[0]?.[0]?.key;
    await chrome.captureHiddenTabScreenshot('hidden-screenshot-test');

    expect(firstKey).toBeDefined();
    expect(contents.removeInsertedCSS.mock.calls.filter(([key]) => key === firstKey)).toHaveLength(2);
    expect(contents.insertedCss.size).toBe(0);
    expect(contents.debugger.insertedCssAtCapture[0].some(style => style.key === firstKey)).toBe(true);
    expect(contents.debugger.insertedCssAtCapture[1].some(style => style.key === firstKey)).toBe(false);
    expect(logger.warn).toHaveBeenCalledOnce();
  });

  it('refuses to capture when a page rule still paints a field after masking', async() => {
    const contents = new ScreenshotWebContents();
    contents.unmaskedFieldsAfterMask = 1;
    const bridge = createScreenshotBridge(contents);

    await expect(bridge.captureScreenshot()).rejects.toThrow('Browser screenshot field redaction is unavailable.');
    expect(contents.debugger.insertedCssAtCapture).toEqual([]);
    expect(contents.insertedCss.size).toBe(0);
  });

  it('verifies the mask at the capture viewport, not only where it was installed', async() => {
    const contents = new ScreenshotWebContents();
    contents.leaksAtCaptureViewport = true;
    const bridge = createScreenshotBridge(contents);

    await expect(bridge.captureScreenshot()).rejects.toThrow('Browser screenshot field redaction is unavailable.');
    expect(contents.debugger.insertedCssAtCapture).toEqual([]);
    expect(contents.insertedCss.size).toBe(0);
  });

  it('retries a removal that never settles on the next capture', async() => {
    vi.useFakeTimers();
    try {
      const contents = new ScreenshotWebContents();
      contents.neverResolveNextCssRemoval = true;
      const { chrome } = createHiddenScreenshotService(contents);

      const first = chrome.captureHiddenTabScreenshot('hidden-screenshot-test').catch(error => error);
      await vi.advanceTimersByTimeAsync(1_001);
      await first;
      const firstKey = contents.debugger.insertedCssAtCapture[0]?.[0]?.key;
      expect(firstKey).toBeDefined();
      expect(contents.insertedCss.has(firstKey!)).toBe(true);

      await chrome.captureHiddenTabScreenshot('hidden-screenshot-test');

      expect(contents.removeInsertedCSS.mock.calls.filter(([key]) => key === firstKey)).toHaveLength(2);
      expect(contents.insertedCss.size).toBe(0);
    } finally {
      vi.useRealTimers();
    }
  });
});
