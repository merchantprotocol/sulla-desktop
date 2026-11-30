// SPDX-License-Identifier: GPL-2.0-or-later
import { runInNewContext } from 'node:vm';

import { beforeEach, describe, expect, it, vi } from 'vitest';

const loggingMock = vi.hoisted(() => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock('@pkg/utils/logging', () => ({ default: { sulla: loggingMock } }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: vi.fn(), isAgentWindowSender: vi.fn(() => false) }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: vi.fn() } }));
vi.mock('../../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn(() => ({ isUnlocked: () => true })) }));
vi.mock('../../../services/IntegrationService', () => ({ getIntegrationService: vi.fn() }));

import type { IntegrationAccount, IntegrationValue } from '../../../services/IntegrationService';
import { AgentCredentialAccess } from '../../../services/vaultAccessPolicy';
import { VaultAutofillWorker } from '../../../tools/integrations/vault_autofill';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/VaultTransferIpc';

interface LoginFixture {
  accountId: string;
  label: string;
  values: Record<string, string>;
}

class InMemoryWebsiteLoginService {
  private readonly account: IntegrationAccount;
  private readonly values: Record<string, string>;

  constructor(fixture: LoginFixture) {
    this.account = {
      integration_id: 'website',
      account_id: fixture.accountId,
      label: fixture.label,
      active: false,
      connected: true,
    };
    this.values = fixture.values;
  }

  async initialize(): Promise<void> {}

  async getAccounts(_integrationId: string): Promise<IntegrationAccount[]> {
    return [this.account];
  }

  async getIntegrationValue(_integrationId: string, property: string, _accountId?: string): Promise<IntegrationValue | null> {
    const value = this.values[property];
    return value === undefined ? null : this.value(property, value);
  }

  async getFormValues(_integrationId: string, _accountId?: string): Promise<IntegrationValue[]> {
    return Object.entries(this.values).map(([property, value]) => this.value(property, value));
  }

  private value(property: string, value: string): IntegrationValue {
    return {
      value_id: -1,
      integration_id: 'website',
      account_id: this.account.account_id,
      property,
      value,
      is_default: false,
      created_at: new Date(0),
      updated_at: new Date(0),
    };
  }
}

class FakeTabViewManager {
  readonly scripts: Array<{ tabId: string; script: string }> = [];
  readonly filledFields = { username: '', password: '' };
  executeResult: unknown;

  constructor(public targetUrl = 'https://login.example.test/sign-in', private readonly availableAssetId = 'tab-one') {}

  getWebContents(tabId: string): { getURL: () => string } | null {
    return tabId === this.availableAssetId ? { getURL: () => this.targetUrl } : null;
  }

  async executeJavaScript(tabId: string, script: string): Promise<unknown> {
    this.scripts.push({ tabId, script });
    if (this.executeResult !== undefined) return this.executeResult;
    return runInNewContext(script, {
      window: {
        sullaBridge: {
          detectLoginForm: () => ({ hasLoginForm: true, usernameHandle: 'username', passwordHandle: 'password' }),
          setValue: (handle: string, value: string) => {
            if (handle === 'username') this.filledFields.username = value;
            if (handle === 'password') this.filledFields.password = value;
            return true;
          },
        },
      },
    });
  }
}

class TestVaultAutofillWorker extends VaultAutofillWorker {
  async fill(input: unknown, agentId = 'qa-agent') {
    this.setState({ metadata: { routedAgentId: agentId } } as any);
    return this._validatedCall(input);
  }
}

const username = 'private-username-marker@example.test';
const password = 'private-password-marker';

function createWorker(options: {
  access?: string;
  agents?: string;
  label?: string;
  savedUrl?: string;
  targetUrl?: string;
  unlocked?: boolean;
  executeResult?: unknown;
} = {}) {
  const service = new InMemoryWebsiteLoginService({
    accountId: 'account-17',
    label: options.label ?? 'Personal mail',
    values: {
      website_url: options.savedUrl ?? 'https://login.example.test/sign-in',
      llm_access: options.access ?? 'autofill',
      agents: options.agents ?? JSON.stringify(['qa-agent']),
      username,
      password,
    },
  });
  const tabs = new FakeTabViewManager(options.targetUrl);
  if (options.executeResult !== undefined) tabs.executeResult = options.executeResult;
  const access = new AgentCredentialAccess();
  const handlerFactory = (websiteService: any, credentialAccess: AgentCredentialAccess) => new WebsiteLoginAutofillHandler(
    () => websiteService,
    tabs as any,
    () => options.unlocked ?? true,
    credentialAccess,
  );
  const worker = new TestVaultAutofillWorker(() => service as any, handlerFactory, access);

  return { worker, service, tabs };
}

describe('VaultAutofillWorker', () => {
  beforeEach(() => {
    loggingMock.log.mockClear();
    loggingMock.warn.mockClear();
    loggingMock.error.mockClear();
  });

  // risk: sign-in and credential egress
  it('fills with autofill access and returns only filled, safe account name, and origin', async() => {
    const { worker, tabs } = createWorker();

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test/' });

    expect(result.successBoolean).toBe(true);
    expect(result.result).toEqual({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
    expect(result.responseString).toContain('filled=true');
    expect(result.responseString).not.toContain(username);
    expect(result.responseString).not.toContain(password);
    expect(tabs.scripts).toHaveLength(1);
    expect(tabs.filledFields).toEqual({ username, password });
    expect(tabs.scripts[0].script).toContain(JSON.stringify(username));
    expect(tabs.scripts[0].script).toContain(JSON.stringify(password));
    expect(tabs.scripts[0].script).not.toContain('.usernameField.value');
    expect(tabs.scripts[0].script).not.toContain('.passwordField.value');
  });

  // risk: sign-in and credential egress
  it('fills with full access through the same main-process path', async() => {
    const { worker, tabs } = createWorker({ access: 'full' });

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toEqual({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
    expect(tabs.scripts).toHaveLength(1);
    expect(tabs.filledFields).toEqual({ username, password });
  });

  // risk: permissions/RBAC and credential egress
  it.each(['none', 'metadata'])('refuses %s access with not allowed and no fill', async(access) => {
    const { worker, tabs } = createWorker({ access });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.successBoolean).toBe(false);
    expect(result.responseString).toContain('not allowed');
    expect(result.result).toEqual({ filled: false, accountName: 'Website login', origin: 'https://login.example.test' });
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: permissions/RBAC
  it('refuses an agent outside the allow-list', async() => {
    const { worker, tabs } = createWorker({ access: 'full', agents: JSON.stringify(['other-agent']) });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.responseString).toContain('not allowed');
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: sign-in to the wrong site
  it.each([
    'https://sub.login.example.test',
    'http://login.example.test',
    'https://login.example.test:8443',
  ])('does not fill a tab whose exact origin differs: %s', async(targetUrl) => {
    const { worker, tabs } = createWorker({ targetUrl });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.successBoolean).toBe(false);
    expect(result.result).toEqual({ filled: false, accountName: 'Personal mail', origin: 'https://login.example.test' });
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: sign-in with a credential selected for a different origin
  it('does not fill when the requested origin does not identify the saved account', async() => {
    const { worker, tabs } = createWorker();

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://other.example.test' });

    expect(result.successBoolean).toBe(false);
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: sign-in to the wrong tab
  it('fails cleanly for missing, empty, and unknown assetIds', async() => {
    const { worker, tabs } = createWorker();

    const missing = await worker.fill({ origin: 'https://login.example.test' });
    const empty = await worker.fill({ assetId: '   ', origin: 'https://login.example.test' });
    const unknown = await worker.fill({ assetId: 'unknown-tab', origin: 'https://login.example.test' });

    expect(missing.successBoolean).toBe(false);
    expect(empty.successBoolean).toBe(false);
    expect(unknown.successBoolean).toBe(false);
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: duplicate sign-in and credential egress
  it('fills again on a second call and never returns the secret values', async() => {
    const { worker, tabs } = createWorker();

    const first = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });
    const second = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(tabs.scripts).toHaveLength(2);
    for (const result of [first, second]) {
      expect(result.result).toEqual({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
      expect(JSON.stringify(result)).not.toContain(username);
      expect(JSON.stringify(result)).not.toContain(password);
    }
  });

  // risk: credential egress through account metadata
  it('uses a generic name when the stored label contains the username', async() => {
    const { worker } = createWorker({ label: `${ username } @ login.example.test` });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.result).toEqual({ filled: true, accountName: 'Website login', origin: 'https://login.example.test' });
    expect(JSON.stringify(result)).not.toContain(username);
  });

  // risk: credential egress through the page execution result
  it('returns only booleans from the main-process handler even if executeJavaScript returns secrets', async() => {
    const { tabs, service } = createWorker({ executeResult: { username, password } });
    const handler = new WebsiteLoginAutofillHandler(
      () => service as any,
      tabs as any,
      () => true,
      new AgentCredentialAccess(),
    );

    const result = await handler.handle({
      accountId: 'account-17',
      tabId: 'tab-one',
      agentId: 'qa-agent',
      origin: 'https://login.example.test',
      displayNameCandidate: 'Personal mail',
    });

    expect(Object.keys(result).sort()).toEqual(['accountNameSafe', 'allowed', 'filled']);
    expect(Object.values(result).every(value => typeof value === 'boolean')).toBe(true);
    expect(result).toEqual({ allowed: true, filled: false, accountNameSafe: true });
    expect(JSON.stringify(result)).not.toContain(username);
    expect(JSON.stringify(result)).not.toContain(password);
  });

  // risk: sign-in while locked and secret-bearing logs
  it('fails while the vault is locked and logs no credential value', async() => {
    const { worker, tabs } = createWorker({ unlocked: false });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });
    const logOutput = JSON.stringify(loggingMock.log.mock.calls);

    expect(result.successBoolean).toBe(false);
    expect(tabs.scripts).toHaveLength(0);
    expect(logOutput).not.toContain(username);
    expect(logOutput).not.toContain(password);
  });

  // risk: secret egress through a resurrected environment-controlled path
  it('does not enable a server environment mode', async() => {
    const oldMode = process.env.SULLA_VAULT_MODE;
    process.env.SULLA_VAULT_MODE = 'server';
    const { worker, tabs } = createWorker();

    try {
      const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

      expect(result.successBoolean).toBe(true);
      expect(tabs.scripts).toHaveLength(1);
    } finally {
      if (oldMode === undefined) delete process.env.SULLA_VAULT_MODE;
      else process.env.SULLA_VAULT_MODE = oldMode;
    }
  });
});
