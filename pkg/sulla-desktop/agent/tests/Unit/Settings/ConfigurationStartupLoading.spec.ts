// SPDX-License-Identifier: GPL-2.0-or-later
// @vitest-environment jsdom
import { flushPromises, mount, type VueWrapper } from '@vue/test-utils';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { effectScope, ref } from 'vue';

const { openVault, invoke } = vi.hoisted(() => ({ openVault: vi.fn(), invoke: vi.fn() }));
vi.mock('@pkg/utils/ipcRenderer', () => ({
  ipcRenderer: {
    invoke: (channel: string, ...args: unknown[]) => channel === 'vault:view-open' ? openVault(...args) : invoke(channel, ...args),
  },
}));
vi.mock('@pkg/composables/useTheme', () => ({ useTheme: () => ({ currentTheme: ref('dark') }) }));
vi.mock('@pkg/shared/vaultTheme', () => ({ readVaultTheme: () => ({}) }));
vi.mock('@pkg/composables/useDatabaseAvailableReload', () => ({ useDatabaseAvailableReload: vi.fn() }));

import { ConfigurationLoadPolicy, useConfigurationLoad } from '@pkg/composables/useConfigurationLoad';
import { useRoutines } from '@pkg/composables/useRoutines';
import VaultPage from '@pkg/pages/VaultPage.vue';

describe('configuration startup', () => {
  let vault: VueWrapper | undefined;
  let setDocumentHidden: (hidden: boolean) => void;
  let pageScope: ReturnType<typeof effectScope>;
  let hostWidth: number;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
    vi.stubGlobal('ResizeObserver', class { observe() {} disconnect() {} });
    const hidden = vi.spyOn(document, 'hidden', 'get').mockReturnValue(false);
    setDocumentHidden = (value) => { hidden.mockReturnValue(value) };
    pageScope = effectScope();
    hostWidth = 800;
    vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockImplementation(() => new DOMRect(0, 0, hostWidth, 600));
  });

  afterEach(() => {
    vault?.unmount();
    vault = undefined;
    pageScope.stop();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    openVault.mockReset();
    invoke.mockReset();
  });

  it('keeps loading until the dependency actually responds, then stops checking', async() => {
    const load = vi.fn()
      .mockResolvedValueOnce(false)
      .mockRejectedValueOnce(new Error("Error invoking remote method 'model-routing:get': Error: Connection terminated due to connection timeout"))
      .mockResolvedValue(undefined);
    const state = pageScope.run(() => useConfigurationLoad(load))!;

    await state.start();
    expect(state.loading.value).toBe(true);
    expect(state.error.value).toBe('');
    await vi.advanceTimersByTimeAsync(1_000);
    expect(state.loading.value).toBe(true);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(state.loading.value).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(load).toHaveBeenCalledTimes(3);
  });

  it('stops retrying when the page closes', async() => {
    const load = vi.fn().mockResolvedValue(false);
    const state = pageScope.run(() => useConfigurationLoad(load))!;
    await state.start();
    pageScope.stop();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(load).toHaveBeenCalledTimes(1);
  });

  it('surfaces a genuine error without polling it', async() => {
    const load = vi.fn().mockRejectedValue(new Error('Vault is locked'));
    const state = pageScope.run(() => useConfigurationLoad(load))!;
    await state.start();
    expect(state.error.value).toBe('Vault is locked');
    expect(state.loading.value).toBe(false);
    await vi.advanceTimersByTimeAsync(20_000);
    expect(load).toHaveBeenCalledTimes(1);
    expect(new ConfigurationLoadPolicy().isVaultLocked(state.error.value)).toBe(true);
  });

  it('leaves a visible Vault loading screen on cancellation and opens automatically after readiness', async() => {
    openVault.mockResolvedValueOnce({ state: 'cancelled' })
      .mockRejectedValueOnce(new Error('Service "vault" did not become ready within 90000ms'))
      .mockResolvedValueOnce({ state: 'opened', expiresAt: Date.now() + 60_000 });
    vault = mount(VaultPage);

    await flushPromises();
    expect(vault.get('[role=status]').text()).toBe('Waiting for Password Vault…');
    expect(vault.find('button').exists()).toBe(false);
    await vi.advanceTimersByTimeAsync(2_000);
    expect(vault.get('[role=status]').text()).toBe('Waiting for Password Vault…');
    await vi.advanceTimersByTimeAsync(2_000);
    expect(vault.find('[role=status]').exists()).toBe(false);
    expect(vault.find('[role=alert]').exists()).toBe(false);
    expect(openVault).toHaveBeenCalledTimes(3);
  });

  it('shows an unavailable retry state after ten seconds when the open IPC never settles and logs no caller data', async() => {
    // risk: an unresolved IPC invoke must never leave the Password Vault tab blank forever
    const marker = 'synthetic-session-marker';
    openVault.mockImplementation(() => new Promise(() => undefined));
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vault = mount(VaultPage, { props: { tabId: 'tab?session=' + marker } });

    await flushPromises();
    expect(vault.get('[role=status]').text()).toBe('Waiting for Password Vault…');
    await vi.advanceTimersByTimeAsync(9_999);
    expect(vault.get('[role=status]').text()).toBe('Waiting for Password Vault…');
    await vi.advanceTimersByTimeAsync(1);

    expect(vault.get('[role=alert] button').text()).toBe('Retry');
    expect(vault.get('[role=alert]').text()).toContain('Try again.');
    const logs = info.mock.calls.map(([line]) => String(line)).join('\n');
    expect(logs).toContain('[VaultView] renderer open cancelled reason=10s watchdog expired');
    expect(logs).not.toContain(marker);
    expect(logs).not.toContain('session=');
    expect(logs).not.toContain('tabId=');
  });

  it('starts a fresh open on Retry after the watchdog and clears the fallback when ready', async() => {
    // risk: the user must recover without reopening the tab after a hung open request
    let resolveFirst!: (result: { state: string }) => void;
    invoke.mockResolvedValue(undefined);
    openVault.mockImplementationOnce(() => new Promise(resolve => { resolveFirst = resolve }))
      .mockResolvedValueOnce({ state: 'opened' });
    vault = mount(VaultPage);

    await flushPromises();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vault.get('[role=alert] button').text()).toBe('Retry');
    const ownerId = openVault.mock.calls[0][1].ownerId;

    await vault.get('[role=alert] button').trigger('click');
    await flushPromises();

    expect(invoke).toHaveBeenCalledWith('vault:view-hide', ownerId);
    expect(openVault).toHaveBeenCalledTimes(2);
    expect(openVault.mock.calls[1][1]).toMatchObject({ ownerId, retry: true });
    expect(vault.find('[role=alert]').exists()).toBe(false);
    expect(vault.find('[role=status]').exists()).toBe(false);
    // The superseded first request settling late must not bring the fallback back.
    resolveFirst({ state: 'cancelled' });
    await flushPromises();
    await vi.advanceTimersByTimeAsync(10_000);
    expect(vault.find('[role=alert]').exists()).toBe(false);
    expect(openVault).toHaveBeenCalledTimes(2);
  });

  it('still retries when the hide IPC returns no promise', async() => {
    // risk: a non-promise hide reply threw and left Retry dead
    invoke.mockReturnValue(undefined);
    openVault.mockImplementationOnce(() => new Promise(() => undefined)).mockResolvedValueOnce({ state: 'opened' });
    vault = mount(VaultPage);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(10_000);

    await vault.get('[role=alert] button').trigger('click');
    await flushPromises();
    expect(openVault).toHaveBeenCalledTimes(2);
    expect(vault.find('[role=alert]').exists()).toBe(false);
  });

  it('never shows the unavailable state when the open succeeds right at the 10s edge', async() => {
    // risk: a stale watchdog covered a vault that main had already attached
    openVault.mockImplementationOnce(() => new Promise(resolve => { setTimeout(() => resolve({ state: 'opened' }), 10_000) }));
    vault = mount(VaultPage);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();

    expect(vault.find('[role=alert]').exists()).toBe(false);
    expect(vault.find('[role=status]').exists()).toBe(false);
  });

  it('keeps the vault shown when main attached it before the open reply arrived', async() => {
    // risk: the watchdog fired between attach and the IPC reply and flipped a shown vault to an error
    openVault.mockImplementation(() => new Promise(() => undefined));
    invoke.mockImplementation((channel: string) => Promise.resolve(channel === 'vault:view-owned'));
    vault = mount(VaultPage);
    await flushPromises();
    await vi.advanceTimersByTimeAsync(10_000);
    await flushPromises();

    expect(invoke).toHaveBeenCalledWith('vault:view-owned', openVault.mock.calls[0][1].ownerId);
    expect(vault.find('[role=alert]').exists()).toBe(false);
    expect(vault.find('[role=status]').exists()).toBe(false);
  });

  it('logs how long the open ran when the tab is hidden mid-open', async() => {
    // risk: hide-time cancellation always reported elapsedMs=0, hiding slow opens in the logs
    let now = 1_000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    invoke.mockResolvedValue(undefined);
    openVault.mockImplementation(() => new Promise(() => undefined));
    const info = vi.spyOn(console, 'info').mockImplementation(() => undefined);
    vault = mount(VaultPage);
    await flushPromises();
    now += 4_000;
    await vault.setProps({ active: false });
    await flushPromises();

    const line = info.mock.calls.map(([entry]) => String(entry)).find(entry => entry.includes('reason=renderer hid the vault view'));
    expect(line).toBe('[VaultView] renderer open cancelled reason=renderer hid the vault view elapsedMs=4000');
  });

  it('waits for the restored Vault tab to have a usable size before opening the native view', async() => {
    hostWidth = 0;
    openVault.mockResolvedValueOnce({ state: 'opened' });
    vault = mount(VaultPage);
    await flushPromises();

    expect(vault.get('[role=status]').text()).toBe('Waiting for Password Vault…');
    expect(openVault).not.toHaveBeenCalled();
    hostWidth = 800;
    await vi.advanceTimersByTimeAsync(2_000);
    expect(openVault).toHaveBeenCalledOnce();
    expect(openVault).toHaveBeenCalledWith({ x: 0, y: 0, width: 800, height: 600 }, expect.any(Object));
    expect(vault.find('[role=status]').exists()).toBe(false);
  });

  it('does not reopen the native Vault while the tab is hidden', async() => {
    openVault.mockResolvedValueOnce({ state: 'cancelled' }).mockResolvedValueOnce({ state: 'opened' });
    vault = mount(VaultPage);
    await flushPromises();
    setDocumentHidden(true);
    await vi.advanceTimersByTimeAsync(10_000);
    expect(openVault).toHaveBeenCalledTimes(1);

    setDocumentHidden(false);
    document.dispatchEvent(new Event('visibilitychange'));
    await flushPromises();
    expect(openVault).toHaveBeenCalledTimes(2);
    expect(vault.find('[role=status]').exists()).toBe(false);
  });

  it('reattaches a displaced Vault tab and reuses a view that still belongs to it', async() => {
    openVault.mockResolvedValue({ state: 'opened' });
    vault = mount(VaultPage);
    await flushPromises();
    const ownerId = openVault.mock.calls[0][1].ownerId;

    for (const stillOwnsView of [true, false]) {
      invoke.mockResolvedValueOnce(stillOwnsView);
      setDocumentHidden(true);
      document.dispatchEvent(new Event('visibilitychange'));
      setDocumentHidden(false);
      document.dispatchEvent(new Event('visibilitychange'));
      await flushPromises();

      expect(invoke).toHaveBeenLastCalledWith('vault:view-owned', ownerId);
      expect(openVault).toHaveBeenCalledTimes(stillOwnsView ? 1 : 2);
      expect(vault.find('[role=status]').exists()).toBe(false);
    }
  });

  it('offers a list retry after a failed reload even when there are saved rows', async() => {
    const rows = [{ id: 'saved', name: 'Saved workflow', status: 'draft' }];
    invoke.mockResolvedValueOnce(rows).mockRejectedValueOnce(new Error('Invalid workflow schema')).mockResolvedValueOnce([]);
    const routines = pageScope.run(() => useRoutines())!;

    await routines.load();
    expect(routines.showListLoadState.value).toBe(false);
    await routines.refresh();
    expect(routines.routines.value.map(row => row.id)).toEqual(['saved']);
    expect(routines.loadError.value).toBe('Invalid workflow schema');
    expect(routines.showListLoadState.value).toBe(true);
    await routines.load();
    expect(routines.showListLoadState.value).toBe(false);
    expect(routines.routines.value).toEqual([]);
  });

  it('loads saved workflows after startup instead of presenting the unavailable list as empty', async() => {
    invoke.mockRejectedValueOnce(new Error('Workflows are temporarily unavailable while the database reconnects.'))
      .mockResolvedValueOnce([{ id: 'saved-workflow', name: 'Saved workflow', status: 'draft', updatedAt: new Date().toISOString() }]);
    const routines = pageScope.run(() => useRoutines())!;

    await routines.load();
    expect(invoke).toHaveBeenCalledWith('workflow-db-list', { strict: true });
    expect(routines.isLoading.value).toBe(true);
    await vi.advanceTimersByTimeAsync(1_000);
    expect(routines.isLoading.value).toBe(false);
    expect(routines.routines.value.map(workflow => workflow.id)).toEqual(['saved-workflow']);
  });
});
