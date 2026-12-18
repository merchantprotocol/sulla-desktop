// SPDX-License-Identifier: GPL-2.0-or-later
import { effectScope } from 'vue';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const ipcMocks = vi.hoisted(() => ({
  on:             vi.fn(),
  removeListener: vi.fn(),
  invoke:         vi.fn(),
}));

vi.mock('electron', () => ({ ipcRenderer: ipcMocks, default: {} }));

import { OAuthVaultGate, useOAuthConnection, type OAuthVaultGateIpc } from './useOAuthConnection';

class FakeOAuthVaultIpc implements OAuthVaultGateIpc {
  readonly listeners = new Map<string, (...args: any[]) => void>();
  readonly invoke = vi.fn(async(channel: string) => channel === 'vault:status' ? { unlocked: false } : true);
  on(channel: string, listener: (...args: any[]) => void): void { this.listeners.set(channel, listener) }
  removeListener(channel: string): void { this.listeners.delete(channel) }
}

describe('OAuthVaultGate', () => {
  it('raises the unlock surface and does not continue until the vault reports unlocked', async() => {
    // risk: authorization — OAuth credentials must not arrive when they cannot be saved to the vault.
    const ipc = new FakeOAuthVaultIpc();
    const pending = new OAuthVaultGate(ipc).waitUntilUnlocked();
    await Promise.resolve();
    await Promise.resolve();
    expect(ipc.invoke).toHaveBeenCalledWith('vault:unlock-required');
    let completed = false;
    void pending.then(() => { completed = true });
    expect(completed).toBe(false);
    ipc.listeners.get('vault:logged-in')?.();
    await pending;
    expect(completed).toBe(true);
    expect(ipc.listeners.has('vault:logged-in')).toBe(false);
  });

  it('does not require unlock during first-run credential setup', async() => {
    // risk: availability — first-run sign-in can proceed before a user vault exists.
    const ipc = new FakeOAuthVaultIpc();
    await new OAuthVaultGate(ipc).waitUntilUnlocked(true);
    expect(ipc.invoke).not.toHaveBeenCalled();
  });
});

describe('useOAuthConnection', () => {
  beforeEach(() => {
    ipcMocks.on.mockReset();
    ipcMocks.removeListener.mockReset();
    ipcMocks.invoke.mockReset();
  });

  // Story: UI-initiated OAuth flows forward accountLabel through integration-oauth:start so main-process OAuthService can defer Vault creation until after browser consent
  // Asked: 2026-12-17 · Source: Projects/sulla-desktop/acceptance-evidence/birch/acceptance-report-2026-12-18.md (BIRCH-1, BIRCH-2)
  // Catches: useOAuthConnection dropping accountLabel from the integration-oauth:start IPC payload
  it('forwards accountId and accountLabel in integration-oauth:start IPC payload', async() => {
    ipcMocks.invoke.mockImplementation(async(channel: string) => {
      if (channel === 'vault:status') return { unlocked: true };
      if (channel === 'integration-oauth:start') return { success: true };
      return undefined;
    });

    const scope = effectScope();
    try {
      const connection = scope.run(() => useOAuthConnection('birch', 'Birch'))!;
      const connected = await connection.start({
        integrationId:   'birch',
        oauthProviderId: 'birch',
        accountId:       'acme-ads',
        accountLabel:    'Acme Ads',
        extraScopes:     ['mcp_read', 'mcp_write'],
      });

      expect(connected).toBe(true);
      expect(connection.state.status).toBe('connected');
      expect(ipcMocks.invoke).toHaveBeenCalledWith('integration-oauth:start', {
        integrationId: 'birch',
        providerId:    'birch',
        clientId:      undefined,
        clientSecret:  undefined,
        accountId:     'acme-ads',
        accountLabel:  'Acme Ads',
        extraScopes:   ['mcp_read', 'mcp_write'],
        firstRun:      undefined,
      });
    } finally {
      scope.stop();
    }
  });
});
