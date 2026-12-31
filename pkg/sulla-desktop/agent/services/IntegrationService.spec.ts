// SPDX-License-Identifier: GPL-2.0-or-later
import { afterEach, describe, expect, it, vi } from 'vitest';
import { IntegrationService } from './IntegrationService';

// IntegrationService pulls in the vault-broker transport, which imports Electron at module load.
vi.mock('electron', () => {
  const app = { on: vi.fn(), isPackaged: false, getPath: vi.fn(() => '/tmp') };
  const safeStorage = { isEncryptionAvailable: vi.fn(() => true), decryptString: vi.fn(), encryptString: vi.fn() };
  const session = { fromPartition: vi.fn() };

  return { default: { app, safeStorage, session }, app, safeStorage, session };
});
vi.mock('@pkg/agent/database/models/IntegrationValueModel', () => ({ IntegrationValueModel: {} }));

describe('IntegrationService active-account cache', () => {
  afterEach(() => vi.useRealTimers());

  it('hits the cache, expires it after 60 seconds, and invalidates after setting an account', async() => {
    // risk: correctness — account-scoped operations must follow the latest active account.
    vi.useFakeTimers();
    const service = new IntegrationService();
    const read = vi.spyOn(service as any, 'getLocalMetadata').mockResolvedValue({ activeAccountId: 'account-a', accounts: [{ accountId: 'account-a' }] });
    vi.spyOn(service as any, 'setLocalActiveAccount').mockResolvedValue({ activeAccountId: 'account-b', accounts: [{ accountId: 'account-b' }] });

    expect(await service.getActiveAccountId('mail')).toBe('account-a');
    expect(await service.getActiveAccountId('mail')).toBe('account-a');
    expect(read).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(await service.getActiveAccountId('mail')).toBe('account-a');
    expect(read).toHaveBeenCalledTimes(2);

    await service.setActiveAccount('mail', 'account-b');
    expect(await service.getActiveAccountId('mail')).toBe('account-a');
    expect(read).toHaveBeenCalledTimes(3);
  });

  it('does not return an active account id that has no visible account row (N05)', async() => {
    const service = new IntegrationService();
    vi.spyOn(service as any, 'getLocalMetadata').mockResolvedValue({ activeAccountId: 'hidden-account', accounts: [] });

    await expect(service.getActiveAccountId('mail')).rejects.toThrow('No local vault account is configured for mail');
  });
});

describe('IntegrationService credential change signal', () => {
  it('publishes only account/property metadata for container-vault credential saves', async() => {
    // risk: registration hooks must react to writes without receiving a secret value
    const service = new IntegrationService();
    const changes: unknown[] = [];
    const unsubscribe = service.onCredentialChange(change => changes.push(change));

    service.notifyCredentialChanges('slack', 'workspace-account', ['signing_secret', 'bot_token']);

    expect(changes).toEqual([
      { integrationId: 'slack', accountId: 'workspace-account', property: 'signing_secret' },
      { integrationId: 'slack', accountId: 'workspace-account', property: 'bot_token' },
    ]);
    expect(JSON.stringify(changes)).not.toContain('TEST_SIGNING_SECRET_SENTINEL');
    unsubscribe();
    service.notifyCredentialChange('slack', 'workspace-account', 'signing_secret');
    expect(changes).toHaveLength(2);
  });

  it('uses Vault item revision because signing_secret is unavailable to Desktop in container mode', async() => {
    // risk: secret-free metadata must still distinguish a changed Vault credential from a cached registration
    const service = new IntegrationService();
    vi.spyOn(service as any, 'getLocalMetadata').mockResolvedValue({
      accounts: [{ accountId: 'workspace-account', revision: 12 }],
    });

    await expect(service.getIntegrationValue('slack', 'signing_secret', 'workspace-account')).rejects.toThrow('unsupported_secret_egress');
    await expect(service.getIntegrationAccountRevision('slack', 'workspace-account')).resolves.toBe(12);
  });
});
