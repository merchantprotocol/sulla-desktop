// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
// The Password Vault page against the REAL VaultViewManager when the vault UI load stalls.
// Main's reserve/show/hide/ownership logic is real; only the native renderer's loadURL is
// stubbed, so the page's 10s watchdog sees exactly what main would report.
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ref } from 'vue';

/** Whether the vault UI page load currently hangs (the vault web server never answers). */
class VaultLoadControl { stalls = true }

/** A stand-in for the native vault renderer; its page load stalls while the control says so. */
class FakeVaultRenderer {
  closed = false;
  readonly session = { clearStorageData: vi.fn(() => Promise.resolve()) };
  readonly view = {
    setBounds:   vi.fn(),
    webContents: {
      loadURL:           vi.fn(() => this.load.stalls ? new Promise<void>(() => undefined) : Promise.resolve()),
      isDestroyed:       () => this.closed,
      close:             () => { this.closed = true },
      on:                vi.fn(),
      insertCSS:         vi.fn(() => Promise.resolve('theme-key')),
      removeInsertedCSS: vi.fn(() => Promise.resolve()),
    },
  };

  constructor(private readonly load: VaultLoadControl) {}
}

const h = vi.hoisted(() => ({ invoke: null as unknown as (channel: string, ...args: any[]) => unknown }));

vi.mock('electron', () => ({ default: { session: {} }, WebContentsView: class {} }));
vi.mock('@pkg/utils/logging', () => {
  const log = { log() {}, debug() {}, info() {}, warn() {}, error() {}, sync() {} };

  return { default: new Proxy({}, { get: () => log }) };
});
vi.mock('@pkg/main/vaultTls', () => ({ VAULT_HTTPS_ORIGIN: 'https://vault.test' }));
vi.mock('@pkg/window/VaultRendererFactory', () => ({ VaultRendererFactory: { create: () => Promise.reject(new Error('unused')) } }));
vi.mock('@pkg/utils/ipcRenderer', () => ({ ipcRenderer: { invoke: (channel: string, ...args: unknown[]) => h.invoke(channel, ...args) } }));
vi.mock('@pkg/composables/useTheme', () => ({ useTheme: () => ({ currentTheme: ref('dark') }) }));
vi.mock('@pkg/shared/vaultTheme', () => ({ readVaultTheme: () => undefined, vaultThemeCss: () => '' }));
vi.mock('@pkg/composables/useDatabaseAvailableReload', () => ({ useDatabaseAvailableReload: vi.fn() }));

import VaultPage from '@pkg/pages/VaultPage.vue';
import { VaultPopupPageGate, type VaultViewStatus } from '@pkg/pages/VaultPopupPageGate';
import { VaultViewManager } from '@pkg/window/vaultViewManager';

describe('Password Vault page when the vault UI load stalls', () => {
  let page: VueWrapper | undefined;
  let views: VaultViewManager;
  let load: VaultLoadControl;
  let renderers: FakeVaultRenderer[];
  let vaultWindow: any;
  /** The page's owner id, as main saw it on the last open request. */
  let lastOwnerId = '';

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, 800, 600));
    vi.spyOn(console, 'info').mockImplementation(() => undefined);
    views = new VaultViewManager();
    load = new VaultLoadControl();
    renderers = [];
    vaultWindow = {
      id: 7, once: vi.fn(), isDestroyed: () => false, setContentProtection: vi.fn(),
      contentView: { addChildView: vi.fn(), removeChildView: vi.fn() },
    };
    // The main-process side of the vault view IPC, minus lifecycle and session plumbing.
    h.invoke = (channel, ...args) => {
      if (channel === 'vault:view-open') {
        const [rect, hint] = args;
        lastOwnerId = hint.ownerId;
        const reservation = views.reserve(vaultWindow, hint.ownerId);
        // Main prepares a renderer per open; show() keeps a still-live view and discards the spare.
        const renderer = new FakeVaultRenderer(load);
        renderers.push(renderer);
        const prepared = { view: renderer.view, session: renderer.session } as any;

        return views.show(reservation, vaultWindow, 'https://vault.test/vault/index.html', rect, undefined, hint.theme, prepared)
          .then(opened => ({ state: opened ? 'opened' : 'cancelled' }));
      }
      if (channel === 'vault:view-owned') return Promise.resolve(views.hasOwnerView(vaultWindow, args[0]));
      if (channel === 'vault:view-hide') return Promise.resolve(views.hide(args[0], vaultWindow));

      return Promise.resolve(undefined);
    };
  });

  afterEach(() => {
    page?.unmount();
    page = undefined;
    views.destroy();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('still shows the message and Retry after 10s while main has reserved the view but its load never finished', async() => {
    // risk: the watchdog took a reserved-but-loading view as shown and left the vault tab blank with no Retry
    page = mount(VaultPage);
    await flushPromises();
    expect(renderers[0].view.webContents.loadURL).toHaveBeenCalledOnce();
    expect(page.find('[role=status]').exists()).toBe(true);

    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();

    expect(vaultWindow.contentView.addChildView).not.toHaveBeenCalled();
    expect(page.find('[role=status]').exists()).toBe(false);
    expect(page.get('[role=alert]').text()).toContain('Try again.');
    expect(page.get('[role=alert] button').text()).toBe('Retry');
  });

  it('shows the vault after Retry once its load can complete', async() => {
    // risk: Retry must recover the stalled tab once the vault UI is reachable again
    page = mount(VaultPage);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();
    expect(page.get('[role=alert] button').text()).toBe('Retry');

    load.stalls = false;
    await page.get('[role=alert] button').trigger('click');
    await flushPromises();

    expect(vaultWindow.contentView.addChildView).toHaveBeenCalledOnce();
    expect(vaultWindow.contentView.addChildView).toHaveBeenCalledWith(renderers[0].view);
    expect(views.hasOwnerView(vaultWindow, lastOwnerId)).toBe(true);
    expect(page.find('[role=alert]').exists()).toBe(false);
    expect(page.find('[role=status]').exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(page.find('[role=alert]').exists()).toBe(false);
  });

  /** The browser popup: an open popup whose page view is hidden while the gate says so. */
  function mountPopup() {
    const pageHidden: boolean[] = [];
    const gate = new VaultPopupPageGate(hide => pageHidden.push(hide));
    gate.setOpen(true);
    page = mount(VaultPage, { props: { surface: 'popup', onStatus: (status: VaultViewStatus) => gate.report(status) } });
    return { gate, pageHidden };
  }

  it('keeps the page in place for a popup that opens normally', async() => {
    // risk: every popup open blanking the page the human is filling in
    load.stalls = false;
    const { gate, pageHidden } = mountPopup();
    await flushPromises();

    expect(vaultWindow.contentView.addChildView).toHaveBeenCalledWith(renderers[0].view);
    expect(pageHidden).toEqual([]);
    expect(gate.hidesPage).toBe(false);
  });

  it('steps the page aside so a stalled popup shows its message and Retry, and restores it once the vault opens', async() => {
    // risk: the popup failed under the native page view and the human saw nothing at all
    const { gate, pageHidden } = mountPopup();
    await flushPromises();
    expect(pageHidden).toEqual([]);

    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();
    expect(page!.get('[role=alert] button').text()).toBe('Retry');
    expect(pageHidden).toEqual([true]);

    load.stalls = false;
    await page!.get('[role=alert] button').trigger('click');
    await flushPromises();
    expect(views.hasOwnerView(vaultWindow, lastOwnerId)).toBe(true);
    expect(pageHidden).toEqual([true, false]);
    expect(gate.hidesPage).toBe(false);
  });

  it('brings the page back when the human closes a failed popup', async() => {
    // risk: closing the popup (Esc, button, navigation) must never leave the page hidden
    const { gate, pageHidden } = mountPopup();
    await flushPromises();
    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();
    expect(gate.hidesPage).toBe(true);

    gate.setOpen(false);
    page!.unmount();
    page = undefined;
    gate.report('error');
    expect(pageHidden).toEqual([true, false]);
    expect(gate.hidesPage).toBe(false);
  });
});
