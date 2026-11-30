// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

import { AuthExpired, VaultLocked, VaultUnreachable } from '../../../languagemodels/failures';
import { FirstRunMemoryCustody } from '../../../services/oauth/custody/FirstRunMemoryCustody';
import { MemoryCredentialVaultPromoter } from '../../../services/oauth/custody/promote';

import type { PendingCredential } from '@pkg/main/firstRun/pendingCredentials';
import type { VaultCredentialImporterProvider } from '../../../services/oauth/custody/promote';

class InMemoryPendingCredentials {
  private readonly entries = new Map<string, PendingCredential>();

  async queuePendingCredential(entry: PendingCredential): Promise<void> {
    this.entries.set(this.key(entry.integrationId, entry.accountId), { ...entry, values: { ...entry.values } });
  }

  getPendingCredential(integrationId: string, accountId?: string): PendingCredential | undefined {
    return [...this.entries.values()].find(entry => entry.integrationId === integrationId && (!accountId || entry.accountId === accountId));
  }

  async clearPendingCredentialAccount(integrationId: string, accountId: string, expectedEntry?: PendingCredential): Promise<void> {
    const key = this.key(integrationId, accountId);
    const current = this.entries.get(key);
    if (expectedEntry && current !== expectedEntry) return;
    if (!current) return;
    this.entries.delete(key);
    for (const property of Object.keys(current.values)) delete current.values[property];
  }

  private key(integrationId: string, accountId: string): string { return `${ integrationId }\0${ accountId }`; }
}

function pendingCodexCredentials(accountId = 'codex-first-run'): PendingCredential {
  return {
    integrationId: 'codex',
    accountId,
    activate: true,
    values: {
      access_token: 'synthetic-codex-access-marker',
      id_token: 'synthetic-codex-id-marker',
      refresh_token: 'synthetic-codex-refresh-marker',
      account_label: 'First run',
    },
  };
}

function fixture(options: {
  pending?: PendingCredential;
  import?: (integrationId: string, input: { accountId: string; label?: string; values: Record<string, string>; active: boolean; connected: boolean }) => Promise<unknown>;
  activeAccountId?: string;
  vaultReady?: boolean;
  vaultUnlocked?: boolean;
} = {}) {
  const pending = new InMemoryPendingCredentials();
  if (options.pending) void pending.queuePendingCredential(options.pending);
  const importIntegrationAccount = options.import ?? vi.fn(async() => ({ accountId: 'codex-first-run' }));
  const brokers: VaultCredentialImporterProvider = {
    getConfiguredApprovalClient: () => ({ importIntegrationAccount }),
  };
  const integrations = () => ({ getActiveAccountId: vi.fn(async() => options.activeAccountId ?? 'saved-codex-account') });
  return {
    pending,
    importIntegrationAccount,
    custody: new FirstRunMemoryCustody(
      pending,
      new MemoryCredentialVaultPromoter(brokers),
      integrations,
      () => ({
        isVaultReady: () => options.vaultReady !== false,
        isVaultUnlocked: () => options.vaultUnlocked !== false,
      }),
    ),
  };
}

describe('first-run Codex credential custody', () => {
  it('keeps the bearer in pending memory when vault promotion fails and returns no credential material', async() => {
    // risk: credential leak — a failed import must not clear or route the pending bearer to a CLI/provider
    const entry = pendingCodexCredentials();
    const importIntegrationAccount = vi.fn(async() => { throw new VaultUnreachable('vault'); });
    const fx = fixture({ pending: entry, import: importIntegrationAccount });

    await expect(fx.custody.ensureCodexAccountInVault()).rejects.toBeInstanceOf(VaultUnreachable);

    expect(importIntegrationAccount).toHaveBeenCalledOnce();
    expect(fx.pending.getPendingCredential('codex', entry.accountId)?.values.access_token).toBe('synthetic-codex-access-marker');
    expect(Object.keys(entry.values)).toContain('access_token');
  });

  it('clears only the promoted Codex account after a retry succeeds and returns only its account id', async() => {
    // risk: credential leak — bearer material must be removed from memory only after vault import confirms custody
    const entry = pendingCodexCredentials();
    const importIntegrationAccount = vi.fn()
      .mockRejectedValueOnce(new VaultUnreachable('vault'))
      .mockResolvedValueOnce({ accountId: entry.accountId });
    const fx = fixture({ pending: entry, import: importIntegrationAccount });
    const staged = fx.pending.getPendingCredential('codex', entry.accountId)!;

    await expect(fx.custody.ensureCodexAccountInVault()).rejects.toBeInstanceOf(VaultUnreachable);
    expect(fx.pending.getPendingCredential('codex', entry.accountId)?.values.access_token).toBe('synthetic-codex-access-marker');

    await expect(fx.custody.ensureCodexAccountInVault()).resolves.toEqual({ accountId: entry.accountId });
    expect(importIntegrationAccount).toHaveBeenCalledTimes(2);
    expect(fx.pending.getPendingCredential('codex', entry.accountId)).toBeUndefined();
    expect(Object.keys(staged.values)).not.toContain('access_token');
  });

  it('fails fast on a locked vault without attempting import and retains the pending bearer', async() => {
    // risk: credential leak — locked vault must not trigger a bearer fallback or discard pending custody
    const entry = pendingCodexCredentials();
    const importIntegrationAccount = vi.fn(async() => ({ accountId: entry.accountId }));
    const fx = fixture({ pending: entry, import: importIntegrationAccount, vaultUnlocked: false });

    await expect(fx.custody.ensureCodexAccountInVault()).rejects.toBeInstanceOf(VaultLocked);
    expect(importIntegrationAccount).not.toHaveBeenCalled();
    expect(fx.pending.getPendingCredential('codex', entry.accountId)?.values.access_token).toBe('synthetic-codex-access-marker');
  });

  it('maps a vault lock response to VaultLocked and keeps pending state', async() => {
    // risk: credential leak — a service-side lock response must not clear data or downgrade to a provider error
    const entry = pendingCodexCredentials();
    const locked = Object.assign(new Error('Vault is locked'), { code: 'vault_locked', status: 423 });
    const importIntegrationAccount = vi.fn(async() => { throw locked; });
    const fx = fixture({ pending: entry, import: importIntegrationAccount });

    await expect(fx.custody.ensureCodexAccountInVault()).rejects.toBeInstanceOf(VaultLocked);
    expect(importIntegrationAccount).toHaveBeenCalledOnce();
    expect(fx.pending.getPendingCredential('codex', entry.accountId)?.values.access_token).toBe('synthetic-codex-access-marker');
  });

  it('returns the active vault account when no first-run credential is pending', async() => {
    // risk: wrong account — no first-run staging entry must still bind the lease to the configured vault account
    const fx = fixture({ activeAccountId: 'existing-vault-codex' });

    await expect(fx.custody.ensureCodexAccountInVault()).resolves.toEqual({ accountId: 'existing-vault-codex' });
    expect(fx.importIntegrationAccount).not.toHaveBeenCalled();
  });

  it('refuses an empty pending bearer before calling the vault or returning an account', async() => {
    // risk: credential integrity — an incomplete first-run token set must not produce a usable lease
    const entry = pendingCodexCredentials();
    delete entry.values.access_token;
    const importIntegrationAccount = vi.fn(async() => ({ accountId: entry.accountId }));
    const fx = fixture({ pending: entry, import: importIntegrationAccount });

    await expect(fx.custody.ensureCodexAccountInVault()).rejects.toBeInstanceOf(AuthExpired);
    expect(importIntegrationAccount).not.toHaveBeenCalled();
    expect(fx.pending.getPendingCredential('codex', entry.accountId)?.values.access_token).toBeUndefined();
  });
});
