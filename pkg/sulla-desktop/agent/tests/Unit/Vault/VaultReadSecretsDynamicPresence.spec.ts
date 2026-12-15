// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const { service, getFormValues, getMetadataValues } = vi.hoisted(() => {
  const getMetadataValues = vi.fn(async(integrationId: string, accountId: string) => {
    if (integrationId === 'cloudflare' && accountId === 'synthetic-exact') {
      return [
        { property: 'llm_access', value: 'metadata' },
        { property: 'agents', value: '["synthetic-authorized-agent"]' },
        { property: 'synthetic_dynamic_token', value: '[SET]' },
      ];
    }
    if (integrationId === 'cloudflare' && accountId === 'synthetic-other') {
      return [
        { property: 'llm_access', value: 'metadata' },
        { property: 'agents', value: '["synthetic-authorized-agent"]' },
        { property: 'other_account_token', value: '[SET]' },
      ];
    }
    return [];
  });
  const getFormValues = vi.fn(async(integrationId: string, accountId: string) => integrationId === 'github' && accountId === 'synthetic-full'
    ? [
        { property: 'llm_access', value: 'full' },
        { property: 'token', value: 'github_pat_SYNTHETIC_FULL_LEGACY_VALUE_1234567890' },
      ]
    : []);
  return {
    getFormValues,
    getMetadataValues,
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
      getMetadataValues,
    },
  };
});

vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: () => service }));
vi.mock('../../../services/ExtensionService', () => ({
  getExtensionService: () => ({ initialize: async() => undefined, getExtensionIntegrations: () => [] }),
}));

import { IntegrationGetCredentialsWorker } from '../../../tools/integrations/vault_read_secrets';

class TestReadSecretsWorker extends IntegrationGetCredentialsWorker {
  read(input: { account_type: string; account_id?: string }) {
    this.setState({ metadata: { agentId: 'synthetic-authorized-agent' } } as any);
    this.executionContext = { agent_id: 'synthetic-authorized-agent' } as any;
    return this._validatedCall(input);
  }
}

describe('vault/read_secrets exact-account dynamic field presence', () => {
  beforeEach(() => vi.clearAllMocks());

  // Story: An authorized agent can inspect which fields are filled on one exact integration account without receiving either account's secret value
  // Asked: 2026-12-14 · Source: Coding Manager V3 fixture-mapping brief
  // Catches: catalog-less integrations hiding stored field presence, ignoring account_id, reading secret-bearing form values, or exposing another account
  it('shows the selected account custom metadata field as filled without fetching secrets or another account', async() => {
    const result = await new TestReadSecretsWorker().read({ account_type: 'cloudflare', account_id: 'synthetic-exact' });

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('synthetic_dynamic_token');
    expect(result.responseString).toContain('[SET]');
    expect(result.responseString).toContain('synthetic-exact');
    expect(result.responseString).not.toContain('synthetic-other');
    expect(result.responseString).not.toContain('other_account_token');
    expect(result.responseString).not.toContain('SYNTHETIC_EXACT_SECRET_VALUE');
    expect(result.responseString).not.toContain('SYNTHETIC_OTHER_SECRET_VALUE');
    expect(getMetadataValues).toHaveBeenCalledTimes(1);
    expect(getMetadataValues).toHaveBeenCalledWith(
      'cloudflare',
      'synthetic-exact',
      expect.objectContaining({ agentContext: expect.objectContaining({ agent_id: 'synthetic-authorized-agent' }) }),
    );
    expect(getFormValues).not.toHaveBeenCalled();
  });

  // Story: Full-access catalog credentials remain directly readable for the authorized legacy path
  // Asked: 2026-12-14 · Source: Coding Manager review of PR #3911
  // Catches: presence-only metadata handling replacing the existing Full catalog credential response
  it('preserves the Full-access catalog credential response', async() => {
    const result = await new TestReadSecretsWorker().read({ account_type: 'github', account_id: 'synthetic-full' });

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('GitHub Token (token): github_pat_SYNTHETIC_FULL_LEGACY_VALUE_1234567890');
    expect(getFormValues).toHaveBeenCalledWith(
      'github',
      'synthetic-full',
      expect.objectContaining({ agentContext: expect.objectContaining({ agent_id: 'synthetic-authorized-agent' }) }),
    );
  });
});
