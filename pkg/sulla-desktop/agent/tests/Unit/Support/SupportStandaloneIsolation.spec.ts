// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later
// "Sulla" is a trademark. See TRADEMARK.md.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => {
  const openExternal = vi.fn(async(_url: string) => undefined);
  const createdWindows: FakeBrowserWindow[] = [];

  type Listener = (...args: any[]) => void;

  class FakeWebContents {
    readonly send = vi.fn();
    readonly loadURL = vi.fn(async(_url: string) => undefined);
    private readonly listeners = new Map<string, Listener[]>();
    windowOpenHandler: ((details: { url: string }) => { action: 'deny' | 'allow' }) | null = null;

    on(event: string, listener: Listener): this {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }

    emit(event: string, ...args: any[]): void {
      for (const listener of this.listeners.get(event) ?? []) {
        listener(...args);
      }
    }

    setWindowOpenHandler(handler: (details: { url: string }) => { action: 'deny' | 'allow' }): void {
      this.windowOpenHandler = handler;
    }
  }

  class FakeBrowserWindow {
    readonly options: Record<string, unknown>;
    readonly webContents = new FakeWebContents();
    readonly loadURL = vi.fn(async(_url: string) => undefined);
    readonly restore = vi.fn(() => { this.minimized = false; });
    readonly show = vi.fn();
    readonly focus = vi.fn();
    destroyed = false;
    minimized = false;
    private readonly listeners = new Map<string, Listener[]>();

    constructor(options: Record<string, unknown> = {}) {
      this.options = options;
      createdWindows.push(this);
    }

    isDestroyed(): boolean {
      return this.destroyed;
    }

    isMinimized(): boolean {
      return this.minimized;
    }

    on(event: string, listener: Listener): this {
      const list = this.listeners.get(event) ?? [];
      list.push(listener);
      this.listeners.set(event, list);
      return this;
    }

    emit(event: string, ...args: any[]): void {
      for (const listener of this.listeners.get(event) ?? []) {
        listener(...args);
      }
    }
  }

  const appState = {
    version:    '1.8.3-test',
    isPackaged: false,
  };

  const githubStarCtor = vi.fn();
  const githubStarDefault = vi.fn(async() => ({
    starred:         true as const,
    method:          'github_api' as const,
    repository:      'merchantprotocol/sulla-desktop',
    url:             'https://github.com/merchantprotocol/sulla-desktop',
    stargazersCount: 999,
  }));
  const createGitHubServiceOctokit = vi.fn(async(_scope: string) => ({ rest: {} }));
  const settingsGet = vi.fn(async(_key: string, fallback?: unknown) => fallback);

  const updateManager = {
    getState:      vi.fn(() => ({
      phase:            'idle',
      currentVersion:   '1.8.3',
      configured:       true,
      updaterEnabled:   true,
      isPackaged:       true,
      updateAvailable:  false,
      channel:          'lts' as const,
    })),
    installUpdate: vi.fn(async() => undefined),
  };

  const supportUpdateApi = {
    status:          vi.fn(() => ({
      currentVersion: '1.8.3',
      channel:        'lts' as const,
      status:         'idle',
    })),
    setChannel:      vi.fn(async(channel: 'lts' | 'nightly', options: { pinnedVersion?: string; setBy: 'support' | 'user' }) => ({
      phase:           'idle',
      currentVersion:  '1.8.3',
      configured:      true,
      updaterEnabled:  true,
      isPackaged:      true,
      updateAvailable: false,
      channel,
      pinnedVersion:   options.pinnedVersion,
    })),
    checkAndInstall: vi.fn(async() => ({
      phase:            'downloading',
      currentVersion:   '1.8.3',
      configured:       true,
      updaterEnabled:   true,
      isPackaged:       true,
      updateAvailable:  true,
      availableVersion: '1.8.4',
      channel:          'lts' as const,
    })),
  };

  return {
    openExternal,
    createdWindows,
    FakeBrowserWindow,
    appState,
    githubStarCtor,
    githubStarDefault,
    createGitHubServiceOctokit,
    settingsGet,
    updateManager,
    supportUpdateApi,
  };
});

vi.mock('electron', () => ({
  app: {
    getPath:    () => '/tmp',
    getVersion: () => mocks.appState.version,
    get isPackaged() {
      return mocks.appState.isPackaged;
    },
  },
  BrowserWindow: mocks.FakeBrowserWindow,
  shell:         {
    openExternal: mocks.openExternal,
  },
}));

vi.mock('@pkg/agent/tools/github/GitHubStarRepoService', () => ({
  GitHubStarRepoService: class {
    constructor(options: { createOctokit: () => Promise<unknown> }) {
      mocks.githubStarCtor(options);
    }

    starDefault() {
      return mocks.githubStarDefault();
    }
  },
}));

vi.mock('@pkg/agent/tools/github/octokit', () => ({
  createGitHubServiceOctokit: mocks.createGitHubServiceOctokit,
}));

vi.mock('@pkg/agent/database/models/SullaSettingsModel', () => ({
  SullaSettingsModel: {
    get: mocks.settingsGet,
  },
}));

vi.mock('@pkg/main/update/UpdateManager', () => ({
  updateManager:    mocks.updateManager,
  supportUpdateApi: mocks.supportUpdateApi,
}));

import type { BrowserWindow, IpcMainInvokeEvent } from 'electron';

import { DesktopDeviceIdentity } from '../../../../main/cloud/device/DesktopDeviceIdentity';
import { SupportCommunityIpcController } from '../../../../main/support/SupportCommunityIpcController';
import {
  StandaloneSupportGitHubStarProvider,
  SupportGitHubStarBridge,
  supportGitHubStarBridge,
} from '../../../../main/support/SupportGitHubStarBridge';
import {
  SupportUpdateBridge,
  supportUpdateBridge,
  type SupportUpdateAdapter,
} from '../../../../main/support/SupportUpdateBridge';
import paths from '../../../../utils/paths';
import { webRoot as defaultWebRoot } from '../../../../window/agentWindowUrl';
import { SupportWindowHost, type SupportWindowHostAdapter } from '../../../../window/SupportWindowHost';

const FAKE_EVENT = { sender: { id: 1 } } as unknown as IpcMainInvokeEvent;

let originalSullaConfig = '';
let tempDir = '';

beforeEach(() => {
  mocks.openExternal.mockReset();
  mocks.openExternal.mockResolvedValue(undefined);
  mocks.createdWindows.length = 0;
  mocks.appState.version = '1.8.3-test';
  mocks.appState.isPackaged = false;
  mocks.githubStarCtor.mockClear();
  mocks.githubStarDefault.mockClear();
  mocks.createGitHubServiceOctokit.mockClear();
  mocks.settingsGet.mockReset();
  mocks.settingsGet.mockImplementation(async(_key: string, fallback?: unknown) => fallback);
  mocks.updateManager.getState.mockClear();
  mocks.updateManager.installUpdate.mockClear();
  mocks.supportUpdateApi.status.mockClear();
  mocks.supportUpdateApi.setChannel.mockClear();
  mocks.supportUpdateApi.checkAndInstall.mockClear();

  supportGitHubStarBridge.reset();
  supportUpdateBridge.reset();
  DesktopDeviceIdentity.registerLegacyIdSource(null);
  DesktopDeviceIdentity.useInstance(null);
  originalSullaConfig = paths.sullaConfig;
});

afterEach(() => {
  supportGitHubStarBridge.reset();
  supportUpdateBridge.reset();
  DesktopDeviceIdentity.registerLegacyIdSource(null);
  DesktopDeviceIdentity.useInstance(null);
  paths.sullaConfig = originalSullaConfig;
  if (tempDir) {
    fs.rmSync(tempDir, { recursive: true, force: true });
    tempDir = '';
  }
});

describe('D2 & D3: SupportGitHubStarBridge, StandaloneSupportGitHubStarProvider, and SupportMainAppWiring', () => {
  // Story: Standalone Support Center opens the GitHub repository externally when no main-app GitHub provider is registered
  // Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
  // Catches: standalone Support Center failing or loading agent/vault modules when clicking Star Sulla on GitHub
  it('falls back to opening the repository externally in standalone mode via SupportCommunityIpcController', async() => {
    const controller = new SupportCommunityIpcController({ authorize: vi.fn() });

    const result = await controller.handleStarGithub(FAKE_EVENT);

    expect(mocks.openExternal).toHaveBeenCalledWith('https://github.com/merchantprotocol/sulla-desktop');
    expect(mocks.githubStarCtor).not.toHaveBeenCalled();
    expect(mocks.createGitHubServiceOctokit).not.toHaveBeenCalled();
    expect(result).toEqual({
      starred:        false,
      method:         'browser_fallback',
      fallbackOpened: true,
      repository:     'merchantprotocol/sulla-desktop',
      url:            'https://github.com/merchantprotocol/sulla-desktop',
      reason:         'github_not_connected',
      hint:           StandaloneSupportGitHubStarProvider.FALLBACK_HINT,
    });
  });

  // Story: Standalone GitHub star fallback returns fallbackOpened: false cleanly when opening the external browser fails
  // Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
  // Catches: unhandled promise rejection from shell.openExternal crashing the IPC call instead of reporting fallbackOpened: false
  it('returns fallbackOpened: false cleanly when openUrl or shell.openExternal rejects or throws', async() => {
    const rejectingProvider = new StandaloneSupportGitHubStarProvider(async() => {
      throw new Error('browser unavailable');
    });
    const rejectingResult = await rejectingProvider.starDefault();

    expect(rejectingResult).toEqual({
      starred:        false,
      method:         'browser_fallback',
      fallbackOpened: false,
      repository:     'merchantprotocol/sulla-desktop',
      url:            'https://github.com/merchantprotocol/sulla-desktop',
      reason:         'github_not_connected',
      hint:           StandaloneSupportGitHubStarProvider.FALLBACK_HINT,
    });

    const syncThrowingProvider = new StandaloneSupportGitHubStarProvider(() => {
      throw new Error('sync open failure');
    });
    expect(await syncThrowingProvider.starDefault()).toMatchObject({
      starred:        false,
      method:         'browser_fallback',
      fallbackOpened: false,
      reason:         'github_not_connected',
    });

    mocks.openExternal.mockRejectedValueOnce(new Error('openExternal denied'));
    const bridgeResult = await new SupportGitHubStarBridge().starDefault();

    expect(bridgeResult).toMatchObject({
      starred:        false,
      method:         'browser_fallback',
      fallbackOpened: false,
      reason:         'github_not_connected',
    });
  });

  // Story: Wired main-app Support Center stars the repo through the registered GitHub API provider
  // Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
  // Catches: SupportCommunityIpcController ignoring supportGitHubStarBridge.register() or breaking the github_api return contract
  it('delegates handleStarGithub to the registered provider and returns to standalone fallback after reset()', async() => {
    const apiResult = {
      starred:         true as const,
      method:          'github_api' as const,
      repository:      'merchantprotocol/sulla-desktop',
      url:             'https://github.com/merchantprotocol/sulla-desktop',
      stargazersCount: 420,
    };
    const providerStar = vi.fn(async() => apiResult);
    supportGitHubStarBridge.register(() => ({ starDefault: providerStar }));

    const controller = new SupportCommunityIpcController({ authorize: vi.fn() });
    const wiredResult = await controller.handleStarGithub(FAKE_EVENT);

    expect(wiredResult).toEqual(apiResult);
    expect(providerStar).toHaveBeenCalledOnce();
    expect(mocks.openExternal).not.toHaveBeenCalled();

    supportGitHubStarBridge.reset();
    const fallbackResult = await controller.handleStarGithub(FAKE_EVENT);

    expect(fallbackResult).toMatchObject({
      starred:        false,
      method:         'browser_fallback',
      fallbackOpened: true,
      reason:         'github_not_connected',
    });
  });

  // Story: SupportMainAppWiring.install() connects GitHub API starring, auto-updater controls, and legacy device-ID migration
  // Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
  // Catches: main-app startup failing to register any of the three Support Center bridges
  it('wires GitHub star API, updater bridge, and SettingsLegacyDeviceIdSource via SupportMainAppWiring.install()', async() => {
    const { SupportMainAppWiring } = await import('../../../../main/SupportMainAppWiring');
    supportGitHubStarBridge.reset();
    supportUpdateBridge.reset();
    DesktopDeviceIdentity.registerLegacyIdSource(null);
    DesktopDeviceIdentity.useInstance(null);

    new SupportMainAppWiring().install();

    const controller = new SupportCommunityIpcController({ authorize: vi.fn() });
    const starResult = await controller.handleStarGithub(FAKE_EVENT);

    expect(starResult).toEqual({
      starred:         true,
      method:          'github_api',
      repository:      'merchantprotocol/sulla-desktop',
      url:             'https://github.com/merchantprotocol/sulla-desktop',
      stargazersCount: 999,
    });
    expect(mocks.githubStarCtor).toHaveBeenCalledOnce();
    await mocks.githubStarCtor.mock.calls[0][0].createOctokit();
    expect(mocks.createGitHubServiceOctokit).toHaveBeenCalledWith('support-center');

    expect(supportUpdateBridge.getState()).toMatchObject({ phase: 'idle', updaterEnabled: true, channel: 'lts' });
    expect(supportUpdateBridge.status()).toMatchObject({ currentVersion: '1.8.3', channel: 'lts', status: 'idle' });
    await supportUpdateBridge.installUpdate();
    expect(mocks.updateManager.installUpdate).toHaveBeenCalledOnce();
    const channelState = await supportUpdateBridge.setChannel('nightly', { pinnedVersion: '1.8.4', setBy: 'support' });
    expect(channelState).toMatchObject({ channel: 'nightly', pinnedVersion: '1.8.4' });
    const checkState = await supportUpdateBridge.checkAndInstall();
    expect(checkState).toMatchObject({ phase: 'downloading', availableVersion: '1.8.4' });

    tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'sulla-wiring-did-'));
    paths.sullaConfig = path.join(tempDir, 'sulla');
    const legacyUuid = '12345678-1234-4123-8123-123456789abc';
    mocks.settingsGet.mockResolvedValueOnce(legacyUuid);

    const migrated = await DesktopDeviceIdentity.current().service.deviceId();
    expect(migrated.value).toBe(legacyUuid);
    expect(mocks.settingsGet).toHaveBeenCalledWith('sullaCloudDeviceId', '');
  });
});

describe('D4: SupportWindowHost standalone lifecycle & navigation guards', () => {
  // Story: Wired main-app SupportWindowHost delegates all window operations to the registered host adapter
  // Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
  // Catches: Support Center bypassing window/index.ts in the full Desktop app
  it('delegates webRoot, getWindow, createWindow, and send to the registered adapter', () => {
    const host = new SupportWindowHost();
    const fakeWin = { id: 'main-win' } as unknown as BrowserWindow;
    const adapter: SupportWindowHostAdapter = {
      webRoot:      'app://main-root',
      getWindow:    vi.fn(() => fakeWin),
      createWindow: vi.fn(() => fakeWin),
      send:         vi.fn(),
    };

    host.register(adapter);

    expect(host.webRoot).toBe('app://main-root');
    expect(host.getWindow('support-center')).toBe(fakeWin);
    expect(host.createWindow('support-center', 'app://main-root/support.html', { width: 900 })).toBe(fakeWin);
    host.send('support:remote-state', { status: 'connected' });

    expect(adapter.getWindow).toHaveBeenCalledWith('support-center');
    expect(adapter.createWindow).toHaveBeenCalledWith('support-center', 'app://main-root/support.html', { width: 900 });
    expect(adapter.send).toHaveBeenCalledWith('support:remote-state', { status: 'connected' });
    expect(mocks.createdWindows).toHaveLength(0);
  });

  // Story: Standalone SupportWindowHost reuses existing windows, cleans up destroyed/closed windows, and broadcasts only to live windows
  // Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
  // Catches: duplicate Support windows, crashing on destroyed windows, or stale window references surviving close
  it('tracks standalone BrowserWindow lifecycle, reuses/restores existing window, handles closed/isDestroyed, and broadcasts send()', () => {
    const host = new SupportWindowHost();

    expect(host.webRoot).toBe(defaultWebRoot);
    expect(host.getWindow('support-center')).toBeNull();

    const first = host.createWindow('support-center', `${ defaultWebRoot }/support.html`, { width: 1120 }) as unknown as InstanceType<typeof mocks.FakeBrowserWindow>;
    expect(mocks.createdWindows).toHaveLength(1);
    expect(first.loadURL).toHaveBeenCalledWith(`${ defaultWebRoot }/support.html`);
    expect(host.getWindow('support-center')).toBe(first);

    // Reuse existing minimized window: restores, shows, focuses without constructing a new window.
    first.minimized = true;
    const reused = host.createWindow('support-center', `${ defaultWebRoot }/support.html#feedback`, { width: 1120 });
    expect(reused).toBe(first);
    expect(mocks.createdWindows).toHaveLength(1);
    expect(first.restore).toHaveBeenCalledOnce();
    expect(first.show).toHaveBeenCalledOnce();
    expect(first.focus).toHaveBeenCalledOnce();

    // Open a second named window and verify send() reaches live windows only.
    const second = host.createWindow('other', `${ defaultWebRoot }/other.html`, {}) as unknown as InstanceType<typeof mocks.FakeBrowserWindow>;
    second.destroyed = true;
    host.send('support:remote-state', { status: 'idle' });
    expect(first.webContents.send).toHaveBeenCalledWith('support:remote-state', { status: 'idle' });
    expect(second.webContents.send).not.toHaveBeenCalled();

    // Destroyed window is evicted on getWindow().
    expect(host.getWindow('other')).toBeNull();

    // Destroyed primary window is replaced cleanly on next createWindow(), and stale closed event does not evict replacement.
    first.destroyed = true;
    const replacement = host.createWindow('support-center', `${ defaultWebRoot }/support.html`, {}) as unknown as InstanceType<typeof mocks.FakeBrowserWindow>;
    expect(replacement).not.toBe(first);
    expect(host.getWindow('support-center')).toBe(replacement);

    first.emit('closed');
    expect(host.getWindow('support-center')).toBe(replacement);

    replacement.emit('closed');
    expect(host.getWindow('support-center')).toBeNull();
  });

  // Story: Standalone SupportWindowHost blocks untrusted external navigation and popup windows while routing https links to the OS browser
  // Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
  // Catches: external pages navigating inside a nodeIntegration Support window or opening unsafe file:/javascript: URLs
  it('enforces will-navigate and setWindowOpenHandler external-link guards in standalone mode', () => {
    const host = new SupportWindowHost();
    const win = host.createWindow('support-center', `${ defaultWebRoot }/support.html`, {}) as unknown as InstanceType<typeof mocks.FakeBrowserWindow>;

    // Internal navigation is allowed.
    const internalEvent = { preventDefault: vi.fn() };
    win.webContents.emit('will-navigate', internalEvent, `${ defaultWebRoot }/support.html#tickets`);
    expect(internalEvent.preventDefault).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();

    // External HTTPS navigation is prevented and opened externally.
    const httpsEvent = { preventDefault: vi.fn() };
    win.webContents.emit('will-navigate', httpsEvent, 'https://sulladesktop.com/docs');
    expect(httpsEvent.preventDefault).toHaveBeenCalledOnce();
    expect(mocks.openExternal).toHaveBeenCalledWith('https://sulladesktop.com/docs');

    // Non-HTTP(S) external scheme is prevented and NOT passed to shell.openExternal.
    mocks.openExternal.mockClear();
    const fileEvent = { preventDefault: vi.fn() };
    win.webContents.emit('will-navigate', fileEvent, 'file:///etc/passwd');
    expect(fileEvent.preventDefault).toHaveBeenCalledOnce();
    expect(mocks.openExternal).not.toHaveBeenCalled();

    // Window open handler always denies new Electron popups.
    expect(win.webContents.windowOpenHandler).toBeTypeOf('function');

    const internalPopup = win.webContents.windowOpenHandler!({ url: `${ defaultWebRoot }/support.html#logs` });
    expect(internalPopup).toEqual({ action: 'deny' });
    expect(win.webContents.loadURL).toHaveBeenCalledWith(`${ defaultWebRoot }/support.html#logs`);
    expect(mocks.openExternal).not.toHaveBeenCalled();

    win.webContents.loadURL.mockClear();
    const externalPopup = win.webContents.windowOpenHandler!({ url: 'https://github.com/merchantprotocol/sulla-desktop' });
    expect(externalPopup).toEqual({ action: 'deny' });
    expect(win.webContents.loadURL).not.toHaveBeenCalled();
    expect(mocks.openExternal).toHaveBeenCalledWith('https://github.com/merchantprotocol/sulla-desktop');

    mocks.openExternal.mockClear();
    const unsafePopup = win.webContents.windowOpenHandler!({ url: 'javascript:alert(1)' });
    expect(unsafePopup).toEqual({ action: 'deny' });
    expect(win.webContents.loadURL).not.toHaveBeenCalled();
    expect(mocks.openExternal).not.toHaveBeenCalled();
  });
});

describe('D4: SupportUpdateBridge wired delegation and standalone fail-closed behavior', () => {
  // Story: Standalone SupportUpdateBridge reports disabled update status and rejects mutating update commands cleanly
  // Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
  // Catches: standalone Support Center crashing on updater reads or silently succeeding on unsupported update mutations
  it('returns disabled status in standalone mode and fails closed on mutating methods', async() => {
    const bridge = new SupportUpdateBridge();
    mocks.appState.version = '1.8.3';
    mocks.appState.isPackaged = true;

    expect(bridge.getState()).toEqual({
      phase:           'disabled',
      currentVersion:  '1.8.3',
      configured:      false,
      updaterEnabled:  false,
      isPackaged:      true,
      updateAvailable: false,
      channel:         'lts',
    });

    expect(bridge.status()).toEqual({
      currentVersion: '1.8.3',
      channel:        'lts',
      status:         'disabled',
    });

    await expect(bridge.installUpdate()).rejects.toThrow(/standalone Support mode/i);
    await expect(bridge.setChannel('nightly', { setBy: 'support' })).rejects.toThrow(/standalone Support mode/i);
    await expect(bridge.checkAndInstall()).rejects.toThrow(/standalone Support mode/i);
  });

  // Story: Wired SupportUpdateBridge delegates update reads and mutations to the main-app updater adapter
  // Asked: 2026-12-18 · Source: Epic D (Support Center Standalone Isolation & OOP Policy Checker, PR #4271)
  // Catches: registered updater adapter not receiving status, channel, or install calls from Support Center or Remote Support
  it('delegates all read and mutating methods when wired and returns to standalone mode after reset()', async() => {
    const bridge = new SupportUpdateBridge();
    const wiredState = {
      phase:            'downloaded',
      currentVersion:   '1.8.3',
      configured:       true,
      updaterEnabled:   true,
      isPackaged:       true,
      updateAvailable:  true,
      availableVersion: '1.8.4',
      channel:          'nightly' as const,
    };
    const adapter: SupportUpdateAdapter = {
      getState:        vi.fn(() => wiredState),
      status:          vi.fn(() => ({ currentVersion: '1.8.3', channel: 'nightly' as const, available: '1.8.4', status: 'downloaded' })),
      installUpdate:   vi.fn(async() => undefined),
      setChannel:      vi.fn(async() => wiredState),
      checkAndInstall: vi.fn(async() => wiredState),
    };

    bridge.register(adapter);

    expect(bridge.getState()).toBe(wiredState);
    expect(bridge.status()).toEqual({ currentVersion: '1.8.3', channel: 'nightly', available: '1.8.4', status: 'downloaded' });
    await bridge.installUpdate();
    expect(await bridge.setChannel('nightly', { pinnedVersion: '1.8.4', setBy: 'support' })).toBe(wiredState);
    expect(await bridge.checkAndInstall()).toBe(wiredState);

    expect(adapter.installUpdate).toHaveBeenCalledOnce();
    expect(adapter.setChannel).toHaveBeenCalledWith('nightly', { pinnedVersion: '1.8.4', setBy: 'support' });
    expect(adapter.checkAndInstall).toHaveBeenCalledOnce();

    bridge.reset();
    expect(bridge.status().status).toBe('disabled');
    await expect(bridge.installUpdate()).rejects.toThrow(/standalone Support mode/i);
  });
});
