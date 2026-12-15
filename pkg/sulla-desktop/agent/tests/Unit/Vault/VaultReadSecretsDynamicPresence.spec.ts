// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

const { service } = vi.hoisted(() => ({
  service: {
    initialize: vi.fn(async() => undefined),
    getAccounts: vi.fn(async() => [
      { integration_id: 'cloudflare', account_id: 'synthetic-exact', label: 'Exact synthetic account', active: true, connected: true },
      { integration_id: 'cloudflare', account_id: 'synthetic-other', label: 'Other synthetic account', active: false, connected: true },
    ]),
    getConnectionStatus: vi.fn(async(_integrationId: string, accountId: string) => ({
      connected: true,
      connected_at: null,
      last_sync_at: null,
      account_id: accountId,
    })),
    getFormValues: vi.fn(async(_integrationId: string, accountId: string) => accountId === 'synthetic-exact'
      ? [
          { property: 'llm_access', value: 'metadata' },
          { property: 'agents', value: '["synthetic-authorized-agent"]' },
          { property: 'synthetic_dynamic_token', value: 'SYNTHETIC_EXACT_SECRET_VALUE' },
        ]
      : [
          { property: 'llm_access', value: 'metadata' },
          { property: 'agents', value: '["synthetic-authorized-agent"]' },
          { property: 'other_account_token', value: 'SYNTHETIC_OTHER_SECRET_VALUE' },
        ]),
  },
}));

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
  // Story: An authorized agent can inspect which fields are filled on one exact integration account without receiving either account's secret value
  // Asked: 2026-12-14 · Source: Coding Manager V3 fixture-mapping brief
  // Catches: catalog-less integrations hiding stored field presence, ignoring account_id, or leaking the selected/other account value
  it('shows the selected account custom field as filled without exposing values or another account', async() => {
    const result = await new TestReadSecretsWorker().read({
      account_type: 'cloudflare',
      account_id: 'synthetic-exact',
    });

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('synthetic_dynamic_token');
    expect(result.responseString).toContain('[SET]');
    expect(result.responseString).toContain('synthetic-exact');
    expect(result.responseString).not.toContain('SYNTHETIC_EXACT_SECRET_VALUE');
    expect(result.responseString).not.toContain('synthetic-other');
    expect(result.responseString).not.toContain('other_account_token');
    expect(result.responseString).not.toContain('SYNTHETIC_OTHER_SECRET_VALUE');
  });
});
