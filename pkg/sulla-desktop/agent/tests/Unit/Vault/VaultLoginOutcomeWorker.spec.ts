// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const tabAccess = vi.hoisted(() => ({ assertCanAccess: vi.fn() }));
vi.mock('electron', () => ({}));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: () => null } }));
vi.mock('@pkg/main/startup/VaultTransferIpc', () => ({ WebsiteLoginAutofillHandler: class {} }));
vi.mock('../../services/IntegrationService', () => ({ getIntegrationService: vi.fn() }));
vi.mock('../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn() }));
vi.mock('@pkg/main/browserTabs/TabRegistry', () => ({ tabRegistry: { assertCanAccess: tabAccess.assertCanAccess } }));

import { VaultLoginOutcomeWorker } from '../../../tools/integrations/vault_login_outcome';

class TestVaultLoginOutcomeWorker extends VaultLoginOutcomeWorker {
  read(assetId: string) {
    this.setState({ metadata: { threadId: 'outcome-reader' } } as any);
    return this._validatedCall({ assetId });
  }
}

describe('VaultLoginOutcomeWorker', () => {
  beforeEach(() => { tabAccess.assertCanAccess.mockReset(); });

  it('returns only fixed outcome enums after checking caller access to the same tab', async() => {
    const inspectOutcome = vi.fn(async() => ({
      fields: { username: true, password: true },
      authenticated: false,
      outcome: 'rejected' as const,
      reason: 'invalid_credentials' as const,
      visible_error: 'page-controlled secret that must not leave the observer',
    }));
    const worker = new TestVaultLoginOutcomeWorker(() => ({ inspectOutcome }) as any);

    const result = await worker.read('owned-tab');

    expect(tabAccess.assertCanAccess).toHaveBeenCalledOnce();
    expect(inspectOutcome).toHaveBeenCalledWith('owned-tab');
    expect(result.result).toEqual({ outcome: 'rejected', outcome_reason: 'invalid_credentials' });
    expect(JSON.stringify(result)).not.toContain('page-controlled secret');
  });

  it('refuses a tab the caller cannot access before reading any outcome', async() => {
    tabAccess.assertCanAccess.mockImplementation(() => { throw new Error('not the caller\'s tab'); });
    const inspectOutcome = vi.fn();
    const worker = new TestVaultLoginOutcomeWorker(() => ({ inspectOutcome }) as any);

    const result = await worker.read('foreign-tab');

    expect(result.successBoolean).toBe(false);
    expect(inspectOutcome).not.toHaveBeenCalled();
  });
});
