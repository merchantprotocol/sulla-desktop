// SPDX-License-Identifier: GPL-2.0-or-later
// Hide and Retry while the vault view is still loading. The real registered `vault:view-open`
// handler drives the REAL VaultViewManager; only the native renderer (WebContentsView + its
// loadURL) and the vault HTTP session are stubbed, so a stalled native load can be simulated.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** A stand-in for the native vault renderer whose page load can stall forever. */
class FakeVaultRenderer {
  closed = false;
  readonly loads: Array<{ resolve: () => void }> = [];
  readonly session = { clearStorageData: vi.fn(() => Promise.resolve()) };
  readonly view = {
    setBounds:   vi.fn(),
    webContents: {
      loadURL:           () => this.stalls ? new Promise<void>(resolve => { this.loads.push({ resolve }) }) : Promise.resolve(),
      isDestroyed:       () => this.closed,
      close:             () => { this.closed = true },
      on:                vi.fn(),
      insertCSS:         vi.fn(() => Promise.resolve('theme-key')),
      removeInsertedCSS: vi.fn(() => Promise.resolve()),
    },
  };

  constructor(private readonly stalls: boolean) {}

  /** The stalled navigation finally completes, long after its open was abandoned. */
  finishLateLoads(): void { this.loads.splice(0).forEach(load => load.resolve()) }
}

const f = vi.hoisted(() => ({
  lifecycle:          null as any,
  createHumanSession: null as any,
  createRenderer:     null as any,
  info:               vi.fn(),
  warn:               vi.fn(),
}));

vi.mock('electron', () => {
  const app = { getPath: () => '/nonexistent', isPackaged: false, getVersion: () => '0.0.0-test' };

  return { default: { app, session: {} }, app, WebContentsView: class {} };
});
vi.mock('@pkg/utils/logging', () => {
  const log = { log() {}, debug() {}, info: (...args: unknown[]) => f.info(...args), warn: (...args: unknown[]) => f.warn(...args), error() {}, sync() {} };

  return { default: new Proxy({}, { get: () => log }) };
});
vi.mock('@pkg/main/firstRun/firstRunTrace', () => ({ firstRunTrace: () => undefined }));
vi.mock('@pkg/main/vaultTls', () => ({ configureVaultPinnedSession: () => Promise.resolve(), VAULT_HTTPS_ORIGIN: 'https://vault.test' }));
vi.mock('@pkg/window', () => ({ getWindow: () => null }));
vi.mock('@pkg/window/VaultRendererFactory', () => ({ VaultRendererFactory: { create: () => f.createRenderer() } }));
vi.mock('@pkg/agent/services/VaultKeyService', () => ({ getVaultKeyService: () => ({ refreshMasterCache: () => Promise.resolve() }) }));
vi.mock('@pkg/agent/services/DesktopVaultClient', () => ({ getDesktopVaultClient: () => ({ createHumanSession: (...args: unknown[]) => f.createHumanSession(...args) }) }));
vi.mock('@pkg/agent/services/ServiceLifecycleManager', async(importOriginal) => {
  const actual = await importOriginal<typeof import('@pkg/agent/services/ServiceLifecycleManager')>();

  return { ...actual, getServiceLifecycleManager: () => f.lifecycle };
});

import { ServiceLifecycleManager } from '@pkg/agent/services/ServiceLifecycleManager';
import { MainProcessIpcContext } from '@pkg/main/startup/MainProcessIpcContext';
import { VaultViewIpc } from '@pkg/main/startup/VaultViewIpc';
import { VaultViewManager } from '@pkg/window/vaultViewManager';

type Handler = (event: unknown, ...args: unknown[]) => Promise<any>;

const mainFrame = {};
const trustedContents = { mainFrame };
const trusted = { sender: trustedContents, senderFrame: mainFrame };
const bounds = { x: 0, y: 0, width: 800, height: 600 };

let handlers: Map<string, Handler>;
let views: VaultViewManager;
let ctx: MainProcessIpcContext;
let vaultWindow: Electron.BrowserWindow & { contentView: { addChildView: ReturnType<typeof vi.fn> } };
let renderers: FakeVaultRenderer[];

/** Each renderer the factory creates; `stalls` lists, in order, whether its page load hangs. */
function rendererLoads(...stalls: boolean[]): void {
  f.createRenderer = vi.fn(() => {
    const renderer = new FakeVaultRenderer(stalls.shift() ?? false);
    renderers.push(renderer);

    return Promise.resolve({ view: renderer.view, session: renderer.session });
  });
}

function open(ownerId: string, extraHint: Record<string, unknown> = {}) {
  const outcome: { settled: boolean; value?: any; error?: Error } = { settled: false };
  const promise = handlers.get('vault:view-open')!(trusted, bounds, { ownerId, surface: 'page', ...extraHint }).then(
    (value) => { Object.assign(outcome, { settled: true, value }) },
    (error) => { Object.assign(outcome, { settled: true, error }) },
  );

  return { outcome, promise };
}

function hide(ownerId: string) {
  return handlers.get('vault:view-hide')!(trusted, ownerId);
}

function logs(): string {
  return f.info.mock.calls.map(([line]) => String(line)).join('\n');
}

beforeEach(async() => {
  vi.useFakeTimers();
  f.info.mockReset();
  f.warn.mockReset();
  renderers = [];
  f.lifecycle = new ServiceLifecycleManager();
  f.lifecycle.register('vault', [], () => Promise.resolve(), () => Promise.resolve(), { retry: false });
  await f.lifecycle.startAll();
  f.createHumanSession = vi.fn(() => Promise.resolve({ url: 'https://vault.test/vault/index.html?grant=synthetic-grant', expiresAt: 4_102_444_800_000 }));
  vaultWindow = {
    id: 1, webContents: trustedContents, once: vi.fn(), isDestroyed: () => false, setContentProtection: vi.fn(),
    contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
  } as any;
  handlers = new Map();
  views = new VaultViewManager();
  ctx = new MainProcessIpcContext(
    { handle: (channel, listener) => { handlers.set(channel, listener) } },
    { getWindow: name => name === 'main-agent' ? vaultWindow : null },
    views,
    { publish: () => undefined } as any,
  );
  ctx.tabViewManager = { getTrustedMainFrameOrigin: () => null } as any;
  await new VaultViewIpc().register(ctx);
});

afterEach(async() => {
  views.destroy();
  ctx.vaultStatus?.viewHidden();
  await f.lifecycle.stopAll();
  vi.clearAllTimers();
  vi.useRealTimers();
});

describe('aborting a vault open while its view is still loading', () => {
  it('settles a hidden open at once during a stalled load and never attaches the abandoned view', async() => {
    // risk: a hidden tab's open stayed pending behind a hung loadURL, and its view leaked
    rendererLoads(true);
    const stalled = open('vault-tab');
    await vi.waitFor(() => expect(renderers[0]?.loads).toHaveLength(1));
    expect(renderers).toHaveLength(1);
    expect(stalled.outcome.settled).toBe(false);
    // Reserved and loading is not "shown": the page watchdog must not be satisfied yet.
    expect(views.hasOwnerView(vaultWindow, 'vault-tab')).toBe(false);

    await hide('vault-tab');
    await vi.advanceTimersByTimeAsync(0);

    expect(stalled.outcome).toEqual({ settled: true, value: { state: 'cancelled' } });
    expect(logs()).toContain('[VaultView] IPC open cancelled reason=open aborted while loading vault view elapsedMs=');
    expect(logs()).toContain('[VaultView] manager open cancelled reason=open aborted while loading vault UI elapsedMs=');
    // The half-loaded renderer is closed and its isolated session wiped instead of lingering.
    expect(renderers[0].closed).toBe(true);
    expect(renderers[0].session.clearStorageData).toHaveBeenCalled();

    renderers[0].finishLateLoads();
    await vi.advanceTimersByTimeAsync(0);
    expect(vaultWindow.contentView.addChildView).not.toHaveBeenCalled();
    expect(views.hasOwnerView(vaultWindow, 'vault-tab')).toBe(false);
    expect(logs()).not.toContain('https://');
    expect(logs()).not.toContain('synthetic-grant');
  });

  it('contains a rejected storage wipe of the abandoned view: no unhandled rejection, one allowlisted log line', async() => {
    // risk: an Electron clearStorageData rejection during abort cleanup surfaced as an unhandled rejection in main
    rendererLoads(true);
    const stalled = open('vault-tab');
    await vi.waitFor(() => expect(renderers[0]?.loads).toHaveLength(1));
    // A plain function, not vi.fn: a spy observes returned promises and would itself handle the rejection.
    let wipes = 0;
    (renderers[0].session as { clearStorageData: () => Promise<void> }).clearStorageData = () => {
      wipes += 1;

      return Promise.reject(new Error('synthetic-native-failure persist:vault-partition'));
    };
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => { unhandled.push(reason) };
    process.on('unhandledRejection', onUnhandled);
    try {
      await hide('vault-tab');
      await vi.advanceTimersByTimeAsync(0);
      expect(stalled.outcome).toEqual({ settled: true, value: { state: 'cancelled' } });
      expect(wipes).toBe(1);
      // Node reports unhandled rejections on a later real turn of the event loop.
      vi.useRealTimers();
      await new Promise(resolve => setTimeout(resolve, 20));
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }

    expect(unhandled).toEqual([]);
    const warnings = f.warn.mock.calls.map(([line]) => String(line));
    expect(warnings).toHaveLength(1);
    expect(warnings[0]).toMatch(/^\[VaultView\] abandoned view storage cleanup failed elapsedMs=\d+$/);
    expect(warnings[0]).not.toContain('synthetic-native-failure');
    expect(warnings[0]).not.toContain('partition');
  });

  it('cancels a stalled open at once on Retry, and only the retry attaches its view', async() => {
    // risk: Retry during a hung load left the superseded IPC pending and its late load could replace the new view
    rendererLoads(true, false);
    const first = open('vault-tab');
    await vi.waitFor(() => expect(renderers[0]?.loads).toHaveLength(1));
    expect(first.outcome.settled).toBe(false);

    const retry = open('vault-tab', { retry: true });
    // Drain promise work without moving the clock, so the opened view's status polling does not start.
    for (let tick = 0; tick < 20 && !retry.outcome.settled; tick++) await vi.advanceTimersByTimeAsync(0);

    expect(first.outcome).toEqual({ settled: true, value: { state: 'cancelled' } });
    expect(retry.outcome.value).toMatchObject({ state: 'opened' });
    expect(renderers).toHaveLength(2);
    expect(renderers[0].closed).toBe(true);
    expect(vaultWindow.contentView.addChildView).toHaveBeenCalledOnce();
    expect(vaultWindow.contentView.addChildView).toHaveBeenCalledWith(renderers[1].view);
    expect(views.hasOwnerView(vaultWindow, 'vault-tab')).toBe(true);

    // The abandoned navigation finishing late changes nothing for the current owner.
    renderers[0].finishLateLoads();
    await vi.advanceTimersByTimeAsync(0);
    expect(vaultWindow.contentView.addChildView).toHaveBeenCalledOnce();
    expect(renderers[1].closed).toBe(false);
    expect(views.hasOwnerView(vaultWindow, 'vault-tab')).toBe(true);
  });

  it('settles a hidden open at once when the session failed while view preparation is still pending', async() => {
    // risk: a session failure waited on a renderer preparation that never settles, so hide could not release it
    f.createRenderer = vi.fn(() => new Promise(() => undefined));
    f.createHumanSession = vi.fn(() => Promise.reject(new Error('synthetic session refusal')));
    const pending = open('vault-tab');
    await vi.waitFor(() => expect(f.createHumanSession).toHaveBeenCalledOnce());
    await vi.advanceTimersByTimeAsync(0);
    expect(pending.outcome.settled).toBe(false);

    await hide('vault-tab');
    await vi.advanceTimersByTimeAsync(0);

    expect(pending.outcome).toEqual({ settled: true, value: { state: 'cancelled' } });
    expect(logs()).toContain('[VaultView] IPC open cancelled reason=open aborted while preparing vault view elapsedMs=');
    expect(logs()).not.toContain('synthetic session refusal');
    expect(views.hasActiveOwner()).toBe(false);
  });
});
