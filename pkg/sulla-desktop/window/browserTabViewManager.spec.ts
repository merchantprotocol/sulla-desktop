// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { EventEmitter } from 'node:events';

import { clipboard, session, WebContentsView } from 'electron';
import fc from 'fast-check';
import { describe, expect, it, vi } from 'vitest';

const loginStorage = vi.hoisted(() => ({
  initialize: vi.fn(),
  setFormValues: vi.fn(),
  setAccountLabel: vi.fn(),
  setConnectionStatus: vi.fn(),
  getAccounts: vi.fn(),
  getIntegrationValue: vi.fn(),
}));
vi.mock('@pkg/agent/services/IntegrationService', () => ({ getIntegrationService: () => loginStorage }));

vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: (sender: { owner?: unknown }) => sender.owner ?? null }));
vi.mock('@pkg/main/eventLoopLagMonitor', () => ({ eventLoopLagMonitor: { start: vi.fn() } }));
vi.mock('./vaultPermissionPolicy', () => ({ VaultPermissionPolicy: class { } }));
vi.mock('@pkg/main/vaultTls', () => ({ configureVaultPinnedSession: vi.fn(), VAULT_HTTPS_ORIGIN: 'https://vault.test' }));
vi.mock('@pkg/window', async(importOriginal) => ({
  ...await importOriginal<typeof import('@pkg/window')>(),
  openUrlInApp: vi.fn(),
}));
vi.mock('electron', () => {
  // window/index.ts registers app.on('before-quit') at module load, so the import chain needs app.
  const app = { on: () => {}, off: () => {}, getPath: () => '/tmp', quit: () => {}, isPackaged: false, dock: undefined };
  const BrowserWindow = { fromWebContents: () => null, getFocusedWindow: () => null };
  return {
    default: { app, screen: { getDisplayMatching: (b: { x: number }) => ({ scaleFactor: b.x > 0 ? 2 : 1 }) }, BrowserWindow },
    app,
    BrowserWindow,
    session: { fromPartition: vi.fn() },
    WebContentsView: vi.fn(),
    clipboard: { writeText: vi.fn() },
  };
});

import { BrowserTabViewIpc } from '../main/startup/BrowserTabViewIpc';
import { BrowserTabCdpIpc } from '../main/startup/BrowserTabCdpIpc';
import { AgentScreenshotCapture, type CaptureOptions, type CaptureOverlays } from '../main/browserTabs/AgentScreenshotCapture';
import { AgentViewportPolicy } from '../main/browserTabs/AgentViewportPolicy';
import { ParkedViewportEmulation } from '../main/browserTabs/ParkedViewportEmulation';
import { CredentialFilledWindowProtection } from '../main/browserTabs/CredentialFilledWindowProtection';
import { CredentialFilledDocumentGuard } from '../main/browserTabs/CredentialFilledDocumentGuard';
import { markSyntheticInput } from '../main/browserTabs/syntheticInput';
import { TabCaller } from '../main/browserTabs/TabCaller';
import { tabRegistry } from '../main/browserTabs/TabRegistry';
import { ChromeApiService } from '../main/chromeApi/ChromeApiService';
import { HiddenTabLayout } from '../main/chromeApi/HiddenTabLayout';
import { BrowserTabViewManager } from './browserTabViewManager';
import { VaultViewManager } from './vaultViewManager';
import { WindowOverlayLayers } from './WindowOverlayLayers';
import Logging from '@pkg/utils/logging';
import { openUrlInApp } from '@pkg/window';

const ownerWindow = (id: number) => ({
  id,
  isDestroyed: () => false,
  once: vi.fn(),
  setContentProtection: vi.fn(),
  contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
});

const managerWith = (tabId: string, view: any, owner: any) => {
  const manager = Object.create(BrowserTabViewManager.prototype) as any;
  manager.agentViewports = new AgentViewportPolicy();
  manager.parkedEmulation = new ParkedViewportEmulation();
  manager.overlays = new WindowOverlayLayers();
  manager.credentialProtection = new CredentialFilledWindowProtection();
  if (view.webContents) manager.credentialProtection.bind(view.webContents, owner);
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

  it('protects the destination before a tainted tab can be drawn in it', () => {
    const source = ownerWindow(3);
    const target = ownerWindow(4);
    const page = new CaptureEdge();
    const manager = managerWith('tainted-move', page.view, source);
    CredentialFilledDocumentGuard.forWebContents(page.contents as any).markCredentialFilled();
    expect(source.setContentProtection.mock.calls).toEqual([[true]]);

    expect(manager.moveViewToWindow('tainted-move', target)).toBe(true);
    expect(target.setContentProtection.mock.calls).toEqual([[true]]);
    expect(target.setContentProtection.mock.invocationCallOrder[0]).toBeLessThan(target.contentView.addChildView.mock.invocationCallOrder[0]);
    expect(source.setContentProtection.mock.calls).toEqual([[true], [false]]);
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

  it('denies new tabs and windows from a tainted opener without forwarding or logging URL detail (R5-04)', () => {
    const owner = ownerWindow(46);
    const webContents = Object.assign(new EventEmitter(), { ipc: new EventEmitter(), setWindowOpenHandler: vi.fn() });
    const view = { webContents };
    const manager = managerWith('tainted-opener', view, owner);
    manager.ensureSession = vi.fn();
    manager.attachListeners('tainted-opener', view);
    const open = webContents.setWindowOpenHandler.mock.calls[0][0];
    const url = 'https://example.test/result?token=synthetic-opener-marker';
    const log = vi.spyOn(Logging.sulla, 'log');
    try {
      open({ url: 'https://example.test/normal', disposition: 'foreground-tab', features: '' });
      expect(openUrlInApp).toHaveBeenCalledWith('https://example.test/normal');
      vi.mocked(openUrlInApp).mockClear();

      CredentialFilledDocumentGuard.forWebContents(webContents as any).markCredentialFilled();
      for (const disposition of ['foreground-tab', 'background-tab', 'new-window']) {
        expect(open({ url, disposition, features: '' })).toEqual({ action: 'deny' });
      }
      expect(openUrlInApp).not.toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain('synthetic-opener-marker');
    } finally {
      log.mockRestore();
    }
  });

  it('blocks new tabs from already-open nested popups after the ancestor fills (R5-04)', () => {
    const owner = ownerWindow(48);
    const contents = () => Object.assign(new EventEmitter(), { ipc: new EventEmitter(), setWindowOpenHandler: vi.fn() });
    const webContents = contents();
    const view = { webContents };
    const manager = managerWith('popup-ancestor', view, owner);
    manager.attachListeners('popup-ancestor', view);
    const popup = () => ({ ...ownerWindow(148), webContents: contents() });
    const first = popup();
    const nested = popup();
    webContents.emit('did-create-window', first, { url: 'https://example.test/first' });
    first.webContents.emit('did-create-window', nested, { url: 'https://example.test/nested' });
    CredentialFilledDocumentGuard.forWebContents(webContents as any).markCredentialFilled();
    const open = nested.webContents.setWindowOpenHandler.mock.calls[0][0];
    const url = 'https://example.test/?detail=synthetic-popup-marker';

    expect(open({ url, disposition: 'foreground-tab', features: '' })).toEqual({ action: 'deny' });
    expect(first.setContentProtection).toHaveBeenCalledWith(true);
    expect(nested.setContentProtection).toHaveBeenCalledWith(true);
    expect(openUrlInApp).not.toHaveBeenCalled();
  });

  it('allows popups after the filled document navigates but keeps the child tainted (R5-04)', () => {
    const owner = ownerWindow(49);
    const contents = () => Object.assign(new EventEmitter(), {
      ipc: new EventEmitter(),
      setWindowOpenHandler: vi.fn(),
      getURL: () => 'https://example.test/dashboard',
      getTitle: () => 'Dashboard',
      isLoading: () => false,
      navigationHistory: { canGoBack: () => true, canGoForward: () => false },
    });
    const webContents = contents();
    const view = { webContents };
    const manager = managerWith('popup-after-navigation', view, owner);
    manager.faviconUrls = new Map();
    manager.ensureSession = vi.fn();
    manager.failedUrls = new Map();
    manager.attachListeners('popup-after-navigation', view);

    const open = webContents.setWindowOpenHandler.mock.calls[0][0];
    const url = 'https://example.test/details?state=synthetic-child-marker';
    const details = { url, disposition: 'new-window', features: 'width=400' };
    const log = vi.spyOn(Logging.sulla, 'log');
    try {
      CredentialFilledDocumentGuard.forWebContents(webContents as any).markCredentialFilled();
      expect(open(details)).toEqual({ action: 'deny' });
      webContents.emit('did-navigate-in-page');
      expect(open(details)).toEqual({ action: 'deny' });

      webContents.emit('did-navigate');
      expect(open(details)).toMatchObject({ action: 'allow' });
      const child = { ...ownerWindow(149), webContents: contents(), show: vi.fn() };
      webContents.emit('did-create-window', child, details);

      const childGuard = CredentialFilledDocumentGuard.forWebContents(child.webContents as any);
      expect(childGuard.isCredentialFillTainted()).toBe(true);
      expect(childGuard.isCredentialFilledDocument()).toBe(false);
      const childOpen = child.webContents.setWindowOpenHandler.mock.calls[0][0];
      expect(childOpen(details)).toMatchObject({ action: 'allow' });

      vi.mocked(openUrlInApp).mockClear();
      expect(open({ url, disposition: 'foreground-tab', features: '' })).toEqual({ action: 'deny' });
      expect(openUrlInApp).not.toHaveBeenCalled();
      expect(JSON.stringify(log.mock.calls)).not.toContain('synthetic-child-marker');
    } finally {
      log.mockRestore();
    }
  });

  it('binds menu handoff to the checked source, frame and document (R6-04)', async() => {
    const send = vi.fn();
    const owner = { ...ownerWindow(47), webContents: { isDestroyed: () => false, send } };
    const wc = Object.assign(new EventEmitter(), {
      ipc: new EventEmitter(),
      mainFrame: {},
      setWindowOpenHandler: vi.fn(),
      getURL: () => 'https://example.test/start',
      executeJavaScript: vi.fn(async() => {}),
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    });
    const view = { webContents: wc };
    const manager = managerWith('source', view, owner);
    manager.faviconUrls = new Map();
    manager.failedUrls = new Map();
    manager.attachListeners('source', view);
    const arm = () => wc.emit('context-menu', {}, {
      selectionText: 'native selection', linkURL: 'https://example.test/destination',
    });
    const invoke = async(data: object, senderFrame = wc.mainFrame) => {
      wc.ipc.emit('browser-tab-view:bridge-event', { senderFrame }, { type: 'context-menu-action', data });
      await new Promise<void>(resolve => setImmediate(resolve));
    };
    arm();
    await invoke({ action: 'ai-explain-page', tabId: 'other-tab' });
    expect(send).not.toHaveBeenCalled();

    arm();
    await invoke({ action: 'ai-explain-page' }, {});
    expect(send).not.toHaveBeenCalled();
    await invoke({ action: 'ai-ask', text: 'untrusted override', targetId: 'not-the-source' });
    expect(send).toHaveBeenLastCalledWith('browser-context-menu:ai-action', {
      action: 'ai-ask', tabId: 'source', text: 'native selection',
    });
    send.mockClear();

    arm();
    await invoke({ action: 'open-link-tab', url: 'https://example.test/destination' });
    expect(send).toHaveBeenLastCalledWith('browser-context-menu:ai-action', {
      action: 'open-link-tab', tabId: 'source', url: 'https://example.test/destination',
    });
    send.mockClear();

    const guard = CredentialFilledDocumentGuard.forWebContents(wc as any);
    arm();
    guard.clearForNewDocument();
    await invoke({ action: 'ai-screenshot' });
    expect(send).not.toHaveBeenCalled();

    for (const action of ['ai-explain-page', 'ai-screenshot', 'ai-ask', 'open-link-tab']) {
      arm();
      guard.markCredentialFilled();
      await invoke({ action, url: 'https://example.test/destination' });
    }
    expect(send).not.toHaveBeenCalled();
  });

  it('refuses every clipboard/download export from a sticky tab, including a fill during menu removal (R7-06)', async() => {
    const owner = { ...ownerWindow(47), webContents: { isDestroyed: () => false, send: vi.fn() } };
    const marker = 'synthetic-export-marker';
    const linkURL = `https://example.test/${ marker }/link`;
    const srcURL = `https://example.test/${ marker }/image`;
    const wc = Object.assign(new EventEmitter(), {
      ipc: new EventEmitter(), mainFrame: {},
      setWindowOpenHandler: vi.fn(),
      getURL: () => 'https://example.test/',
      executeJavaScript: vi.fn(async() => {}),
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
      copy: vi.fn(), cut: vi.fn(), copyImageAt: vi.fn(), downloadURL: vi.fn(),
    });
    const view = { webContents: wc };
    const manager = managerWith('exports', view, owner);
    manager.attachListeners('exports', view);
    const guard = CredentialFilledDocumentGuard.forWebContents(wc as any);
    const write = vi.mocked(clipboard.writeText);
    write.mockClear();
    const warn = vi.spyOn(Logging.sulla, 'warn').mockImplementation(() => {});

    const invoke = (action: string) => {
      wc.emit('context-menu', {}, { linkURL, srcURL });
      wc.ipc.emit('browser-tab-view:bridge-event', { senderFrame: wc.mainFrame }, {
        type: 'context-menu-action', data: { action, url: linkURL, srcURL },
      });
      return new Promise<void>(resolve => setImmediate(resolve));
    };

    try {
      for (const action of ['copy-link', 'copy-image-address', 'save-image']) await invoke(action);
      expect(write.mock.calls).toEqual([[linkURL], [srcURL]]);
      expect(wc.downloadURL).toHaveBeenCalledWith(srcURL);
      write.mockClear();
      wc.downloadURL.mockClear();

      let finish!: () => void;
      wc.executeJavaScript.mockImplementationOnce(async() => {}) // native menu injection
        .mockImplementationOnce(() => new Promise(resolve => { finish = resolve }));
      const pending = invoke('save-image');
      guard.markCredentialFilled();
      finish();
      await pending;
      guard.clearForNewDocument();

      for (const action of ['copy', 'cut', 'copy-image', 'copy-link', 'copy-image-address', 'save-image']) {
        await invoke(action);
      }
      expect.soft(write).not.toHaveBeenCalled();
      expect.soft(wc.downloadURL).not.toHaveBeenCalled();
      expect.soft(wc.copy).not.toHaveBeenCalled();
      expect.soft(wc.cut).not.toHaveBeenCalled();
      expect.soft(wc.copyImageAt).not.toHaveBeenCalled();
      expect(warn).toHaveBeenCalledTimes(7);
      expect(JSON.stringify(warn.mock.calls)).not.toContain(marker);
    } finally {
      warn.mockRestore();
    }
  });

  it('never logs the synthetic username, label or origin when saving or detecting a duplicate login', async() => {
    const origin = 'https://synthetic-private-login.test';
    const username = 'synthetic-private-username';
    const label = 'synthetic-private-label';
    const password = 'synthetic-password';
    const manager = managerWith('login', {}, ownerWindow(47));
    manager.pendingCredentials = new Map();
    manager.loginVault = { available: () => true };
    manager.pushSaveToastToPage = vi.fn();
    loginStorage.getAccounts.mockResolvedValue([{ account_id: 'synthetic' }]);
    const saved: Record<string, string> = { website_url: origin, username, password };
    loginStorage.getIntegrationValue.mockImplementation(async(_type: string, property: string) => ({
      value: saved[property],
    }));
    const log = vi.spyOn(Logging.sulla, 'log').mockImplementation(() => {});
    try {
      await manager.saveVaultCredential(origin, username, password, label);
      await manager.setPendingCredentials('login', origin, username, password, label);

      expect(loginStorage.setFormValues).toHaveBeenCalled();
      expect(manager.pushSaveToastToPage).not.toHaveBeenCalled();
      expect(log).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(log.mock.calls)).not.toMatch(/synthetic-private/);
    } finally {
      manager.clearPendingCredentials('login');
      log.mockRestore();
    }
  });

  it('rechecks the actual renderer text and capture targets before returning data (R6-04)', async() => {
    const owner = ownerWindow(48);
    const wc = new EventEmitter();
    const manager = managerWith('target', { webContents: wc }, owner);
    const instance = vi.spyOn(BrowserTabViewManager, 'getInstance').mockReturnValue(manager);
    manager.wakeView = vi.fn();
    manager.executeJavaScript = vi.fn(async() => 'public text');
    manager.agentScreenshots = { capturePane: vi.fn(async() => ({ base64: 'public-image' })) };
    const handlers = new Map<string, (...args: any[]) => Promise<unknown>>();
    const ctx = { ipc: { handle: (name: string, cb: (...args: any[]) => Promise<unknown>) => handlers.set(name, cb) } } as any;
    try {
      await new BrowserTabViewIpc().register(ctx);
      await new BrowserTabCdpIpc().register(ctx);
      const sender = { sender: { owner } };
      const text = () => handlers.get('browser-tab-view:exec-js')!(sender, 'target', 'document.body.innerText');
      const capture = () => handlers.get('browser-tab:capture-screenshot')!(sender, {}, 'target');
      expect(await text()).toBe('public text');
      expect(await capture()).toEqual({ base64: 'public-image' });

      let finishText!: (text: string) => void;
      let finishCapture!: (image: { base64: string }) => void;
      manager.executeJavaScript.mockImplementationOnce(() => new Promise(resolve => { finishText = resolve; }));
      manager.agentScreenshots.capturePane.mockImplementationOnce(() => new Promise(resolve => { finishCapture = resolve; }));
      const pendingText = text();
      const pendingCapture = capture();
      await vi.waitFor(() => expect(finishCapture).toBeDefined());
      CredentialFilledDocumentGuard.forWebContents(wc as any).markCredentialFilled();
      wc.emit('did-navigate');
      finishText('synthetic-reflected-page-text');
      finishCapture({ base64: 'synthetic-reflected-image' });

      expect.soft(await pendingText).toBeUndefined();
      expect.soft(await pendingCapture).toBeNull();
      expect(await text()).toBeUndefined();
      expect(await capture()).toBeNull();
      expect(manager.executeJavaScript).toHaveBeenCalledTimes(2);
      expect(manager.agentScreenshots.capturePane).toHaveBeenCalledTimes(2);
    } finally {
      instance.mockRestore();
    }
  });

  it('logs fixed failure codes with no reflected URL, error or menu action (R6-05)', async() => {
    const owner = { ...ownerWindow(47), webContents: { isDestroyed: () => false, send: vi.fn() } };
    const marker = 'synthetic-failure-reflection';
    const url = `https://example.test/${ marker }`;
    const webContents = Object.assign(new EventEmitter(), {
      ipc: new EventEmitter(),
      mainFrame: {},
      setWindowOpenHandler: vi.fn(),
      getURL: () => url,
      loadURL: vi.fn(async() => {}),
      executeJavaScript: vi.fn(async() => {}),
      navigationHistory: { canGoBack: () => false, canGoForward: () => false },
    });
    const view = { webContents };
    const manager = managerWith('credential-failure', view, owner);
    manager.failedUrls = new Map();
    manager.acceptedCertHosts = new Set();
    manager.startRetry = vi.fn();
    manager.attachListeners('credential-failure', view);
    const warn = vi.spyOn(Logging.sulla, 'warn').mockImplementation(() => {});
    try {
      CredentialFilledDocumentGuard.forWebContents(webContents as any).markCredentialFilled();
      webContents.emit('certificate-error', {}, url, marker, {}, vi.fn());
      webContents.emit('did-fail-load', {}, -2, marker, url, true);
      webContents.emit('context-menu', {}, {});
      webContents.ipc.emit('browser-tab-view:bridge-event', { senderFrame: webContents.mainFrame }, {
        type: 'context-menu-action', data: { action: marker },
      });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(warn.mock.calls).toEqual([
        ['[BrowserTabView] credential-filled-certificate-error'],
        ['[BrowserTabView] credential-filled-load-failed'],
        ['[BrowserTabView] unknown-context-menu-action'],
      ]);
    } finally {
      warn.mockRestore();
    }
  });

  it('emits only origin and a fixed title to renderer history after credential-filled navigation (V15)', () => {
    const send = vi.fn();
    const owner = { ...ownerWindow(47), webContents: { isDestroyed: () => false, send } };
    const webContents = Object.assign(new EventEmitter(), {
      ipc: new EventEmitter(),
      setWindowOpenHandler: vi.fn(),
      getURL: vi.fn(() => 'https://example.test/login'),
      getTitle: vi.fn(() => 'Sign in'),
      isLoading: () => false,
      navigationHistory: { canGoBack: () => true, canGoForward: () => false },
    });
    const view = { webContents };
    const manager = managerWith('credential-history', view, owner);
    manager.faviconUrls = new Map();
    manager.failedUrls = new Map();
    manager.attachListeners('credential-history', view);

    webContents.emit('page-title-updated');
    expect(send).toHaveBeenLastCalledWith('browser-tab-view:state-update', expect.objectContaining({
      url: 'https://example.test/login', title: 'Sign in',
    }));
    send.mockClear();

    const guard = CredentialFilledDocumentGuard.forWebContents(webContents as any);
    guard.markCredentialFilled();
    webContents.getURL.mockReturnValue('https://example.test/redirect?token=synthetic-history-marker#result');
    webContents.getTitle.mockReturnValue('title: synthetic-history-marker');
    webContents.emit('did-navigate');
    expect(guard.isCredentialFilledDocument()).toBe(false);
    webContents.emit('page-title-updated');
    webContents.emit('did-navigate-in-page');

    expect(send).toHaveBeenCalledTimes(3);
    for (const [channel, state] of send.mock.calls) {
      expect(channel).toBe('browser-tab-view:state-update');
      expect(state).toEqual({
        tabId: 'credential-history', url: 'https://example.test', title: 'Credential-filled page',
        canGoBack: true, canGoForward: false, isLoading: false,
      });
    }
  });

  it('propagates credential sensitivity into nested popups and suppresses their URL and console logs (N13)', () => {
    const owner = ownerWindow(45);
    const parentContents = new EventEmitter() as any;
    parentContents.ipc = new EventEmitter();
    parentContents.setWindowOpenHandler = vi.fn();
    const parentView = { webContents: parentContents };
    const manager = managerWith('credential-tab', parentView, owner);
    const parentGuard = CredentialFilledDocumentGuard.forWebContents(parentContents);
    parentGuard.markCredentialFilled();
    (manager as any).attachListeners('credential-tab', parentView);

    const popupFor = () => {
      const webContents = new EventEmitter() as any;
      webContents.setWindowOpenHandler = vi.fn();
      const popup = {
        webContents,
        isDestroyed: () => false,
        close: vi.fn(),
        focus: vi.fn(),
        show: vi.fn(),
        setContentProtection: vi.fn(),
        once: vi.fn(),
      };
      return popup as any;
    };
    const firstPopup = popupFor();
    const secretUrl = 'https://id.example.test/oauth?token=synthetic-secret-marker';
    const log = vi.spyOn(Logging.sulla, 'log');
    try {
      parentContents.emit('did-create-window', firstPopup, { url: secretUrl });
      expect(CredentialFilledDocumentGuard.forWebContents(firstPopup.webContents).isCredentialFillTainted()).toBe(true);
      expect(firstPopup.setContentProtection).toHaveBeenCalledWith(true);
      expect(firstPopup.setContentProtection.mock.invocationCallOrder[0]).toBeLessThan(firstPopup.show.mock.invocationCallOrder[0]);
      firstPopup.webContents.emit('console-message', { lineNumber: 9, level: 'error', message: 'synthetic-secret-marker' });

      const nestedPopup = popupFor();
      firstPopup.webContents.emit('did-create-window', nestedPopup, { url: secretUrl });
      expect(CredentialFilledDocumentGuard.forWebContents(nestedPopup.webContents).isCredentialFillTainted()).toBe(true);
      expect(nestedPopup.setContentProtection).toHaveBeenCalledWith(true);
      nestedPopup.webContents.emit('console-message', { lineNumber: 10, level: 'error', message: 'nested synthetic-secret-marker' });

      expect(JSON.stringify(log.mock.calls)).not.toContain('synthetic-secret-marker');
      expect(log.mock.calls.map(([message]) => message)).toEqual([
        '[BrowserTabView] credential-filled-popup-console-event-suppressed',
        '[BrowserTabView] credential-filled-popup-console-event-suppressed',
      ]);
    } finally {
      log.mockRestore();
    }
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
    on: this.on.bind(this), once: this.once.bind(this), removeListener: this.removeListener.bind(this),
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
        loadURL: async() => {}, getTitle: () => '', isLoading: () => false,
      } as unknown as Electron.WebContents;
      vi.mocked(WebContentsView).mockImplementationOnce(() => ({ ...edge.view, webContents }) as unknown as Electron.WebContentsView);
      return { webContents, openPopup: () => setWindowOpenHandler.mock.calls[0][0]({
        url: 'https://login.example.test/', disposition: 'new-window', features: 'width=500,height=600',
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
      const { openPopup, webContents } = nextView();
      const caller = new TabCaller('background-worker');
      const { assetId } = tabRegistry.open({ assetId: 'popup-tab', url: 'https://example.test', ownerWindow: owner, caller });

      expect(manager.getFocusedTab(owner)).toBeNull();
      expect(openPopup()).toEqual({ action: 'deny' });
      tabRegistry.setActive(assetId);
      manager.setFocusedTab(assetId, undefined, undefined, owner);
      expect(openPopup()).toMatchObject({ action: 'allow', outlivesOpener: false });
      markSyntheticInput(webContents);
      expect(openPopup()).toEqual({ action: 'deny' });
    } finally {
      cleanup();
    }
  });

  it('keeps Chrome API create and update in sync without letting a background caller change focus', async() => {
    const { manager, owner, nextView, cleanup } = setup();
    const chrome = ChromeApiService.getInstance(manager);
    // Supply the native window without bootstrapping Desktop's window registry.
    const ownerLookup = vi.spyOn(chrome as any, 'ownerWindow').mockReturnValue(owner);
    const background = new TabCaller('background-worker');
    try {
      nextView();
      const human = await chrome.tabs.create({ url: 'https://human.test', active: true });
      expect(human.active).toBe(true);
      expect(tabRegistry.getActiveAssetId()).toBe(human.id);
      expect(manager.getFocusedTab(owner)).toBe(human.id);

      nextView();
      const agent = await chrome.tabs.create({ url: 'https://agent.test', active: true }, background);
      expect(agent.active).toBe(false);
      expect(tabRegistry.getActiveAssetId()).toBe(human.id);
      expect(manager.getFocusedTab(owner)).toBe(human.id);

      expect((await chrome.tabs.update(agent.id, { active: true }, background))?.active).toBe(false);
      expect(tabRegistry.getActiveAssetId()).toBe(human.id);
      expect(manager.getFocusedTab(owner)).toBe(human.id);

      expect((await chrome.tabs.update(agent.id, { active: true }))?.active).toBe(true);
      expect(tabRegistry.getActiveAssetId()).toBe(agent.id);
      expect(manager.getFocusedTab(owner)).toBe(agent.id);

      // The worker owns this tab, but still can't clear it after UI selection.
      await chrome.tabs.update(agent.id, { active: false }, background);
      expect(tabRegistry.getActiveAssetId()).toBe(agent.id);
      expect(manager.getFocusedTab(owner)).toBe(agent.id);

      await chrome.tabs.update(human.id, { active: true });
      const foreground = new TabCaller(background.threadId, undefined, true);
      expect((await chrome.tabs.update(agent.id, { active: true }, foreground))?.active).toBe(true);
      expect(tabRegistry.getActiveAssetId()).toBe(agent.id);
      expect(manager.getFocusedTab(owner)).toBe(agent.id);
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

  it('keeps the window protected when the vault view detaches over a credential-filled page', async() => {
    const { owner, page, vault } = await openVaultOverPage();
    CredentialFilledDocumentGuard.forWebContents(page.contents as any).markCredentialFilled();
    expect(vault.hide('popup-owner', owner)).toBe(true);
    expect(owner.setContentProtection.mock.calls).toEqual([[true]]);
    page.destroyed = true;
    page.emit('destroyed');
    vault.destroyWindow(owner.id);
    expect(owner.setContentProtection.mock.calls).toEqual([[true], [false]]);
  });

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
