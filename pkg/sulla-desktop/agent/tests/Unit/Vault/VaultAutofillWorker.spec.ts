// SPDX-License-Identifier: GPL-2.0-or-later
import { runInNewContext } from 'node:vm';
import { webcrypto } from 'node:crypto';
import { TextDecoder } from 'node:util';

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
import { WebsiteLoginFillEnvelopeCipher } from '../../../../../../services/sulla-vault/src/localAuthority/WebsiteLoginFillEnvelopeCipher';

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
  private executionCount = 0;
  private readonly pageWindow: Record<string, any>;

  constructor(public targetUrl = 'https://login.example.test/sign-in', private readonly availableAssetId = 'tab-one') {
    const location = new URL(targetUrl);
    this.pageWindow = {
      crypto: webcrypto,
      atob: globalThis.atob,
      location: {
        origin: location.origin,
        href: targetUrl,
        protocol: location.protocol,
        hostname: location.hostname,
        port: location.port,
      },
      sullaBridge: {
        detectLoginForm: () => ({ hasLoginForm: true, usernameHandle: 'username', passwordHandle: 'password' }),
        setValue: (handle: string, value: string) => {
          if (handle === 'username') this.filledFields.username = value;
          if (handle === 'password') this.filledFields.password = value;
          return true;
        },
      },
    };
  }

  getWebContents(tabId: string): { getURL: () => string } | null {
    return tabId === this.availableAssetId ? { getURL: () => this.targetUrl } : null;
  }

  async executeJavaScript(tabId: string, script: string): Promise<unknown> {
    this.scripts.push({ tabId, script });
    this.executionCount++;
    if (this.executeResult !== undefined && this.executionCount === 2) return this.executeResult;
    const result = await runInNewContext(script, { window: this.pageWindow, TextDecoder, URL });
    return result && typeof result === 'object' ? JSON.parse(JSON.stringify(result)) : result;
  }
}

class InMemoryWebsiteLoginFillBroker {
  readonly requests: Array<{ accountId: string; tabOrigin: string; displayNameCandidate?: string }> = [];
  private readonly cipher = new WebsiteLoginFillEnvelopeCipher();

  async prepareWebsiteLoginFill(accountId: string, publicKey: unknown, tabOrigin: string, displayNameCandidate?: string) {
    this.requests.push({ accountId, tabOrigin, displayNameCandidate });
    if (accountId !== 'account-17') throw new Error('Website login unavailable');
    const encrypted = this.cipher.prepare(publicKey, username, password);
    const label = displayNameCandidate?.trim() ?? '';
    const accountNameSafe = Boolean(label && label.toLowerCase() !== accountId.toLowerCase() && !label.toLowerCase().includes(username.toLowerCase()));
    return { ...encrypted, accountNameSafe };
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
  const broker = new InMemoryWebsiteLoginFillBroker();
  const handlerFactory = (websiteService: any, credentialAccess: AgentCredentialAccess) => new WebsiteLoginAutofillHandler(
    () => websiteService,
    tabs as any,
    () => options.unlocked ?? true,
    credentialAccess,
    () => broker,
  );
  const worker = new TestVaultAutofillWorker(() => service as any, handlerFactory, access);

  return { worker, service, tabs, broker };
}

describe('VaultAutofillWorker', () => {
  beforeEach(() => {
    loggingMock.log.mockClear();
    loggingMock.warn.mockClear();
    loggingMock.error.mockClear();
  });

  // risk: sign-in and credential egress
  it('fills with autofill access and returns only filled, safe account name, and origin', async() => {
    const { worker, tabs, broker } = createWorker();

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test/' });

    expect(result.successBoolean).toBe(true);
    expect(result.result).toEqual({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
    expect(result.responseString).toContain('filled=true');
    expect(result.responseString).not.toContain(username);
    expect(result.responseString).not.toContain(password);
    const logOutput = JSON.stringify([loggingMock.log.mock.calls, loggingMock.warn.mock.calls, loggingMock.error.mock.calls]);
    expect(logOutput).not.toContain(username);
    expect(logOutput).not.toContain(password);
    expect(tabs.scripts).toHaveLength(2);
    expect(tabs.filledFields).toEqual({ username, password });
    expect(broker.requests).toHaveLength(1);
    expect(tabs.scripts.map(call => call.script).join('\n')).not.toContain(username);
    expect(tabs.scripts.map(call => call.script).join('\n')).not.toContain(password);
    expect(tabs.scripts[0].script).toContain('exportKey');
    expect(tabs.scripts[1].script).toContain('RSA-OAEP');
    expect(tabs.scripts[1].script).not.toContain('.usernameField.value');
    expect(tabs.scripts[1].script).not.toContain('.passwordField.value');
  });

  // risk: sign-in and credential egress
  it('fills with full access through the same main-process path', async() => {
    const { worker, tabs } = createWorker({ access: 'full' });

    const result = await worker.fill({ assetId: 'tab-one', account_id: 'account-17' });

    expect(result.result).toEqual({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
    expect(tabs.scripts).toHaveLength(2);
    expect(tabs.filledFields).toEqual({ username, password });
  });

  // risk: permissions/RBAC and credential egress
  it.each(['none', 'metadata'])('refuses %s access with not allowed and no fill', async(access) => {
    const { worker, tabs } = createWorker({ access });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.successBoolean).toBe(false);
    expect(result.responseString).toContain('not allowed');
    expect(result.result).toEqual({ filled: false, accountName: 'Website login', origin: 'https://login.example.test', reason: 'policy_denied' });
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: permissions/RBAC
  it('refuses an agent outside the allow-list', async() => {
    const { worker, tabs } = createWorker({ access: 'full', agents: JSON.stringify(['other-agent']) });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.responseString).toContain('not allowed');
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: sign-in to a different host or explicit non-default port
  it.each([
    'https://sub.login.example.test',
    'https://login.example.test:8443',
  ])('does not fill a tab whose canonical host or port differs: %s', async(targetUrl) => {
    const { worker, tabs } = createWorker({ targetUrl });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(result.successBoolean).toBe(false);
    expect(result.result).toEqual({ filled: false, accountName: 'Website login', origin: 'https://login.example.test', reason: 'origin_mismatch' });
    expect(tabs.scripts).toHaveLength(0);
  });

  // risk: sign-in across schemes — an explicitly accepted same-host HTTP tab can match a saved HTTPS login.
  it('fills on HTTP when the saved URL is HTTPS on the same canonical hostname and port', async() => {
    const { worker, tabs, broker } = createWorker({ targetUrl: 'http://login.example.test/sign-in' });
    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });
    expect(result.result).toEqual({ filled: true, accountName: 'Personal mail', origin: 'https://login.example.test' });
    expect(tabs.filledFields).toEqual({ username, password });
    expect(broker.requests).toEqual([{ accountId: 'account-17', tabOrigin: 'http://login.example.test', displayNameCandidate: 'Personal mail' }]);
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

  // risk: sign-in with a missing, empty, or unknown account
  it('fails cleanly for missing, empty, and unknown account ids at the handler boundary', async() => {
    const { service, tabs, broker } = createWorker();
    const handler = new WebsiteLoginAutofillHandler(
      () => service as any,
      tabs as any,
      () => true,
      new AgentCredentialAccess(),
      () => broker,
    );

    for (const accountId of [undefined, '   ', 'missing-account']) {
      const result = await handler.handle({ accountId, tabId: 'tab-one', agentId: 'qa-agent', origin: 'https://login.example.test' });
      expect(result.filled).toBe(false);
    }
    expect(tabs.scripts).toHaveLength(2);
    expect(broker.requests).toEqual([{ accountId: 'missing-account', tabOrigin: 'https://login.example.test', displayNameCandidate: undefined }]);
  });

  // risk: duplicate sign-in and credential egress
  it('fills again on a second call and never returns the secret values', async() => {
    const { worker, tabs } = createWorker();

    const first = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });
    const second = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });

    expect(tabs.scripts).toHaveLength(4);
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
    const { tabs, service, broker } = createWorker({ executeResult: { username, password } });
    const handler = new WebsiteLoginAutofillHandler(
      () => service as any,
      tabs as any,
      () => true,
      new AgentCredentialAccess(),
      () => broker,
    );

    const result = await handler.handle({
      accountId: 'account-17',
      tabId: 'tab-one',
      agentId: 'qa-agent',
      origin: 'https://login.example.test',
      displayNameCandidate: 'Personal mail',
    });

    expect(Object.keys(result).sort()).toEqual(['accountNameSafe', 'allowed', 'filled', 'reason']);
    expect(Object.entries(result).every(([key, value]) => key === 'reason' ? value === 'fill_failed' : typeof value === 'boolean')).toBe(true);
    expect(result).not.toHaveProperty('username');
    expect(result).not.toHaveProperty('password');
    expect(result).toEqual({ allowed: true, filled: false, accountNameSafe: true, reason: 'fill_failed' });
    expect(JSON.stringify(result)).not.toContain(username);
    expect(JSON.stringify(result)).not.toContain(password);
  });

  // risk: sign-in while locked and secret-bearing logs
  it('fails while the vault is locked and logs no credential value', async() => {
    const { worker, tabs } = createWorker({ unlocked: false });

    const result = await worker.fill({ assetId: 'tab-one', origin: 'https://login.example.test' });
    const logOutput = JSON.stringify([loggingMock.log.mock.calls, loggingMock.warn.mock.calls, loggingMock.error.mock.calls]);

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
      expect(tabs.scripts).toHaveLength(2);
    } finally {
      if (oldMode === undefined) delete process.env.SULLA_VAULT_MODE;
      else process.env.SULLA_VAULT_MODE = oldMode;
    }
  });
});
