// Sulla Desktop · https://sulladesktop.com
// Copyright (c) 2025-2026 Merchant Protocol LLC.
// SPDX-License-Identifier: GPL-2.0-or-later

import { beforeEach, describe, expect, it, vi } from 'vitest';

const broker = vi.hoisted(() => ({ integrationMetadata: vi.fn() }));
const loggingMock = vi.hoisted(() => ({ log: vi.fn(), warn: vi.fn(), error: vi.fn() }));

vi.mock('electron', () => {
  const app = { on: vi.fn(), isPackaged: false, getPath: vi.fn(() => '/tmp') };
  const safeStorage = { isEncryptionAvailable: vi.fn(() => true), decryptString: vi.fn(), encryptString: vi.fn() };
  const session = { fromPartition: vi.fn() };
  return { default: { app, safeStorage, session }, app, safeStorage, session };
});
vi.mock('@pkg/agent/database/models/IntegrationValueModel', () => ({ IntegrationValueModel: {} }));
vi.mock('@pkg/utils/logging', () => ({ default: { sulla: loggingMock } }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: vi.fn(), isAgentWindowSender: vi.fn(() => false) }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: vi.fn() } }));
vi.mock('../../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn(() => ({ isUnlocked: () => true })) }));
vi.mock('../../../../vault-broker', () => ({
  usesContainerVaultAuthority: () => true,
  configuredVaultBrokerProvider: {
    requireConfiguredCredentialBroker: () => ({ integrationMetadata: broker.integrationMetadata }),
  },
}));

import { IntegrationService } from '../../../services/IntegrationService';
import { AgentCredentialAccess } from '../../../services/vaultAccessPolicy';
import { VaultAutofillWorker } from '../../../tools/integrations/vault_autofill';
import { VaultListWorker } from '../../../tools/integrations/vault_list';
import { WebsiteLoginAutofillHandler } from '../../../../main/startup/VaultTransferIpc';
import { BrokerCredentialFields } from '../../../../../../services/sulla-vault/src/localAuthority/BrokerCredentialFields';

const ACCOUNT_ID = 'synthetic-login-17';
const USERNAME = 'synthetic-user-marker';
const PASSWORD = 'synthetic-password-marker';
const SECRET_QUERY = 'synthetic-query-marker';

class SyntheticWebsiteMetadataFixture {
  readonly service = new IntegrationService();
  rawProperties: Record<string, unknown> = {};

  constructor() {
    this.reset();
  }

  reset(overrides: Record<string, unknown> = {}): void {
    this.rawProperties = {
      account_label: 'Synthetic staging login',
      website_url: `https://${ USERNAME }:${ PASSWORD }@login.example.test/sign-in?token=${ SECRET_QUERY }#fragment`,
      llm_access: 'autofill',
      agents: JSON.stringify(['qa-agent']),
      username: USERNAME,
      password: PASSWORD,
      ...overrides,
    };
    broker.integrationMetadata.mockReset().mockImplementation(async(integrationId: string) => {
      const properties = BrokerCredentialFields.safeIntegrationMetadata(this.rawProperties, integrationId);
      return {
        integrationId,
        activeAccountId: ACCOUNT_ID,
        accounts: integrationId === 'website' ? [{
          accountId: ACCOUNT_ID,
          label: properties.account_label ?? ACCOUNT_ID,
          connected: true,
          credentialRequired: true,
          active: true,
          revision: 1,
          properties,
        }] : [],
      };
    });
  }
}

class SyntheticTabViewManager {
  readonly scripts: Array<{ tabId: string; script: string }> = [];
  private readonly webContents: { getURL: () => string };

  constructor(targetUrl = 'https://login.example.test/sign-in') {
    this.webContents = { getURL: () => targetUrl };
  }

  getWebContents(_tabId: string): { getURL: () => string } { return this.webContents; }

  async executeJavaScript(tabId: string, script: string): Promise<unknown> {
    this.scripts.push({ tabId, script });
    return this.scripts.length === 1
      ? { kty: 'RSA', alg: 'RSA-OAEP-256', n: 'synthetic-public-modulus', e: 'AQAB' }
      : true;
  }
}

class SyntheticWebsiteLoginFillBroker {
  readonly prepareWebsiteLoginFill = vi.fn(async() => ({
    version: 1 as const,
    encryptedKey: 'synthetic-encrypted-key',
    iv: 'synthetic-iv',
    ciphertext: 'synthetic-ciphertext',
    accountNameSafe: true,
  }));
}

class TestVaultListWorker extends VaultListWorker {
  constructor(service: IntegrationService) { super(() => service); }

  list(agentId = 'qa-agent') {
    this.setState({ metadata: { routedAgentId: agentId } } as any);
    return (this as any)._validatedCall({});
  }
}

class TestVaultAutofillWorker extends VaultAutofillWorker {
  constructor(service: IntegrationService, tabs: SyntheticTabViewManager, fillBroker: SyntheticWebsiteLoginFillBroker) {
    const access = new AgentCredentialAccess();
    super(() => service, (websiteService, credentialAccess) => new WebsiteLoginAutofillHandler(
      () => websiteService,
      tabs as any,
      () => true,
      credentialAccess,
      () => fillBroker,
    ), access);
  }

  fill(agentId = 'qa-agent', input: unknown = { assetId: 'synthetic-tab-1' }) {
    this.setState({ metadata: { routedAgentId: agentId } } as any);
    return (this as any)._validatedCall(input);
  }
}

describe('container-authority website login metadata routing', () => {
  let fixture: SyntheticWebsiteMetadataFixture;

  beforeEach(() => {
    loggingMock.log.mockClear();
    loggingMock.warn.mockClear();
    loggingMock.error.mockClear();
    fixture = new SyntheticWebsiteMetadataFixture();
  });

  // risk: credential egress — authority metadata must contain a canonical origin and authorization only.
  it('returns origin-only website URL and website-only agent policy metadata', () => {
    const source = {
      website_url: `https://${ USERNAME }:${ PASSWORD }@login.example.test/sign-in?token=${ SECRET_QUERY }#fragment`,
      agents: '["qa-agent"]',
      username: USERNAME,
      password: PASSWORD,
      api_key: 'synthetic-api-key-marker',
    };

    const website = BrokerCredentialFields.safeIntegrationMetadata(source, 'website');
    const otherIntegration = BrokerCredentialFields.safeIntegrationMetadata(source, 'github');

    expect(website).toEqual({ website_url: 'https://login.example.test', agents: '["qa-agent"]' });
    expect(JSON.stringify(website)).not.toContain(USERNAME);
    expect(JSON.stringify(website)).not.toContain(PASSWORD);
    expect(JSON.stringify(website)).not.toContain(SECRET_QUERY);
    expect(otherIntegration).toEqual({});
  });

  // risk: credential egress — only website login routing properties may use this metadata getter.
  it('reads website_url and agents through the real container metadata path but rejects credential fields and cross-integration access', async() => {
    const websiteUrl = await fixture.service.getIntegrationValue('website', 'website_url', ACCOUNT_ID);
    const agents = await fixture.service.getIntegrationValue('website', 'agents', ACCOUNT_ID);

    expect(websiteUrl?.value).toBe('https://login.example.test');
    expect(agents?.value).toBe('["qa-agent"]');
    expect(broker.integrationMetadata).toHaveBeenCalledTimes(2);
    await expect(fixture.service.getIntegrationValue('website', 'password', ACCOUNT_ID))
      .rejects.toThrow('unsupported_secret_egress');
    await expect(fixture.service.getIntegrationValue('website', 'username', ACCOUNT_ID))
      .rejects.toThrow('unsupported_secret_egress');
    await expect(fixture.service.getIntegrationValue('github', 'website_url', ACCOUNT_ID))
      .rejects.toThrow('unsupported_secret_egress');
    expect(broker.integrationMetadata).toHaveBeenCalledTimes(2);
  });

  // risk: privacy — vault/list must use container metadata but reveal only the safe account name and origin.
  it('lists the authorized login without exposing credentials, URL details, or account IDs', async() => {
    const result = await new TestVaultListWorker(fixture.service).list();

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('Synthetic staging login: https://login.example.test');
    for (const marker of [USERNAME, PASSWORD, SECRET_QUERY, ACCOUNT_ID, 'sign-in']) {
      expect(result.responseString).not.toContain(marker);
    }
  });

  // risk: permissions/RBAC — malformed or nonmatching metadata authorization must not expose a listing.
  it.each([
    ['malformed agent allow-list', '{"agent":"qa-agent"}'],
    ['agent outside allow-list', '["different-agent"]'],
  ])('omits a listing for %s', async(_name, agents) => {
    fixture.reset({ agents });

    const result = await new TestVaultListWorker(fixture.service).list();

    expect(result.responseString).toBe('No saved website credentials found in the vault.');
    expect(result.responseString).not.toContain('Synthetic staging login');
    expect(result.responseString).not.toContain('login.example.test');
  });

  // risk: sign-in and credential egress — the real metadata getter must authorize fill without returning secrets.
  it('fills the exact authorized tab through container metadata and returns only a safe result', async() => {
    const tabs = new SyntheticTabViewManager();
    const fillBroker = new SyntheticWebsiteLoginFillBroker();
    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();

    expect(result.successBoolean).toBe(true);
    expect(result.result).toEqual({ filled: true, accountName: 'Synthetic staging login', origin: 'https://login.example.test' });
    expect(JSON.stringify(result)).not.toContain(USERNAME);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    expect(fillBroker.prepareWebsiteLoginFill).toHaveBeenCalledWith(ACCOUNT_ID, expect.any(Object), 'Synthetic staging login');
    expect(tabs.scripts).toHaveLength(2);
    expect(tabs.scripts.map(({ script }) => script).join('\n')).not.toContain(USERNAME);
    expect(tabs.scripts.map(({ script }) => script).join('\n')).not.toContain(PASSWORD);
  });

  // risk: permissions/RBAC — malformed authorization remains denied before any page or vault fill operation.
  it.each([
    ['malformed agent allow-list', { agents: '{"agent":"qa-agent"}' }],
    ['agent outside allow-list', { agents: '["different-agent"]' }],
  ])('refuses %s through container metadata', async(_name, overrides) => {
    fixture.reset(overrides);
    const tabs = new SyntheticTabViewManager();
    const fillBroker = new SyntheticWebsiteLoginFillBroker();
    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();

    expect(result.successBoolean).toBe(false);
    expect(result.responseString).toContain('not allowed');
    expect(tabs.scripts).toHaveLength(0);
    expect(fillBroker.prepareWebsiteLoginFill).not.toHaveBeenCalled();
  });

  // risk: sign-in — missing or malformed origin metadata must not choose an account to fill.
  it.each([
    ['missing website URL', { website_url: undefined }],
    ['unsupported website URL scheme', { website_url: 'javascript:alert(1)' }],
  ])('fails closed for %s', async(_name, overrides) => {
    fixture.reset(overrides);
    const tabs = new SyntheticTabViewManager();
    const fillBroker = new SyntheticWebsiteLoginFillBroker();
    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();

    expect(result.successBoolean).toBe(false);
    expect(tabs.scripts).toHaveLength(0);
    expect(fillBroker.prepareWebsiteLoginFill).not.toHaveBeenCalled();
  });
});
