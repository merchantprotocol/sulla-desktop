// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Praxeic Inc.
// SPDX-License-Identifier: GPL-2.0-or-later
import { beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  initialize: vi.fn(async() => {}),
  notifyCredentialChange: vi.fn(),
  setIntegrationCredential: vi.fn(async() => ({ itemId: 'vault-item-1' })),
}));

vi.mock('@pkg/agent/services/IntegrationService', () => ({
  getIntegrationService: () => ({ initialize: mocks.initialize, notifyCredentialChange: mocks.notifyCredentialChange }),
}));
vi.mock('@pkg/vault-broker', () => ({
  usesContainerVaultAuthority: () => true,
  configuredVaultBrokerProvider: { requireConfiguredCredentialBroker: () => ({ setIntegrationCredential: mocks.setIntegrationCredential }) },
}));
vi.mock('@pkg/agent/integrations/catalog', () => ({ integrations: {} }));
vi.mock('@pkg/agent/services/vaultAccessPolicy', () => ({ AGENT_PROTECTED_PROPERTIES: [] }));
vi.mock('@pkg/agent/tools/base', () => ({ BaseTool: class { executionContext?: unknown } }));

import { IntegrationSetCredentialWorker } from '@pkg/agent/tools/integrations/integration_set_credential';

describe('vault_set_credential Slack registration signal', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.setIntegrationCredential.mockResolvedValue({ itemId: 'vault-item-1' });
  });

  it.each(['signing_secret', 'bot_token'])('publishes a metadata-only change after saving Slack %s', async(property) => {
    // risk: Slack workspace registration must run after an agent saves credentials, without leaking the value
    const worker = new IntegrationSetCredentialWorker();
    (worker as any).executionContext = { trusted: true };
    const value = 'TEST_SIGNING_SECRET_SENTINEL';

    const result = await (worker as any)._validatedCall({ account_type: 'slack', property, value, account_id: 'workspace-account' });

    expect(result).toMatchObject({ successBoolean: true });
    expect(mocks.setIntegrationCredential).toHaveBeenCalledWith({ trusted: true }, {
      integrationId: 'slack', accountId: 'workspace-account', property, value,
    });
    expect(mocks.notifyCredentialChange).toHaveBeenCalledWith('slack', 'workspace-account', property);
    expect(JSON.stringify(mocks.notifyCredentialChange.mock.calls)).not.toContain(value);
  });

  it('does not publish a change when the Vault write fails', async() => {
    // risk: registration must not start from a credential write the Vault rejected
    mocks.setIntegrationCredential.mockRejectedValueOnce(new Error('vault unavailable'));
    const worker = new IntegrationSetCredentialWorker();
    (worker as any).executionContext = { trusted: true };

    const result = await (worker as any)._validatedCall({ account_type: 'slack', property: 'signing_secret', value: 'ignored' });

    expect(result).toMatchObject({ successBoolean: false });
    expect(mocks.notifyCredentialChange).not.toHaveBeenCalled();
  });
});
