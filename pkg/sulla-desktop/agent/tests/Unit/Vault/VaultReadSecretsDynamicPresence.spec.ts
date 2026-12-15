// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { service, getFormValues, integrationPresenceForAgent } = vi.hoisted(() => {
  const getFormValues = vi.fn(async(integrationId: string, accountId: string) => integrationId === 'github' && accountId === 'synthetic-full'
    ? [
        { property: 'llm_access', value: 'full' },
        { property: 'token', value: 'github_pat_SYNTHETIC_FULL_LEGACY_VALUE_1234567890' },
      ]
    : [
        { property: 'llm_access', value: 'metadata' },
        { property: 'agents', value: '["synthetic-authorized-agent"]' },
      ]);
  const integrationPresenceForAgent = vi.fn(async(claims: { agent_id?: string }) => ({
    integrationId: 'cloudflare',
    accounts: claims.agent_id === 'synthetic-authorized-agent'
      ? [{ accountId: 'synthetic-exact', properties: { synthetic_dynamic_token: true } }]
      : [],
  }));
  return {
    getFormValues,
    integrationPresenceForAgent,
    service: {
      initialize: vi.fn(async() => undefined),
      getAccounts: vi.fn(async(integrationId: string) => integrationId === 'cloudflare'
        ? [
            { integration_id: 'cloudflare', account_id: 'synthetic-exact', label: 'Exact synthetic account', active: true, connected: true },
            { integration_id: 'cloudflare', account_id: 'synthetic-other', label: 'Other synthetic account', active: false, connected: true },
          ]
        : [{ integration_id: 'github', account_id: 'synthetic-full', label: 'Full synthetic GitHub', active: true, connected: true }]),
      getConnectionStatus: vi.fn(async() => ({ connected: true, connected_at: null, last_sync_at: null })),
      getFormValues,
    },
  };
});

vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: () => service }));
vi.mock('../../../services/ExtensionService', () => ({
  getExtensionService: () => ({ initialize: async() => undefined, getExtensionIntegrations: () => [] }),
}));
vi.mock('../../../../vault-broker', () => ({
  configuredVaultBrokerProvider: {
    requireConfiguredCredentialBroker: () => ({ integrationPresenceForAgent }),
  },
}));

import { IntegrationGetCredentialsWorker } from '../../../tools/integrations/vault_read_secrets';

class TestReadSecretsWorker extends IntegrationGetCredentialsWorker {
  read(input: { account_type: string; account_id?: string }, caller = 'synthetic-authorized-agent') {
    this.setState({ metadata: { agentId: 'synthetic-authorized-agent' } } as any);
    this.executionContext = { agent_id: caller } as any;
    return this._validatedCall(input);
  }
}

describe('vault/read_secrets exact-account dynamic field presence', () => {
  beforeEach(() => vi.clearAllMocks());

  // Story: An authorized agent can inspect which fields are filled on one exact integration account without receiving either account's secret value
  // Asked: 2026-12-14 · Source: Coding Manager V3 fixture-mapping brief
  // Catches: catalog-less integrations hiding stored field presence, ignoring account_id, or exposing a source value/another account
  it('shows only the selected account custom field boolean through the exact presence broker method', async() => {
    const result = await new TestReadSecretsWorker().read({ account_type: 'cloudflare', account_id: 'synthetic-exact' });

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('- synthetic_dynamic_token: [SET]');
    expect(result.responseString).toContain('synthetic-exact');
    expect(result.responseString).not.toContain('synthetic-other');
    expect(result.responseString).not.toContain('other_account_token');
    expect(result.responseString).not.toContain('SYNTHETIC_EXACT_SECRET_VALUE');
    expect(result.responseString).not.toContain('SYNTHETIC_OTHER_SECRET_VALUE');
    expect(integrationPresenceForAgent).toHaveBeenCalledWith(
      expect.objectContaining({ agent_id: 'synthetic-authorized-agent' }),
      'cloudflare',
      'synthetic-exact',
      expect.arrayContaining(['llm_access']),
    );
  });

  // Story: Supplemental Vault presence is available only to the verified named caller
  // Asked: 2026-12-14 · Source: Coding Manager brief for PR #3911
  // Catches: metadata overriding the verified execution-context identity sent to Vault authority
  it('sends the verified alternate caller identity and receives no authorized projection', async() => {
    const result = await new TestReadSecretsWorker().read(
      { account_type: 'cloudflare', account_id: 'synthetic-exact' },
      'synthetic-other-agent',
    );

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).not.toContain('synthetic_dynamic_token');
    expect(integrationPresenceForAgent).toHaveBeenCalledWith(
      expect.objectContaining({ agent_id: 'synthetic-other-agent' }),
      'cloudflare',
      'synthetic-exact',
      expect.arrayContaining(['llm_access']),
    );
  });

  // Story: Omitting account_id preserves the legacy default-account credential read
  // Asked: 2026-12-14 · Source: Coding Manager review of product draft #3929
  // Catches: supplemental exact-account presence changing the legacy default or making an unscoped broker request
  it('does not request supplemental presence when account_id is omitted', async() => {
    const result = await new TestReadSecretsWorker().read({ account_type: 'cloudflare' });

    expect(result.successBoolean).toBe(true);
    expect(integrationPresenceForAgent).not.toHaveBeenCalled();
  });

  // Story: Full-access catalog credentials remain directly readable for the authorized legacy path
  // Asked: 2026-12-14 · Source: Coding Manager review of PR #3911
  // Catches: presence-only supplemental handling replacing the existing Full catalog credential response
  it('preserves the Full-access catalog credential response', async() => {
    const result = await new TestReadSecretsWorker().read({ account_type: 'github', account_id: 'synthetic-full' });

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('GitHub Token (token): github_pat_SYNTHETIC_FULL_LEGACY_VALUE_1234567890');
  });
});
