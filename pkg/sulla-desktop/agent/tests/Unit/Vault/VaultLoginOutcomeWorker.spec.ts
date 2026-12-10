// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({}));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => null } }));
vi.mock('@pkg/main/startup/VaultTransferIpc', () => ({ WebsiteLoginAutofillHandler: class {} }));
vi.mock('../../services/IntegrationService', () => ({ getIntegrationService: vi.fn() }));
vi.mock('../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn() }));

import { VaultLoginOutcomeWorker } from '../../../tools/integrations/vault_login_outcome';

class TestVaultLoginOutcomeWorker extends VaultLoginOutcomeWorker {
  read(assetId: string) {
    this.setState({ metadata: { threadId: 'outcome-reader' } } as any);
    return this._validatedCall({ assetId });
  }
}

describe('VaultLoginOutcomeWorker', () => {
  it('returns the observed page error from the filled tab', async() => {
    const visibleError = 'The account is locked. Contact support.';
    const inspectOutcome = vi.fn(async() => ({
      fields: { username: true, password: true },
      authenticated: false,
      outcome: 'rejected' as const,
      reason: 'invalid_credentials' as const,
      visible_error: visibleError,
    }));
    const worker = new TestVaultLoginOutcomeWorker(() => ({ inspectOutcome }) as any);

    const result = await worker.read('owned-tab');

    expect(inspectOutcome).toHaveBeenCalledWith('owned-tab');
    expect(result.result).toEqual({ outcome: 'rejected', outcome_reason: 'invalid_credentials', visible_error: visibleError });
    expect(result.responseString).toContain(visibleError);
  });

  it('reads an outcome without requiring caller ownership of the tab', async() => {
    const inspectOutcome = vi.fn(async() => ({
      fields: { username: true, password: true },
      authenticated: false,
      outcome: 'rejected' as const,
      reason: 'invalid_credentials' as const,
      visible_error: 'Synthetic sign-in error',
    }));
    const worker = new TestVaultLoginOutcomeWorker(() => ({ inspectOutcome }) as any);

    const result = await worker.read('other-agent-tab');

    expect(result.successBoolean).toBe(true);
    expect(inspectOutcome).toHaveBeenCalledWith('other-agent-tab');
    expect(result.result).toMatchObject({ visible_error: 'Synthetic sign-in error' });
  });
});
