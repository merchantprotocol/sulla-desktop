// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { describe, expect, it, vi } from 'vitest';

vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: vi.fn() }));

import type { IntegrationAccount, IntegrationValue } from '../../../services/IntegrationService';
import { AgentCredentialAccess, mayInjectSecretIntoAgentCode } from '../../../services/vaultAccessPolicy';
import { WebsiteAccountVisibility } from '../../../tools/integrations/WebsiteAccountVisibility';
import { VaultListWorker } from '../../../tools/integrations/vault_list';
import { AgentWebsiteLoginTestFixtureBuilder } from '../../Support/Vault/AgentWebsiteLoginTestFixture';

interface WebsiteLoginFixture {
  accountId: string;
  label: string;
  values: Record<string, string>;
}

class InMemoryWebsiteIntegrationService {
  private readonly accounts: IntegrationAccount[];
  private readonly valuesByAccount = new Map<string, IntegrationValue[]>();

  constructor(logins: readonly WebsiteLoginFixture[]) {
    this.accounts = logins.map(({ accountId, label }) => ({
      integration_id: 'website',
      account_id: accountId,
      label,
      active: false,
      connected: true,
    }));

    for (const login of logins) {
      this.valuesByAccount.set(login.accountId, Object.entries(login.values).map(([property, value], index) => ({
        value_id: -index - 1,
        integration_id: 'website',
        account_id: login.accountId,
        property,
        value,
        is_default: false,
        created_at: new Date(0),
        updated_at: new Date(0),
      })));
    }
  }

  async initialize(): Promise<void> {}

  async getAccounts(_integrationId: string): Promise<IntegrationAccount[]> {
    return this.accounts;
  }

  async getFormValues(_integrationId: string, accountId?: string): Promise<IntegrationValue[]> {
    return this.valuesByAccount.get(accountId ?? '') ?? [];
  }
}

class TestVaultListWorker extends VaultListWorker {
  constructor(service: InMemoryWebsiteIntegrationService) {
    super(() => service, new AgentCredentialAccess());
  }

  list(agentId = 'qa-agent') {
    this.setState({ metadata: { agentId } });
    return this._validatedCall({});
  }
}

describe('VaultListWorker', () => {
  it('lists autofill and full website logins by name and origin without credential values or IDs', async() => {
    const username = 'private-login-name@example.test';
    const password = 'private-password-marker';
    const worker = new TestVaultListWorker(new InMemoryWebsiteIntegrationService([
      {
        accountId: username,
        label: 'Personal mail',
        values: {
          llm_access: 'autofill',
          agents: JSON.stringify(['qa-agent']),
          website_url: 'https://login.example.test/sign-in?session=private',
          username,
          password,
        },
      },
      {
        accountId: 'userinfo-account',
        label: 'URI with userinfo',
        values: {
          llm_access: 'autofill',
          agents: JSON.stringify(['qa-agent']),
          website_url: 'https://synthetic-user:synthetic-password@login.example.test/sign-in?session=private',
        },
      },
      {
        accountId: 'full-account-id',
        label: 'Work dashboard',
        values: {
          llm_access: 'full',
          agents: JSON.stringify(['qa-agent']),
          website_url: 'https://dashboard.example.test/auth',
          username: 'full-login-user-marker',
          password: 'full-login-password-marker',
        },
      },
      {
        accountId: 'backup-login-id',
        label: 'backup-user@example.test',
        values: {
          llm_access: 'full',
          agents: JSON.stringify(['qa-agent']),
          website_url: 'https://backup.example.test/',
          username: 'backup-user@example.test',
          password: 'backup-password-marker',
        },
      },
    ]));

    const result = await worker.list();

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('Personal mail: https://login.example.test');
    expect(result.responseString).toContain('URI with userinfo: https://login.example.test');
    expect(result.responseString).toContain('Work dashboard: https://dashboard.example.test');
    expect(result.responseString).toContain('Website login: https://backup.example.test');
    expect(result.responseString).not.toContain('account_id:');
    expect(result.responseString).not.toContain('No saved website credentials found');
    expect(result.responseString).not.toContain(username);
    expect(result.responseString).not.toContain(password);
    expect(result.responseString).not.toContain('synthetic-user');
    expect(result.responseString).not.toContain('synthetic-password');
    expect(result.responseString).not.toContain('synthetic-user:synthetic-password@login.example.test');
    expect(result.responseString).not.toContain('full-login-user-marker');
    expect(result.responseString).not.toContain('full-login-password-marker');
    expect(result.responseString).not.toContain('backup-user@example.test');
    expect(result.responseString).not.toContain('backup-password-marker');
    expect(result.responseString).not.toContain('full-account-id');
    expect(result.responseString).not.toContain('backup-login-id');
    expect(result.responseString).not.toContain('/sign-in');
    expect(result.responseString).not.toContain('session=private');
    expect(result.responseString).not.toContain('[AI access:');
  });

  it('shows the item ID returned by create_password as a safe autofill handle', async() => {
    const created = await new AgentWebsiteLoginTestFixtureBuilder().create();
    const worker = new TestVaultListWorker(new InMemoryWebsiteIntegrationService([created.fixture]));

    const result = await worker.list();

    expect(created.successBoolean).toBe(true);
    expect(created.itemId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    expect(created.integrationAccountId).toBe(created.itemId);
    expect(result.responseString).toContain(`(account_id: ${ created.itemId })`);
    expect(result.responseString).not.toContain(created.fixture.values.username);
    expect(result.responseString).not.toContain(created.fixture.values.password);
  });

  it('lists a wildcard saved over a shared-hosting suffix as usable', async() => {
    const worker = new TestVaultListWorker(new InMemoryWebsiteIntegrationService([
      {
        accountId: '11111111-1111-4111-8111-111111111111',
        label: 'Saved login',
        values: {
          llm_access: 'autofill',
          agents: JSON.stringify(['qa-agent']),
          website_url: 'https://*.github.io',
        },
      },
    ]));

    const result = await worker.list();

    expect(result.responseString).toContain('https://*.github.io');
    expect(result.responseString).not.toContain('(refused:');
  });

  it('uses a human item label in summaries and avoids a generic saved-login substitute', async() => {
    const accountId = 'item-11111111-1111-4111-8111-111111111111';
    const visibility = new WebsiteAccountVisibility();
    const namedService = new InMemoryWebsiteIntegrationService([{
      accountId,
      label: 'Human test login',
      values: { account_label: 'Human test login', website_url: 'https://site.example.test/login' },
    }]);
    const summaryWithoutLabel = await visibility.humanAccountSummary(
      new InMemoryWebsiteIntegrationService([{
        accountId,
        label: 'Human test login',
        values: { website_url: 'https://site.example.test/login' },
      }]),
      { account_id: accountId },
    );

    const namedSummary = await visibility.humanAccountSummary(namedService, { account_id: accountId });

    expect(namedSummary).toContain('Human test login: https://site.example.test');
    expect(summaryWithoutLabel).toContain(accountId);
    expect(summaryWithoutLabel).not.toContain('Saved login');
  });

  it('omits none and metadata levels but ignores a stale agent allow-list for Full access', async() => {
    const worker = new TestVaultListWorker(new InMemoryWebsiteIntegrationService([
      {
        accountId: 'none-account',
        label: 'Hidden none login',
        values: { llm_access: 'none', agents: JSON.stringify(['qa-agent']), website_url: 'https://none.example.test' },
      },
      {
        accountId: 'metadata-account',
        label: 'Hidden metadata login',
        values: { llm_access: 'metadata', agents: JSON.stringify(['qa-agent']), website_url: 'https://metadata.example.test' },
      },
      {
        accountId: 'restricted-account',
        label: 'Restricted login',
        values: { llm_access: 'full', agents: JSON.stringify(['other-agent']), website_url: 'https://restricted.example.test' },
      },
    ]));

    const result = await worker.list('qa-agent');

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('Restricted login: https://restricted.example.test');
    expect(result.responseString).not.toContain('Hidden none login');
    expect(result.responseString).not.toContain('Hidden metadata login');
    expect(result.responseString).not.toContain('restricted-account');
  });

  it('returns the empty sentence when no account is available', async() => {
    const worker = new TestVaultListWorker(new InMemoryWebsiteIntegrationService([]));

    const result = await worker.list();

    expect(result.responseString).toBe('No saved website credentials found in the vault.');
  });

  it('does not echo credential-bearing dependency errors', async() => {
    const service = new InMemoryWebsiteIntegrationService([
      {
        accountId: 'error-account',
        label: 'Error case',
        values: { llm_access: 'autofill', agents: JSON.stringify(['qa-agent']), website_url: 'https://error.example.test' },
      },
    ]);
    vi.spyOn(service, 'getFormValues').mockRejectedValue(new Error('failed for login-secret-marker'));
    const worker = new TestVaultListWorker(service);

    const result = await worker.list();

    expect(result.successBoolean).toBe(false);
    expect(result.responseString).not.toContain('login-secret-marker');
    expect(result.responseString).toBe('Unable to list website credentials.');
  });

  it('keeps website autofill secret injection disabled without changing non-website autofill', () => {
    expect(mayInjectSecretIntoAgentCode('website', 'autofill')).toBe(false);
    expect(mayInjectSecretIntoAgentCode('openai', 'autofill')).toBe(true);
  });
});
