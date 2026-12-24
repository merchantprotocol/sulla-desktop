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
vi.mock('@pkg/main/browserTabs/InlineBrowserSessionService', () => ({
  inlineBrowserSessionService: {
    listForAgents: vi.fn(async() => []),
    getWebContents: vi.fn(() => null),
    waitForAgent: vi.fn(async() => false),
  },
}));
vi.mock('@pkg/main/chromeApi/ChromeApiService', () => ({
  getChromeApi: vi.fn(() => ({ getHiddenTabWebContents: vi.fn(() => null) })),
}));
vi.mock('@pkg/utils/logging', () => ({ default: { sulla: loggingMock } }));
vi.mock('@pkg/window/agentWindowTrust', () => ({ agentWindowFromSender: vi.fn(), isAgentWindowSender: vi.fn(() => false) }));
vi.mock('@pkg/window/browserTabViewManager', () => ({ BrowserTabViewManager: { getInstance: vi.fn() } }));
vi.mock('../../../services/VaultKeyService', () => ({ getVaultKeyService: vi.fn(() => ({ isUnlocked: () => true })) }));
vi.mock('../../../../vault-broker', () => ({
  usesContainerVaultAuthority: () => true,
  configuredVaultBrokerProvider: {
    requireConfiguredCredentialBroker: () => ({
      integrationMetadata: broker.integrationMetadata,
      integrationMetadataForAgent: (_context: unknown, integrationId: string, accountId?: string) =>
        broker.integrationMetadata(integrationId, accountId),
    }),
  },
}));

import type { ToolExecutionContext } from '../../../tools/executionContext';
import { IntegrationService } from '../../../services/IntegrationService';
import { AgentCredentialAccess } from '../../../services/vaultAccessPolicy';
import { VaultAutofillWorker } from '../../../tools/integrations/vault_autofill';
import { WebsiteLoginFillEnvelopeCipher } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginFillEnvelopeCipher';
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

  failOnRead(readNumber: number): void {
    const read = broker.integrationMetadata.getMockImplementation();
    if (!read) throw new Error('Synthetic metadata reader is not configured');
    let calls = 0;
    broker.integrationMetadata.mockImplementation(async(integrationId: string) => {
      calls += 1;
      if (calls === readNumber) throw new Error('synthetic metadata timeout');
      return read(integrationId);
    });
  }

  omitAccountOnRead(readNumber: number): void {
    const read = broker.integrationMetadata.getMockImplementation();
    if (!read) throw new Error('Synthetic metadata reader is not configured');
    let calls = 0;
    broker.integrationMetadata.mockImplementation(async(integrationId: string) => {
      calls += 1;
      const metadata = await read(integrationId);
      return calls === readNumber ? { ...metadata, accounts: [] } : metadata;
    });
  }

  omitMetadataOnRead(readNumber: number): void {
    const read = broker.integrationMetadata.getMockImplementation();
    if (!read) throw new Error('Synthetic metadata reader is not configured');
    let calls = 0;
    broker.integrationMetadata.mockImplementation(async(integrationId: string) => {
      calls += 1;
      if (calls === readNumber) return null;
      return read(integrationId);
    });
  }
}

class SyntheticTabViewManager {
  readonly scripts: Array<{ tabId: string; script: string }> = [];
  readonly isolatedScripts: string[] = [];
  private readonly webContents: Record<string, unknown>;

  constructor(targetUrl = 'https://login.example.test/sign-in') {
    this.webContents = {
      getURL: () => targetUrl,
      mainFrame: { origin: new URL(targetUrl).origin },
      // Plain-http pages are filled from main through an isolated world; this synthetic page reports a fill.
      executeJavaScriptInIsolatedWorld: async(_worldId: number, scripts: Array<{ code: string }>) => {
        this.isolatedScripts.push(scripts[0].code);
        if (scripts[0].code.includes('generateKey')) {
          return { kty: 'RSA', alg: 'RSA-OAEP-256', n: 'synthetic-public-modulus', e: 'AQAB' };
        }
        if (scripts[0].code.includes('const attempt = globalThis[')) return true;
        return { status: 'filled', fields: { username: true, password: true } };
      },
    };
  }

  /** BrowserTabViewManager.wakeView: this synthetic tab never sleeps. */
  wakeView(_tabId: string): void {}

  getWebContents(_tabId: string): Record<string, unknown> { return this.webContents; }

  async executeJavaScript(tabId: string, script: string): Promise<unknown> {
    this.scripts.push({ tabId, script });
    return this.scripts.length === 1
      ? { kty: 'RSA', alg: 'RSA-OAEP-256', n: 'synthetic-public-modulus', e: 'AQAB' }
      : true;
  }
}

class SyntheticWebsiteLoginFillBroker {
  private readonly cipher = new WebsiteLoginFillEnvelopeCipher();

  // A real main-process key gets a real envelope (synthetic values); the synthetic page key gets synthetic ciphertext.
  readonly prepareWebsiteLoginFill = vi.fn(async(_accountId: string, publicKey: unknown) => {
    try {
      return { ...this.cipher.prepare(publicKey, 'synthetic-user', 'synthetic-pass'), accountNameSafe: true };
    } catch {
      return {
        version: 1 as const,
        encryptedKey: 'synthetic-encrypted-key',
        iv: 'synthetic-iv',
        ciphertext: 'synthetic-ciphertext',
        accountNameSafe: true,
      };
    }
  });
}

class TestVaultListWorker extends VaultListWorker {
  constructor(service: IntegrationService) { super(() => service); }

  list(agentId = 'qa-agent') {
    this.setState({ metadata: { agentId } } as any);
    this.executionContext = { agent_id: agentId } as ToolExecutionContext;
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
    ), access, undefined, undefined, tabs as any);
  }

  fill(agentId = 'qa-agent', input: unknown = { assetId: 'synthetic-tab-1' }) {
    this.setState({ metadata: { agentId } } as any);
    this.executionContext = { agent_id: agentId } as ToolExecutionContext;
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
    expect(BrokerCredentialFields.safeIntegrationMetadata({ agents: ['qa-agent'] }, 'website'))
      .toEqual({ agents: 'null' });
  });

  // risk: credential egress — Full access is the item's only gate; metadata text must not be scrubbed afterward.
  it('preserves credential-bearing metadata for Full access while lower levels keep Vault redaction', () => {
    const credential = 'synthetic-password-marker';
    const source = {
      account_label: `Synthetic login ${ credential }`,
      website_url: `https://login.example.test/path?token=${ credential }`,
      password: credential,
    };

    const fullAccess = BrokerCredentialFields.safeIntegrationMetadata(source, 'website', true);
    expect(fullAccess.account_label).toBe(`Synthetic login ${ credential }`);
    expect(fullAccess.website_url).toBe(`https://login.example.test/path?token=${ credential }`);
    expect(BrokerCredentialFields.safeIntegrationMetadata(source, 'website').account_label)
      .toBe('Synthetic login [REDACTED]');
  });

  // risk: credential egress — only website login routing properties may use this metadata getter.
  it('reads website URL and routing metadata while credential fields remain in the broker', async() => {
    const ordinaryMetadata = await fixture.service.getMetadataValues('website', ACCOUNT_ID);
    expect(ordinaryMetadata.map(value => value.property)).toContain('website_url');
    expect(ordinaryMetadata.map(value => value.property)).toContain('agents');
    expect(await fixture.service.getIntegrationValue('website', 'website_url', ACCOUNT_ID))
      .toMatchObject({ value: 'https://login.example.test' });

    const websiteUrl = await fixture.service.getIntegrationValue('website', 'website_url', ACCOUNT_ID, { strict: true });
    const agents = await fixture.service.getIntegrationValue('website', 'agents', ACCOUNT_ID, { strict: true });

    expect(websiteUrl?.value).toBe('https://login.example.test');
    expect(agents?.value).toBe('["qa-agent"]');
    expect(broker.integrationMetadata).toHaveBeenCalledTimes(4);
    await expect(fixture.service.getIntegrationValue('website', 'password', ACCOUNT_ID))
      .rejects.toThrow('unsupported_secret_egress');
    await expect(fixture.service.getIntegrationValue('website', 'username', ACCOUNT_ID))
      .rejects.toThrow('unsupported_secret_egress');
    await expect(fixture.service.getIntegrationValue('github', 'website_url', ACCOUNT_ID))
      .rejects.toThrow('unsupported_secret_egress');
    expect(broker.integrationMetadata).toHaveBeenCalledTimes(4);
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

  // risk: permissions/RBAC — a live metadata record with an absent/empty legacy allow-list keeps established semantics.
  it('preserves legacy empty and absent agents-list behavior only when the account record is present', async() => {
    fixture.reset({ agents: '' });
    const emptyListResult = await new TestVaultAutofillWorker(
      fixture.service,
      new SyntheticTabViewManager(),
      new SyntheticWebsiteLoginFillBroker(),
    ).fill();
    expect(emptyListResult.successBoolean).toBe(true);

    fixture.reset();
    delete fixture.rawProperties.agents;
    const absentListResult = await new TestVaultListWorker(fixture.service).list();
    expect(absentListResult.responseString).toContain('Synthetic staging login: https://login.example.test');
  });

  // risk: permissions/RBAC — website access follows the Vault AI-access level, not legacy agent metadata.
  it.each([
    ['malformed agent allow-list', '{"agent":"qa-agent"}'],
    ['non-array agent allow-list', '"qa-agent"'],
    ['allow-list with a non-string agent', '["qa-agent", 7]'],
    ['agent outside allow-list', '["different-agent"]'],
  ])('lists the login regardless of %s', async(_name, agents) => {
    fixture.reset({ agents });

    const result = await new TestVaultListWorker(fixture.service).list();

    expect(result.responseString).toContain('Synthetic staging login: https://login.example.test');
  });

  // risk: sign-in and credential egress — the real metadata getter must authorize fill without returning secrets.
  it('fills the exact authorized tab through container metadata and returns only a safe result', async() => {
    const tabs = new SyntheticTabViewManager();
    const fillBroker = new SyntheticWebsiteLoginFillBroker();
    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();

    expect(result.successBoolean).toBe(true);
    expect(result.result).toMatchObject({ filled: true, accountName: 'Synthetic staging login', origin: 'https://login.example.test' });
    expect(JSON.stringify(result)).not.toContain(USERNAME);
    expect(JSON.stringify(result)).not.toContain(PASSWORD);
    expect(fillBroker.prepareWebsiteLoginFill).toHaveBeenCalledWith(
      ACCOUNT_ID, expect.any(Object), 'https://login.example.test', 'Synthetic staging login', 'qa-agent', undefined,
    );
    expect(tabs.scripts).toHaveLength(0);
    expect(tabs.isolatedScripts).toHaveLength(3);
    expect(tabs.isolatedScripts.join('\n')).not.toContain(USERNAME);
    expect(tabs.isolatedScripts.join('\n')).not.toContain(PASSWORD);
  });

  // risk: permissions/RBAC — malformed legacy agent metadata does not add another gate above the Vault level.
  it.each([
    ['malformed agent allow-list', { agents: '{"agent":"qa-agent"}' }],
    ['non-array agent allow-list', { agents: '"qa-agent"' }],
    ['non-string agent metadata', { agents: ['qa-agent'] }],
    ['agent outside allow-list', { agents: '["different-agent"]' }],
  ])('fills despite %s in legacy metadata', async(_name, overrides) => {
    fixture.reset(overrides);
    const tabs = new SyntheticTabViewManager();
    const fillBroker = new SyntheticWebsiteLoginFillBroker();
    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('filled=true');
    expect(tabs.scripts).toHaveLength(0);
    expect(tabs.isolatedScripts).toHaveLength(3);
    expect(fillBroker.prepareWebsiteLoginFill).toHaveBeenCalledTimes(1);
  });

  // risk: sign-in — missing or malformed origin metadata must not choose an account to fill.
  it.each([
    ['missing website URL', { website_url: undefined }],
    ['unsupported website URL scheme', { website_url: 'javascript:alert(1)' }],
    ['data URL', { website_url: 'data:text/html,synthetic-login' }],
    ['file URL', { website_url: 'file:///synthetic/login.html' }],
    ['non-string website URL', { website_url: ['https://login.example.test'] }],
  ])('fails closed for %s', async(_name, overrides) => {
    fixture.reset(overrides);
    const tabs = new SyntheticTabViewManager();
    const fillBroker = new SyntheticWebsiteLoginFillBroker();
    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();

    expect(result.successBoolean).toBe(false);
    expect(tabs.scripts).toHaveLength(0);
    expect(fillBroker.prepareWebsiteLoginFill).not.toHaveBeenCalled();
  });

  // risk: privacy — vault/list must not disclose an account whose origin metadata is missing or invalid.
  it.each([
    ['missing website URL', { website_url: undefined }],
    ['unsupported website URL scheme', { website_url: 'mailto:login@example.test' }],
    ['non-string website URL', { website_url: ['https://login.example.test'] }],
  ])('omits listings with a %s', async(_name, overrides) => {
    fixture.reset(overrides);

    const result = await new TestVaultListWorker(fixture.service).list();

    expect(result.responseString).toBe('No saved website credentials found in the vault.');
    expect(result.responseString).not.toContain('Synthetic staging login');
    expect(result.responseString).not.toContain('unknown');
  });

  // risk: permissions — later Desktop metadata reads cannot add a second gate after the Vault checked item access.
  it.each([
    ['failed authorization metadata read', 'timeout'],
    ['missing authorization account record', 'missing'],
    ['missing authorization metadata response', 'no-response'],
  ])('keeps the Vault broker as the policy gate after a %s', async(_name, failure) => {
    // The fourth read is the handler's routing-only URL lookup. The broker still checks the
    // encrypted Vault access level and site before returning a page-encrypted fill.
    if (failure === 'timeout') fixture.failOnRead(4);
    else if (failure === 'missing') fixture.omitAccountOnRead(4);
    else fixture.omitMetadataOnRead(4);
    const tabs = new SyntheticTabViewManager();
    const fillBroker = new SyntheticWebsiteLoginFillBroker();
    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();

    expect(result.successBoolean).toBe(true);
    expect(result.result).toMatchObject({ filled: true });
    expect(tabs.scripts).toHaveLength(0);
    expect(tabs.isolatedScripts).toHaveLength(3);
    expect(fillBroker.prepareWebsiteLoginFill).toHaveBeenCalledTimes(1);
  });

  // risk: availability — missing list metadata yields no listing without leaking credential data.
  it.each([
    ['failed list metadata read', 'timeout'],
    ['missing list account record', 'missing'],
    ['missing list metadata response', 'no-response'],
  ])('returns no listing on a %s', async(_name, failure) => {
    if (failure === 'timeout') fixture.failOnRead(2);
    else if (failure === 'missing') fixture.omitAccountOnRead(2);
    else fixture.omitMetadataOnRead(2);

    const result = await new TestVaultListWorker(fixture.service).list();

    expect(result.successBoolean).toBe(true);
    expect(result.responseString).toContain('No saved website credentials');
    expect(result.responseString).not.toContain('login.example.test');
  });

  // risk: sign-in to a different host — container metadata cannot route credentials across hosts.
  it('refuses a subdomain mismatch using the container metadata path', async() => {
    const tabs = new SyntheticTabViewManager('https://sub.login.example.test/sign-in');
    const fillBroker = new SyntheticWebsiteLoginFillBroker();
    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();

    expect(result.successBoolean).toBe(false);
    expect(result.responseString).not.toContain('not allowed');
    expect(result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(tabs.scripts).toHaveLength(0);
    expect(fillBroker.prepareWebsiteLoginFill).not.toHaveBeenCalled();
  });

  // risk: sign-in — HTTP and HTTPS are intentionally treated as the same site for the exact canonical hostname.
  it.each([
    ['HTTPS credential on HTTP page', 'https://login.example.test/sign-in', 'http://login.example.test/sign-in'],
    ['HTTP credential on HTTPS page', 'http://login.example.test/sign-in', 'https://login.example.test/sign-in'],
  ])('fills %s on the same canonical host', async(_scenario, storedUrl, pageUrl) => {
    fixture.reset({ website_url: storedUrl });
    const tabs = new SyntheticTabViewManager(pageUrl);
    const fillBroker = new SyntheticWebsiteLoginFillBroker();

    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();

    expect(result.successBoolean).toBe(true);
    expect(result.result).toMatchObject({ filled: true, origin: new URL(pageUrl).origin });
    // Page-key and trusted-side paths both execute through the isolated world and then submit.
    expect(tabs.scripts).toHaveLength(0);
    expect(tabs.isolatedScripts).toHaveLength(pageUrl.startsWith('https:') ? 3 : 2);
    expect(fillBroker.prepareWebsiteLoginFill).toHaveBeenCalledTimes(1);
  });

  // risk: sign-in to a lookalike host — a trusted hostname must not prefix-match another domain.
  it('refuses a lookalike host that appends an attacker-controlled suffix', async() => {
    const tabs = new SyntheticTabViewManager('https://login.example.test.evil.example/sign-in');
    const fillBroker = new SyntheticWebsiteLoginFillBroker();

    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();

    expect(result.successBoolean).toBe(false);
    expect(result.responseString).not.toContain('not allowed');
    expect(result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(tabs.scripts).toHaveLength(0);
    expect(fillBroker.prepareWebsiteLoginFill).not.toHaveBeenCalled();
  });

  it('fills the same host when URL canonicalization lowercases the host and removes its default port', async() => {
    fixture.reset({ website_url: 'HTTPS://LOGIN.EXAMPLE.TEST:443/sign-in' });
    const tabs = new SyntheticTabViewManager('http://login.example.test:80/sign-in');
    const fillBroker = new SyntheticWebsiteLoginFillBroker();
    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();
    expect(result.successBoolean).toBe(true);
    expect(result.result).toMatchObject({ filled: true, accountName: 'Synthetic staging login', origin: 'http://login.example.test' });
    expect(fillBroker.prepareWebsiteLoginFill).toHaveBeenCalledTimes(1);
  });

  it('keeps a trailing dot distinct from the same hostname without a dot', async() => {
    fixture.reset({ website_url: 'https://login.example.test/sign-in' });
    const tabs = new SyntheticTabViewManager('https://login.example.test./sign-in');
    const fillBroker = new SyntheticWebsiteLoginFillBroker();
    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();
    expect(result.successBoolean).toBe(false);
    expect(result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(tabs.scripts).toHaveLength(0);
  });

  it('matches Unicode and punycode forms of the same canonical hostname', async() => {
    fixture.reset({ website_url: 'https://bücher.example/sign-in' });
    const tabs = new SyntheticTabViewManager('http://xn--bcher-kva.example/sign-in');
    const fillBroker = new SyntheticWebsiteLoginFillBroker();
    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();
    expect(result.successBoolean).toBe(true);
    expect(result.result).toMatchObject({ filled: true, origin: 'http://xn--bcher-kva.example' });
  });

  it('refuses a non-default explicit port mismatch', async() => {
    fixture.reset({ website_url: 'https://login.example.test:8443/sign-in' });
    const tabs = new SyntheticTabViewManager('https://login.example.test/sign-in');
    const fillBroker = new SyntheticWebsiteLoginFillBroker();
    const result = await new TestVaultAutofillWorker(fixture.service, tabs, fillBroker).fill();
    expect(result.successBoolean).toBe(false);
    expect(result.result).toMatchObject({ filled: false, reason: 'origin_mismatch' });
    expect(tabs.scripts).toHaveLength(0);
    expect(fillBroker.prepareWebsiteLoginFill).not.toHaveBeenCalled();
  });
});
